import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

const root = fileURLToPath(new URL('.', import.meta.url));
const publicDir = join(root, 'public');
const args = process.argv.slice(2);
const urlArgumentIndex = args.findIndex((arg) => arg === '--url');
const urlArgument = urlArgumentIndex >= 0 ? args[urlArgumentIndex + 1] : args.find((arg) => arg.startsWith('--url='))?.slice(6);
const positionalUrl = args.find((arg) => !arg.startsWith('--') && /(?:https?:\/\/)?[^/]+:\d+(?:\/.*)?$/.test(arg));
const advertisedUrlValue = urlArgument || positionalUrl || process.env.npm_config_url || process.env.PUBLIC_URL;
const port = Number(process.env.PORT || (advertisedUrlValue && advertisedUrlValue.match(/:(\d+)(?:\/|$)/)?.[1]) || 3000);
const participantUrl = advertisedUrlValue ? `${/^https?:\/\//.test(advertisedUrlValue) ? '' : 'http://'}${advertisedUrlValue.replace(/\/$/, '')}` : `http://localhost:${port}`;
const session = { status: 'waiting', participants: new Map(), publicListeners: new Set(), privateListeners: new Map(), drawTimer: null, mixingStartedAt: null };

const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const publicState = () => ({ status: session.status, mixingStartedAt: session.mixingStartedAt, participants: [...session.participants.values()].map(({ name }) => ({ name })), count: session.participants.size });
const privateState = (id) => { const person = session.participants.get(id); return person ? { status: session.status, participant: { id, name: person.name, assignment: person.assignment || null } } : { status: session.status, participant: null }; };
const sendEvent = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function broadcast() {
  for (const res of session.publicListeners) sendEvent(res, 'state', publicState());
  for (const [id, listeners] of session.privateListeners) for (const res of listeners) sendEvent(res, 'state', privateState(id));
}
function addSseListener(res, id) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.write(': connected\n\n');
  if (id) { if (!session.privateListeners.has(id)) session.privateListeners.set(id, new Set()); session.privateListeners.get(id).add(res); sendEvent(res, 'state', privateState(id)); }
  else { session.publicListeners.add(res); sendEvent(res, 'state', publicState()); }
  res.on('close', () => { session.publicListeners.delete(res); for (const listeners of session.privateListeners.values()) listeners.delete(res); });
}
function parseBody(req) { return new Promise((resolve, reject) => { let body = ''; req.on('data', (chunk) => { body += chunk; if (body.length > 10000) req.destroy(); }); req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('Invalid JSON')); } }); req.on('error', reject); }); }
function makeAssignments() {
  const people = [...session.participants.values()]; const recipients = people.map((p) => p.id);
  for (let attempt = 0; attempt < 100; attempt += 1) { for (let i = recipients.length - 1; i > 0; i -= 1) { const j = randomBytes(4).readUInt32BE(0) % (i + 1); [recipients[i], recipients[j]] = [recipients[j], recipients[i]]; } if (people.every((p, i) => p.id !== recipients[i])) { people.forEach((p, i) => { p.assignment = session.participants.get(recipients[i]).name; }); return; } }
  people.forEach((p, i) => { p.assignment = people[(i + 1) % people.length].name; });
}
async function serveStatic(req, res, pathname) { const requested = pathname === '/' ? '/index.html' : pathname; const file = normalize(join(publicDir, requested)); if (!file.startsWith(publicDir)) return json(res, 403, { error: '접근할 수 없습니다.' }); try { const data = await readFile(file); const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }; res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }); res.end(data); } catch { json(res, 404, { error: '페이지를 찾을 수 없습니다.' }); } }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/api/public-stream') return addSseListener(res);
    if (url.pathname === '/api/private-stream') return addSseListener(res, url.searchParams.get('id'));
    if (url.pathname === '/api/config' && req.method === 'GET') return json(res, 200, { participantUrl, appName: '우리들 교회 시크릿 산타 🎁' });
    if (url.pathname === '/api/qr' && req.method === 'GET') return json(res, 200, { participantUrl, dataUrl: await QRCode.toDataURL(participantUrl, { errorCorrectionLevel: 'M', margin: 1, width: 280 }) });
    if (url.pathname === '/api/state' && req.method === 'GET') return json(res, 200, publicState());
    if (url.pathname === '/api/me' && req.method === 'GET') return json(res, 200, privateState(url.searchParams.get('id')));
    if (url.pathname === '/api/reset' && req.method === 'POST') { if (session.drawTimer) clearTimeout(session.drawTimer); session.drawTimer = null; session.mixingStartedAt = null; session.status = 'waiting'; session.participants.clear(); broadcast(); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/leave' && req.method === 'POST') { const body = await parseBody(req); const id = String(body.id || ''); if (session.status !== 'waiting') return json(res, 409, { error: '추첨이 시작되어 지금은 나갈 수 없습니다.' }); if (!session.participants.has(id)) return json(res, 404, { error: '참여자를 찾을 수 없습니다.' }); session.participants.delete(id); broadcast(); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/join' && req.method === 'POST') { if (session.status !== 'waiting') return json(res, 409, { error: '추첨이 이미 시작되었습니다.' }); const body = await parseBody(req); const name = String(body.name || '').trim().replace(/\s+/g, ' '); if (name.length < 1 || name.length > 40) return json(res, 400, { error: '이름은 1자 이상 40자 이하로 입력해 주세요.' }); if ([...session.participants.values()].some((p) => p.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: '이미 등록된 이름입니다. 다른 이름을 입력해 주세요.' }); const id = randomUUID(); session.participants.set(id, { id, name, assignment: null }); broadcast(); return json(res, 201, { id, ...privateState(id) }); }
    if (url.pathname === '/api/go' && req.method === 'POST') { if (session.participants.size < 2) return json(res, 400, { error: '추첨을 시작하려면 최소 2명이 참여해야 합니다.' }); if (session.status !== 'waiting') return json(res, 409, { error: '추첨이 이미 완료되었습니다.' }); makeAssignments(); session.status = 'mixing'; session.mixingStartedAt = Date.now(); broadcast(); session.drawTimer = setTimeout(() => { session.status = 'complete'; session.drawTimer = null; session.mixingStartedAt = null; broadcast(); }, 10000); return json(res, 200, { ok: true }); }
    if (url.pathname === '/host' || url.pathname === '/host/') return serveStatic(req, res, '/host.html');
    return serveStatic(req, res, url.pathname);
  } catch (error) { console.error(error); json(res, 500, { error: '문제가 발생했습니다. 다시 시도해 주세요.' }); }
});
server.listen(port, '0.0.0.0', () => console.log(`우리들 교회 시크릿 산타 🎁 실행 중: ${participantUrl}`));
