const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const QRCode = require('qrcode');
const yazl = require('yazl');
const config = require('./config');
const db = require('./db');
const game = require('./game');
const media = require('./media');
const quests = require('./quests');
const { ApiError } = require('./errors');

const app = express();
app.disable('x-powered-by');
const json = express.json({ limit: '10kb' });

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  next();
});

/* ---------- Hilfen ---------- */

const publicHost = config.baseUrl ? new URL(config.baseUrl).host : null;

// Hinter Tunnel und Caddy kommt die Anfrage hier als http an.
const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https'
  || /"https"/.test(req.headers['cf-visitor'] || '')
  || (config.baseUrl.startsWith('https:') && req.headers.host === publicHost);

function linksFor(req, party) {
  const base = config.baseUrl || `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
  return { base, join: `${base}/p/${party.code}`, tv: `${base}/tv` };
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function setCookie(req, res, name, value) {
  res.cookie(name, value, {
    httpOnly: true, sameSite: 'lax', secure: isHttps(req), path: '/', maxAge: 365 * 24 * 3600 * 1000,
  });
}

// Alle Gäste sitzen im selben WLAN und teilen sich eine IP, deshalb sind die Grenzen großzügig.
const hits = new Map();
setInterval(() => hits.clear(), 15 * 60 * 1000).unref();
const hitKey = (req, what) => `${what}|${req.headers['cf-connecting-ip'] || req.socket.remoteAddress}`;
function count(req, what) {
  hits.set(hitKey(req, what), (hits.get(hitKey(req, what)) || 0) + 1);
}
function assertBelow(req, what, max) {
  if ((hits.get(hitKey(req, what)) || 0) >= max) {
    throw new ApiError(429, 'Zu viele Versuche. Bitte warte ein paar Minuten.');
  }
}

// Setzt req.party und, falls bekannt, req.player.
function loadParty(req, res, next) {
  const party = game.findParty(req.params.code);
  const player = party && game.findPlayer(party, cookies(req)[`p_${party.code}`]);
  if (!player) assertBelow(req, 'miss', 200);
  if (!party) {
    count(req, 'miss');
    throw new ApiError(404, 'Diese Party gibt es nicht (mehr). Stimmt der Code?');
  }
  Object.assign(req, { party, player });
  next();
}
function memberOnly(req, res, next) {
  if (!req.player) throw new ApiError(401, 'Du bist auf diesem Gerät nicht in dieser Party angemeldet.');
  next();
}
function hostOnly(req, res, next) {
  if (!req.player?.is_host) throw new ApiError(403, 'Das darf nur der Host.');
  next();
}
const isTv = (req) => cookies(req)[`tv_${req.party.code}`] === req.party.tv_token;

const P = '/api/parties/:code';
const member = [loadParty, memberOnly];
const host = [loadParty, memberOnly, hostOnly];
const ok = (res) => res.json({ ok: true });

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/* ---------- Beitreten ---------- */

app.post('/api/parties', json, (req, res) => {
  assertBelow(req, 'create', 20);
  const { party, player } = game.createParty(req.body?.name);
  count(req, 'create');
  setCookie(req, res, `p_${party.code}`, player.token);
  res.json({ code: party.code });
});

app.get('/api/my-parties', (req, res) => {
  const list = [];
  for (const [name, token] of Object.entries(cookies(req))) {
    if (!name.startsWith('p_')) continue;
    const party = game.findParty(name.slice(2));
    const player = party && game.findPlayer(party, token);
    if (!player) continue;
    const hostName = db.get('SELECT name FROM players WHERE party_id = ? AND is_host = 1', party.id).name;
    list.push({ code: party.code, name: player.name, hostName, phase: party.phase, createdAt: party.created_at });
  }
  res.json(list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 10));
});

app.post(`${P}/join`, json, loadParty, (req, res) => {
  const player = req.player || game.join(req.party, req.body?.name, req.body?.nonce);
  setCookie(req, res, `p_${req.party.code}`, player.token);
  ok(res);
});

app.post(`${P}/restore`, json, loadParty, (req, res) => {
  const player = game.findPlayer(req.party, req.body?.token);
  if (!player) {
    count(req, 'miss');
    throw new ApiError(403, 'Dieser persönliche Link ist ungültig.');
  }
  setCookie(req, res, `p_${req.party.code}`, player.token);
  ok(res);
});

app.get(`${P}/personal-link`, member, (req, res) => {
  res.json({ url: `${linksFor(req, req.party).join}#key=${req.player.token}` });
});

/* ---------- Spielen ---------- */

app.get(`${P}/state`, loadParty, (req, res) => {
  if (!req.player) {
    const hostName = db.get('SELECT name FROM players WHERE party_id = ? AND is_host = 1', req.party.id).name;
    return res.json({ member: false, code: req.party.code, phase: req.party.phase, hostName });
  }
  return res.json(game.playerState(req.party, req.player, linksFor(req, req.party)));
});

app.post(`${P}/swap`, member, (req, res) => {
  game.swapQuest(req.party, req.player);
  ok(res);
});

app.put(`${P}/proof`, member, async (req, res) => {
  await game.uploadProof(req.party, req.player, req);
  ok(res);
});

app.post(`${P}/guess`, json, member, (req, res) => {
  game.guess(req.party, req.player, req.body?.round, req.body?.choice);
  ok(res);
});

app.post(`${P}/accusations`, json, member, (req, res) => {
  game.accuse(req.party, req.player, req.body?.player);
  ok(res);
});
app.post(`${P}/accusations/:id/answer`, json, member, (req, res) => {
  const quest = req.body?.quest;
  if (quest !== null && typeof quest !== 'string') throw new ApiError(400, 'Ungültige Antwort.');
  game.answerAccusation(req.party, req.player, Number(req.params.id), quest);
  ok(res);
});
app.delete(`${P}/accusations/:id`, member, (req, res) => {
  game.withdrawAccusation(req.player, Number(req.params.id));
  ok(res);
});

app.get(`${P}/media/:id`, loadParty, (req, res) => {
  let proof = req.player && game.visibleProof(req.party, req.player, req.params.id);
  if (!proof && isTv(req)) proof = game.visibleProof(req.party, null, req.params.id);
  if (!proof) throw new ApiError(404, 'Nicht gefunden.');
  // "private" hält die Datei aus dem Cloudflare-Cache heraus.
  res.set('Cache-Control', 'private, max-age=86400');
  res.sendFile(path.join(String(proof.party_id), media.fileName(proof)), { root: media.mediaDir, cacheControl: false });
});

/* ---------- Host ---------- */

app.get(`${P}/qr.svg`, loadParty, async (req, res) => {
  if (!req.player && !isTv(req)) throw new ApiError(401, 'Nicht angemeldet.');
  const svg = await QRCode.toString(linksFor(req, req.party).join, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
  res.type('svg').send(svg);
});

app.post(`${P}/host/start`, json, host, (req, res) => {
  game.startReveal(req.party, req.body?.force === true);
  ok(res);
});
app.post(`${P}/host/answer`, json, host, (req, res) => {
  game.showAnswer(req.party, req.body?.round);
  ok(res);
});
app.post(`${P}/host/next`, json, host, (req, res) => {
  game.nextRound(req.party, req.body?.round);
  ok(res);
});
app.post(`${P}/host/done`, json, host, (req, res) => {
  if (!Number.isInteger(req.body?.round)) throw new ApiError(400, 'Runde fehlt.');
  game.setDone(req.party, req.body.round, req.body.done === true);
  ok(res);
});
app.delete(P, host, (req, res) => {
  game.deleteParty(req.party);
  res.clearCookie(`p_${req.party.code}`, { path: '/' });
  ok(res);
});

app.get(`${P}/download.zip`, host, (req, res) => {
  if (req.party.phase !== 'finished') throw new ApiError(409, 'Den Download gibt es erst nach der Auflösung.');
  const { leaderboard, gallery, caught } = game.results(req.party);
  const safe = (text) => text.replace(/[^\p{L}\p{N} _-]+/gu, '').replace(/\s+/g, ' ').trim();
  const zip = new yazl.ZipFile();
  zip.on('error', (err) => {
    console.error('ZIP:', err);
    res.destroy();
  });
  const lines = ['Rangliste', ...leaderboard.map((p) => `${p.rank}. ${p.name}: ${p.points} Punkte`), '', 'Beweise'];
  gallery.forEach((item, i) => {
    const no = String(i + 1).padStart(2, '0');
    const file = media.finalPath({ id: item.proofId, kind: item.kind, party_id: req.party.id });
    const name = `${no} ${safe(item.owner)} - ${safe(item.quest).slice(0, 70).trim()}${path.extname(file)}`;
    lines.push(`${no} ${item.owner}: ${item.quest}${item.done ? '' : ' (nicht geschafft)'}`);
    if (fs.existsSync(file)) zip.addFile(file, name, { compress: false });
  });
  if (caught.length) lines.push('', 'Erwischt', ...caught.map((c) => `${c.owner}: ${c.quest} (erwischt von ${c.by})`));
  zip.addBuffer(Buffer.from(`${lines.join('\r\n')}\r\n`), 'Übersicht.txt');
  zip.end();
  res.attachment(`Geheime-Quests-${req.party.code}.zip`).type('zip');
  zip.outputStream.pipe(res);
});

/* ---------- Big Screen ---------- */

app.post('/api/tv', json, (req, res) => {
  assertBelow(req, 'miss', 200);
  const party = db.get('SELECT * FROM parties WHERE tv_code = ?', game.normalizeCode(req.body?.code));
  if (!party) {
    count(req, 'miss');
    throw new ApiError(404, 'Diesen TV-Code gibt es nicht. Der Host findet ihn unter "Party leiten".');
  }
  setCookie(req, res, `tv_${party.code}`, party.tv_token);
  res.json({ code: party.code });
});

app.get(`${P}/tv-state`, loadParty, (req, res) => {
  if (!isTv(req)) throw new ApiError(401, 'Dieser Bildschirm ist nicht verbunden.');
  res.json(game.tvState(req.party, linksFor(req, req.party)));
});

/* ---------- Seiten ---------- */

const publicDir = path.join(config.root, 'public');
const version = crypto.createHash('sha256');
for (const name of fs.readdirSync(publicDir).sort()) version.update(fs.readFileSync(path.join(publicDir, name)));
const v = version.digest('hex').slice(0, 10);

// Die Version in den Dateinamen verhindert, dass Handy oder Cloudflare nach einem Update alte Dateien zeigen.
function page(file) {
  const html = fs.readFileSync(path.join(publicDir, file), 'utf8').replaceAll('__V__', v);
  return (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(html);
}
app.get('/', page('index.html'));
app.get('/p/:code', page('party.html'));
app.get('/tv', page('tv.html'));
app.get('/healthz', (req, res) => {
  db.get('SELECT 1 AS ok');
  res.set('Cache-Control', 'no-store').send('ok');
});
app.use('/static', express.static(publicDir, { index: false, immutable: true, maxAge: '30d' }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) res.status(404).json({ error: 'Nicht gefunden.' });
  else res.redirect('/');
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const known = err instanceof ApiError;
  const aborted = err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.code === 'ECONNRESET' || err.code === 'ECONNABORTED';
  const status = err.status || err.statusCode || 500;
  if (!known && !aborted && status >= 500) console.error(`${req.method} ${req.path}:`, err);
  if (res.headersSent || aborted) return res.destroy();
  const message = known ? err.message : status < 500 ? 'Ungültige Anfrage.' : 'Da ist auf dem Server etwas schiefgegangen. Versuch es bitte noch einmal.';
  return res.status(status).json({ error: message, ...(known ? err.extra : {}) });
});

/* ---------- Start und Ende ---------- */

try {
  quests.all();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
media.resume();

const server = http.createServer(app);
// Node bricht Requests sonst nach 5 Minuten ab. 90 MB über Mobilfunk können länger dauern.
server.requestTimeout = 60 * 60 * 1000;
server.listen(config.port, () => {
  console.log(`Geheime Quests läuft auf Port ${config.port}, Daten in ${config.dataDir}`);
  if (!config.baseUrl) console.warn('BASE_URL ist nicht gesetzt. Links und QR-Code nutzen die Adresse, über die der Host die Seite öffnet.');
});

function shutdown() {
  media.stop();
  server.close();
  server.closeIdleConnections();
  setTimeout(() => {
    db.close();
    process.exit(0);
  }, 500);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
