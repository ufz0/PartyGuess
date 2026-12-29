#!/usr/bin/env node
/*
 * Spielt eine ganze Runde mit 6 Leuten über die echte HTTP-Schnittstelle.
 *
 *   node scripts/simulate.js
 *       startet einen eigenen Server mit leerem Datenordner
 *
 *   TARGET_URL=http://localhost:3000 RESTART_CMD="docker restart geheime-quests" node scripts/simulate.js
 *       testet einen laufenden Server und startet ihn zwischendurch mit RESTART_CMD neu
 *
 * KEEP=1 lässt die fertige Party stehen, statt sie am Ende zu löschen.
 */
const assert = require('node:assert/strict');
const { execFileSync, execSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quests-test-'));
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TARGET = process.env.TARGET_URL?.replace(/\/+$/, '');
const PORT = 34000 + Math.floor(Math.random() * 2000);
const BASE = TARGET || `http://127.0.0.1:${PORT}`;
const dataDir = path.join(tmp, 'data');

/* ---------- Protokoll ---------- */

let passed = 0;
const failures = [];
async function check(label, fn) {
  try {
    const result = await fn();
    passed += 1;
    console.log(`  ok    ${label}`);
    return result;
  } catch (err) {
    failures.push(label);
    console.log(`  FEHLER ${label}\n        ${String(err.message).split('\n').slice(0, 6).join('\n        ')}`);
    return undefined;
  }
}
const step = (text) => console.log(`\n${text}`);

/* ---------- Server ---------- */

let server;
async function waitUp() {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch { /* noch nicht da */ }
    await sleep(200);
  }
  throw new Error('Server ist nicht erreichbar');
}
async function startServer() {
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, BASE_URL: '' },
    stdio: ['ignore', fs.openSync(path.join(tmp, 'server.log'), 'a'), fs.openSync(path.join(tmp, 'server.log'), 'a')],
  });
  await waitUp();
}
async function restart(signal) {
  if (TARGET) {
    if (!process.env.RESTART_CMD) return console.log('  (kein RESTART_CMD, Neustart ausgelassen)');
    execSync(process.env.RESTART_CMD, { stdio: 'ignore' });
    return waitUp();
  }
  const gone = new Promise((r) => server.once('exit', r));
  server.kill(signal);
  await gone;
  return startServer();
}

/* ---------- Ein Gerät mit eigenen Cookies ---------- */

class Device {
  constructor(name) {
    this.name = name;
    this.jar = new Map();
  }
  async raw(method, url, { body, headers = {}, ...rest } = {}) {
    const res = await fetch(BASE + url, {
      method, body, redirect: 'manual', ...rest,
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  async call(method, url, data, expected = 200) {
    const res = await this.raw(method, url, data === undefined ? {}
      : { body: JSON.stringify(data), headers: { 'content-type': 'application/json' } });
    const json = await res.json();
    assert.equal(res.status, expected, `${this.name} ${method} ${url}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  }
  state() { return this.call('GET', `${this.party}/state`); }
  upload(file, expected = 200) {
    return this.raw('PUT', `${this.party}/proof`, { body: fs.readFileSync(file), headers: { 'content-type': 'application/octet-stream' } })
      .then(async (res) => {
        const json = await res.json();
        assert.equal(res.status, expected, `${this.name} Upload ${path.basename(file)}: ${res.status} ${JSON.stringify(json)}`);
        return json;
      });
  }
  async settled() {
    for (let i = 0; i < 600; i++) {
      const s = await this.state();
      if (!s.me.processing) return s;
      await sleep(200);
    }
    throw new Error(`${this.name}: Umwandlung wird nicht fertig`);
  }
}

/* ---------- Testdateien ---------- */

const ff = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
const files = {};
async function makeFiles() {
  const f = (name) => path.join(tmp, name);
  const picture = (w, hgt, color) => sharp({ create: { width: w, height: hgt, channels: 3, background: color } });
  // Wie vom Handy: quer gespeichert, per EXIF gedreht, mit Standort.
  files.jpg = f('foto.jpg');
  await picture(4000, 3000, '#e07a5f').withExif({ IFD0: { Make: 'Testhandy' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '52/1 30/1 0/1' } })
    .withMetadata({ orientation: 6 }).jpeg().toFile(files.jpg);
  files.jpg2 = f('foto2.jpg');
  await picture(1600, 1200, '#3d85c6').jpeg().toFile(files.jpg2);
  files.png = f('bild.png');
  await picture(800, 1400, '#81b29a').png().toFile(files.png);
  files.heic = f('iphone.heic');
  try {
    execFileSync('sips', ['-s', 'format', 'heic', files.jpg2, '--out', files.heic], { stdio: 'ignore' });
  } catch {
    console.log('  (kein sips auf diesem System, HEIC-Test nutzt stattdessen ein JPEG)');
    files.heic = files.jpg2;
  }
  // Wie vom iPhone: HEVC, 10 Bit HLG, 4K, 60 fps, quer gespeichert und per Metadaten hochkant gedreht.
  const flat = f('flach.mov');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=3840x2160:r=60:d=3', '-f', 'lavfi', '-i', 'sine=440:d=3', '-c:v', 'libx265', '-preset', 'ultrafast',
    '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-pix_fmt', 'yuv420p10le',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-c:a', 'aac', flat);
  files.mov = f('iphone.mov');
  ff('-display_rotation', '-90', '-i', flat, '-c', 'copy', files.mov);
  files.mp4 = f('klein.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=641x361:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', files.mp4);
  files.webm = f('android.webm');
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=2', '-c:v', 'libvpx', '-b:v', '2M', files.webm);
  // Echtes Video, mit einem leeren MP4-Block auf knapp unter und knapp über 90 MB aufgefüllt.
  const small = fs.readFileSync(files.mp4);
  const padded = (name, total) => {
    const free = Buffer.alloc(total - small.length);
    free.writeUInt32BE(free.length, 0);
    free.write('free', 4, 'latin1');
    fs.writeFileSync(f(name), Buffer.concat([small, free]));
    return f(name);
  };
  files.max = padded('90mb.mp4', 90 * MB);
  files.over = padded('zu-gross.mp4', 90 * MB + 1);
  files.broken = f('kaputt.mp4');
  fs.writeFileSync(files.broken, Buffer.concat([small.subarray(0, 40), Buffer.alloc(5000, 7)]));
  files.text = f('text.jpg');
  fs.writeFileSync(files.text, '#EXTM3U\nfile:///etc/passwd\n');
}

/* ---------- Die Runde ---------- */

const POINTS = { done: 2, unguessed: 2, guess: 1 };

// Alle Quests erwischt: Es gibt nichts zu raten, die Party muss trotzdem sauber enden.
async function allCaught() {
  const [host, guest] = [new Device('Host'), new Device('Gast')];
  const { code } = await host.call('POST', '/api/parties', { name: 'Host' });
  host.party = guest.party = `/api/parties/${code}`;
  await guest.call('POST', `${guest.party}/join`, { name: 'Gast' });
  await host.call('POST', `${host.party}/host/start`, {}, 409); // weder Beweis noch erwischte Quest
  const round = async (from, to, hit) => {
    await from.call('POST', `${from.party}/accusations`, { player: (await to.state()).me.id });
    const { incoming } = (await to.state()).accusations;
    await to.call('POST', `${to.party}/accusations/${incoming.id}/answer`, { quest: hit ? incoming.quests[0] : null });
  };
  await round(guest, host, false);
  await round(guest, host, false);
  await round(host, guest, true);
  await round(guest, host, true);
  await guest.call('POST', `${guest.party}/accusations`, { player: (await host.state()).me.id }); // bleibt offen
  assert.match((await host.call('POST', `${host.party}/host/start`, {}, 409)).error, /unbeantwortet/);
  await host.call('POST', `${host.party}/host/start`, { force: true });
  const s = await guest.state();
  assert.equal(s.phase, 'finished');
  assert.deepEqual([s.results.gallery.length, s.results.caught.length], [0, 2]);
  assert.deepEqual(s.results.leaderboard.map((p) => [p.name, p.points, p.rank]), [['Host', 3, 1], ['Gast', -1, 2]]);
  assert.equal((await host.raw('GET', `${host.party}/download.zip`)).status, 200);
  await host.call('DELETE', host.party);
}

async function main() {
  console.log(`Ziel: ${BASE}`);
  step('Vorbereitung');
  await makeFiles();
  if (TARGET) await waitUp(); else await startServer();

  const [anna, ben, cem, dana, emil, fee] = ['Anna', 'Ben', 'Cem', 'Dana', 'Emil', 'Fee'].map((n) => new Device(n));
  const six = [anna, ben, cem, dana, emil, fee];
  const tv = new Device('TV');
  const stranger = new Device('Fremder');
  const quest = {};

  step('1. Party erstellen und beitreten');
  const { code } = await anna.call('POST', '/api/parties', { name: 'Anna' });
  const party = `/api/parties/${code}`;
  [...six, tv, stranger].forEach((d) => { d.party = party; });
  await check('Party hat einen kurzen Code, Link und QR-Code', async () => {
    assert.match(code, /^[A-Z2-9]{6}$/);
    const s = await anna.state();
    assert.ok(s.host.joinUrl.endsWith(`/p/${code}`));
    const qr = await anna.raw('GET', `${party}/qr.svg`);
    assert.match(await qr.text(), /<svg/);
  });
  for (const d of [ben, cem, dana, emil]) await d.call('POST', `${party}/join`, { name: d.name, nonce: `n-${d.name}` });
  await check('Wiederholtes Beitreten nach Funkloch legt niemanden doppelt an', async () => {
    const again = new Device('Ben');
    await again.call('POST', `${party}/join`, { name: 'Ben', nonce: 'n-Ben' });
    assert.equal((await anna.state()).players.length, 5);
  });
  await check('Doppelter Name wird abgelehnt', () => new Device('x').call('POST', `${party}/join`, { name: 'ben' }, 409));
  await check('Leerer und zu langer Name werden abgelehnt', async () => {
    await new Device('x').call('POST', `${party}/join`, { name: '   ' }, 400);
    await new Device('x').call('POST', `${party}/join`, { name: 'x'.repeat(21) }, 400);
  });
  await check('Falscher Party-Code gibt 404', () => stranger.call('GET', '/api/parties/ZZZZZZ/state', undefined, 404));
  const learn = async () => { for (const d of six) if (d.jar.size) quest[d.name] = (await d.state()).me.quest; };
  await learn();
  await check('Alle haben verschiedene Quests', () => assert.equal(new Set(Object.values(quest)).size, 5));

  await check('Big Screen verbindet sich nur mit TV-Code', async () => {
    await tv.call('GET', `${party}/tv-state`, undefined, 401);
    await tv.call('POST', '/api/tv', { code }, 404);
    const { tvCode } = (await anna.state()).host;
    await tv.call('POST', '/api/tv', { code: tvCode.toLowerCase() });
    await tv.call('GET', `${party}/tv-state`);
    assert.ok(!JSON.stringify(await ben.state()).includes(tvCode), 'TV-Code darf nur der Host sehen');
  });

  // Sucht in allem, was ein Gerät bekommt, nach fremden Geheimnissen.
  const proofIds = {};
  const knows = {}; // wer nach einem Treffer die Quest von wem kennt
  const assertNoLeak = async (allowed = []) => {
    for (const d of six.filter((x) => x.jar.size)) {
      const text = JSON.stringify(await d.state());
      for (const [name, q] of Object.entries(quest)) {
        if (name !== d.name && !allowed.includes(name) && knows[d.name] !== name) assert.ok(!text.includes(q), `${d.name} sieht die Quest von ${name}`);
      }
      for (const [name, id] of Object.entries(proofIds)) {
        if (name !== d.name && !allowed.includes(name)) assert.ok(!text.includes(id), `${d.name} sieht den Beweis von ${name}`);
      }
    }
    const text = JSON.stringify(await tv.call('GET', `${party}/tv-state`));
    for (const [name, q] of Object.entries(quest)) {
      if (!allowed.includes(`quest:${name}`)) assert.ok(!text.includes(q), `Big Screen zeigt die Quest von ${name}`);
      if (!allowed.includes(name) && proofIds[name]) assert.ok(!text.includes(proofIds[name]), `Big Screen zeigt den Beweis von ${name}`);
    }
  };
  await check('Lobby verrät keine fremde Quest, auch nicht dem Host', () => assertNoLeak());

  step('2. Tauschen');
  await check('Tauschen geht genau einmal', async () => {
    const before = quest.Ben;
    await ben.call('POST', `${party}/swap`);
    await ben.call('POST', `${party}/swap`, undefined, 409);
    await learn();
    assert.notEqual(quest.Ben, before);
    assert.equal(new Set(Object.values(quest)).size, 5);
  });

  step('3. Beweise hochladen');
  await check('90 MB + 1 Byte wird mit klarer Meldung abgelehnt', async () => {
    assert.match((await dana.upload(files.over, 413)).error, /90 MB/);
  });
  await check('Zu große Datei ohne Längenangabe wird abgelehnt', async () => {
    const chunk = new Uint8Array(MB);
    let n = 0;
    const body = new ReadableStream({ pull(c) { if (n++ < 92) c.enqueue(chunk); else c.close(); } });
    const res = await dana.raw('PUT', `${party}/proof`, { body, duplex: 'half' });
    assert.equal(res.status, 413);
    assert.match((await res.json()).error, /90 MB/);
    assert.equal((await dana.state()).me.processing, false);
  });
  await check('Textdatei mit Bild-Endung wird abgelehnt', () => dana.upload(files.text, 415));
  await check('Kaputtes Video wird gemeldet, danach geht ein neuer Upload', async () => {
    await dana.upload(files.broken);
    assert.equal((await dana.settled()).me.failed, true);
  });
  await check('Genau 90 MB wird angenommen', async () => {
    await dana.upload(files.max);
    const s = await dana.settled();
    assert.equal(s.me.failed, false);
    assert.equal(s.me.proof.kind, 'video');
  });
  await check('Tauschen nach dem Upload löscht den alten Beweis', async () => {
    const { url } = (await dana.state()).me.proof;
    await dana.call('POST', `${party}/swap`);
    assert.equal((await dana.state()).me.proof, null);
    assert.equal((await dana.raw('GET', url)).status, 404);
    await learn();
  });

  const download = async (device, name) => {
    const s = await device.state();
    const res = await device.raw('GET', s.me.proof.url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /private/);
    const file = path.join(tmp, name);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return file;
  };
  const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file])).streams;
  const video = async (device, source, w, hgt) => {
    await device.upload(source);
    await device.settled();
    const streams = probe(await download(device, `${device.name}.mp4`));
    const v = streams.find((s) => s.codec_type === 'video');
    assert.deepEqual([v.codec_name, v.pix_fmt, v.width, v.height], ['h264', 'yuv420p', w, hgt]);
    assert.ok(eval(v.avg_frame_rate) <= 30.5, v.avg_frame_rate); // z. B. "30/1"
    return streams;
  };

  await check('iPhone-Video (HEVC, HDR, 4K, 60 fps, hochkant) wird 720x1280 H.264 mit Ton', async () => {
    const streams = await video(ben, files.mov, 720, 1280);
    assert.equal(streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');
  });
  await check('Android-WebM wird 1280x720 H.264', () => video(dana, files.webm, 1280, 720));
  await check('Kleines Video mit ungeraden Maßen wird nicht vergrößert', () => video(cem, files.mp4, 640, 360));
  await check('HEIC-Foto wird JPEG', async () => {
    await anna.upload(files.heic);
    assert.equal((await anna.settled()).me.failed, false);
    const m = await sharp(await download(anna, 'Anna.jpg')).metadata();
    assert.deepEqual([m.format, m.width, m.height], ['jpeg', 1600, 1200]);
  });
  await check('Ersetzen: gedrehtes Foto steht richtig, Standort ist entfernt, alter Beweis weg', async () => {
    const old = (await cem.state()).me.proof.url;
    await cem.upload(files.jpg);
    await cem.settled();
    const m = await sharp(await download(cem, 'Cem.jpg')).metadata();
    assert.deepEqual([m.format, m.width, m.height, m.exif], ['jpeg', 1536, 2048, undefined]);
    assert.equal((await cem.raw('GET', old)).status, 404);
  });
  await check('Video lässt sich spulen (Range-Anfragen für iOS)', async () => {
    const res = await ben.raw('GET', (await ben.state()).me.proof.url, { headers: { range: 'bytes=0-1' } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 2);
  });

  step('4. Spät dazukommen');
  await fee.call('POST', `${party}/join`, { name: 'Fee' });
  await learn();
  await check('Fee bekommt eine eigene Quest', () => assert.equal(new Set(Object.values(quest)).size, 6));
  await fee.upload(files.png);
  await fee.settled();
  for (const d of six) {
    const { proof } = (await d.state()).me;
    if (proof) proofIds[d.name] = proof.url.split('/').pop();
  }
  await check('Beweise sind vor der Auflösung für alle anderen gesperrt', async () => {
    await assertNoLeak();
    for (const [name, id] of Object.entries(proofIds)) {
      for (const d of [...six, tv, stranger]) {
        const { status } = await d.raw('GET', `${party}/media/${id}`);
        assert.equal(status, d.name === name ? 200 : 404, `${d.name} ruft Beweis von ${name} ab: ${status}`);
      }
    }
  });

  step('Erwischt!');
  const idOf = {};
  for (const d of six) idOf[d.name] = (await d.state()).me.id;
  const accuse = (from, to, expected = 200) => from.call('POST', `${party}/accusations`, { player: idOf[to.name] }, expected);
  const answer = (d, id, value, expected = 200) => d.call('POST', `${party}/accusations/${id}/answer`, { quest: value }, expected);
  const incoming = async (d) => (await d.state()).accusations.incoming;

  await check('Nur der Beschuldigte sieht seine Quest zur Auswahl, der Ankläger nichts', async () => {
    await emil.upload(files.jpg2);
    proofIds.Emil = (await emil.settled()).me.proof.url.split('/').pop();
    await accuse(fee, emil);
    const q = await incoming(emil);
    assert.deepEqual([q.from, q.quests], ['Fee', [quest.Emil]]);
    assert.deepEqual((await fee.state()).accusations.outgoing, { id: q.id, to: 'Emil' });
    await assertNoLeak();
  });
  await check('Offene Beschuldigung: kein Ausweichen per Tausch, keine zweite, niemand anders antwortet', async () => {
    const { id } = await incoming(emil);
    assert.match((await emil.call('POST', `${party}/swap`, undefined, 409)).error, /erwischt/);
    await accuse(cem, emil, 409);
    await accuse(fee, cem, 409);
    await answer(fee, id, quest.Emil, 409);
    await answer(cem, id, null, 409);
    await answer(emil, id, quest.Cem, 400);
    await answer(emil, id, undefined, 400);
    await accuse(anna, anna, 400);
    await anna.call('POST', `${party}/accusations`, { player: 999999 }, 400);
  });
  await check('Beschuldigung übersteht einen Neustart', async () => {
    const before = await incoming(emil);
    await restart('SIGTERM');
    assert.deepEqual(await incoming(emil), before);
  });
  await check('Treffer: Quest verbrannt, Beweis gelöscht, kein Upload und kein Tausch mehr', async () => {
    const { id } = await incoming(emil);
    await answer(emil, id, quest.Emil);
    await answer(emil, id, null, 409); // zweite Antwort zählt nicht
    const s = await emil.state();
    assert.deepEqual([s.me.burned, s.me.proof, s.accusations.incoming], [true, null, null]);
    assert.equal((await emil.raw('GET', `${party}/media/${proofIds.Emil}`)).status, 404);
    await emil.upload(files.jpg2, 409);
    await emil.call('POST', `${party}/swap`, undefined, 409);
    knows.Fee = 'Emil';
    const [entry] = (await fee.state()).accusations.log;
    assert.deepEqual([entry.hit, entry.byMe, entry.other, entry.quest], [true, true, 'Emil', quest.Emil]);
    await assertNoLeak();
  });
  await check('"Keine davon" verrät dem Ankläger nichts', async () => {
    await accuse(ben, dana);
    await answer(dana, (await incoming(dana)).id, null);
    const [entry] = (await ben.state()).accusations.log;
    assert.deepEqual([entry.hit, entry.quest], [false, null]);
    assert.equal((await dana.state()).me.burned, false);
    await assertNoLeak();
  });
  await check('Bereits Erwischte sehen für andere aus wie alle anderen', async () => {
    await accuse(cem, emil);
    const q = await incoming(emil);
    assert.deepEqual(q.quests, []);
    await answer(emil, q.id, quest.Emil, 400);
    await answer(emil, q.id, null);
    const host = JSON.stringify(await anna.state());
    assert.ok(!/"hit":true/.test(host) && !host.includes(quest.Emil), 'Der Host erfährt vom Treffer');
  });
  await check('Zurückziehen kostet nichts', async () => {
    await accuse(anna, ben);
    const { id } = (await anna.state()).accusations.outgoing;
    await ben.call('DELETE', `${party}/accusations/${id}`); // fremde Beschuldigung bleibt bestehen
    assert.ok(await incoming(ben));
    assert.match((await anna.call('POST', `${party}/host/start`, {}, 409)).error, /unbeantwortet/);
    await anna.call('DELETE', `${party}/accusations/${id}`);
    assert.equal(await incoming(ben), null);
  });
  await check('Sind alle Quests erwischt, endet die Party ohne Raterunde (auch mit Minuspunkten)', allCaught);

  step('5. Absturz während einer Umwandlung');
  await check('Umwandlung läuft nach dem Neustart weiter', async () => {
    await ben.upload(files.mov);
    const old = proofIds.Ben;
    await anna.call('POST', `${party}/host/start`, {}, 409); // wartet auf Bens Video
    await restart('SIGKILL');
    const s = await ben.settled();
    assert.equal(s.me.failed, false);
    proofIds.Ben = s.me.proof.url.split('/').pop();
    assert.notEqual(proofIds.Ben, old);
  });

  step('6. Auflösung');
  await check('Nur der Host darf starten', () => ben.call('POST', `${party}/host/start`, {}, 403));
  await anna.call('POST', `${party}/host/start`, {});
  await check('Nach dem Start sind Upload, Tausch und Erwischen gesperrt', async () => {
    await fee.upload(files.jpg2, 409);
    await accuse(fee, cem, 409);
    await fee.call('POST', `${party}/swap`, undefined, 409);
  });
  const gast = new Device('Gast');
  gast.party = party;
  await gast.call('POST', `${party}/join`, { name: 'Gast' });
  await check('Wer jetzt noch kommt, darf mitraten, hat aber keine Quest', async () => assert.equal((await gast.state()).me.quest, null));

  // Wer bei wem richtig liegt. Bei Cem und Fee errät es niemand, Fees Quest gilt als nicht geschafft.
  const plan = { Anna: ['Ben', 'Cem'], Ben: ['Anna', 'Gast'], Cem: [], Dana: ['Anna', 'Ben', 'Cem', 'Emil', 'Fee', 'Gast'], Fee: [] };
  const notDone = ['Fee'];
  const everyone = [...six, gast];
  const expected = Object.fromEntries(everyone.map((d) => [d.name, 0]));
  expected.Fee += 1; // hat Emil erwischt
  expected.Ben -= 1; // lag bei Dana falsch
  expected.Dana += 1;
  expected.Cem -= 1; // lag bei Emil falsch
  expected.Emil += 1;
  const seen = [];
  const shownWrong = new Set();

  for (let no = 1; no <= 5; no++) {
    let round = (await tv.call('GET', `${party}/tv-state`)).round;
    const { owner } = round;
    const ownerDevice = everyone.find((d) => d.name === owner);
    const guessers = everyone.filter((d) => d !== ownerDevice);
    seen.push(owner);
    console.log(`  Runde ${no}: ${owner}`);

    await check('Big Screen zeigt den Beweis, aber keine Lösung', async () => {
      assert.deepEqual([round.no, round.total, round.state, round.answer], [no, 5, 'guessing', undefined]);
      assert.equal((await tv.raw('GET', round.media.url)).status, 200);
      assert.equal((await stranger.raw('GET', round.media.url)).status, 404);
      await assertNoLeak(seen.concat(seen.slice(0, -1).map((n) => `quest:${n}`)));
    });
    await check('Handys zeigen 4 Antworten ohne Lösung', async () => {
      for (const d of guessers) {
        const { round: r } = await d.state();
        assert.equal(new Set(r.options).size, 4);
        assert.ok(r.options.includes(quest[owner]));
        assert.equal(r.answer, undefined);
        for (const [name, q] of Object.entries(quest)) if (name !== owner) assert.ok(!r.options.includes(q), `Quest von ${name} steht zur Auswahl`);
        if (d === anna) r.options.filter((o) => o !== quest[owner]).forEach((o) => { assert.ok(!shownWrong.has(o), 'falsche Antwort wiederholt sich'); shownWrong.add(o); });
      }
      const { round: own } = await ownerDevice.state();
      assert.deepEqual([own.mine, own.options], [true, undefined]);
    });
    await check('Host kann vor der Auflösung nichts bewerten, Besitzer nicht mitraten', async () => {
      await anna.call('POST', `${party}/host/done`, { round: round.id, done: false }, 409);
      await ownerDevice.call('POST', `${party}/guess`, { round: round.id, choice: 0 }, 403);
    });

    const vote = async (d, right) => {
      const { options } = (await d.state()).round;
      const correct = options.indexOf(quest[owner]);
      await d.call('POST', `${party}/guess`, { round: round.id, choice: right ? correct : (correct + 1) % 4 });
    };
    for (const d of guessers) {
      if (d === emil && owner === 'Ben') continue; // Emil verpasst eine Runde
      if (d === cem) await vote(d, !plan[owner].includes(d.name)); // Cem überlegt es sich anders
      await vote(d, plan[owner].includes(d.name));
    }

    if (no === 2) {
      await check('Neustart mitten in der Runde ändert nichts', async () => {
        const before = [await tv.call('GET', `${party}/tv-state`), ...await Promise.all(everyone.map((d) => d.state()))];
        await restart('SIGTERM');
        const after = [await tv.call('GET', `${party}/tv-state`), ...await Promise.all(everyone.map((d) => d.state()))];
        assert.deepEqual(after, before);
      });
    }

    await anna.call('POST', `${party}/host/answer`, { round: round.id });
    await check('Nach dem Auflösen zählt kein Tipp mehr', () => guessers[0].call('POST', `${party}/guess`, { round: round.id, choice: 0 }, 409));
    if (notDone.includes(owner)) await anna.call('POST', `${party}/host/done`, { round: round.id, done: false });
    await check('Antwort und richtige Tipps stimmen', async () => {
      round = (await tv.call('GET', `${party}/tv-state`)).round;
      assert.equal(round.answer.quest, quest[owner]);
      assert.deepEqual([...round.answer.right].sort(), [...plan[owner]].sort());
      assert.equal(round.answer.done, !notDone.includes(owner));
    });
    plan[owner].forEach((n) => { expected[n] += POINTS.guess; });
    if (!notDone.includes(owner)) expected[owner] += POINTS.done + (plan[owner].length ? 0 : POINTS.unguessed);

    // Doppeltipp des Hosts darf keine Runde überspringen.
    await Promise.all([1, 2, 3].map(() => anna.call('POST', `${party}/host/next`, { round: round.id })));
  }

  step('7. Ergebnis');
  await check('Alle fünf Beweise waren je einmal dran', () => assert.deepEqual([...seen].sort(), Object.keys(plan).sort()));
  const final = await anna.state();
  await check(`Punkte stimmen: ${JSON.stringify(expected)}`, () => {
    assert.equal(final.phase, 'finished');
    assert.deepEqual(Object.fromEntries(final.results.leaderboard.map((p) => [p.name, p.points])), { ...expected });
    const pts = final.results.leaderboard.map((p) => p.points);
    assert.deepEqual(pts, [...pts].sort((a, b) => b - a));
  });
  await check('Emils Quest steht am Ende als erwischt da und kam beim Raten nicht vor', () => {
    assert.deepEqual(final.results.caught, [{ owner: 'Emil', quest: quest.Emil, by: 'Fee' }]);
    assert.ok(!seen.includes('Emil') && !shownWrong.has(quest.Emil));
  });
  await check('Alle sehen dieselbe Rangliste und Galerie', async () => {
    for (const d of everyone) assert.deepEqual((await d.state()).results, final.results);
    assert.deepEqual((await tv.call('GET', `${party}/tv-state`)).results, final.results);
    for (const item of final.results.gallery) {
      assert.equal(item.quest, quest[item.owner]);
      assert.equal((await emil.raw('GET', item.url)).status, 200);
      assert.equal((await stranger.raw('GET', item.url)).status, 404);
    }
  });
  await check('ZIP gibt es nur für den Host, mit allen Beweisen', async () => {
    await ben.call('GET', `${party}/download.zip`, undefined, 403);
    const res = await anna.raw('GET', `${party}/download.zip`);
    assert.equal(res.status, 200);
    const zip = path.join(tmp, 'alles.zip');
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    execFileSync('unzip', ['-tq', zip]);
    assert.equal(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').length, 6);
  });
  await check('Persönlicher Link funktioniert auf neuem Gerät', async () => {
    const { url } = await ben.call('GET', `${party}/personal-link`);
    const phone = new Device('Bens neues Handy');
    phone.party = party;
    await phone.call('POST', `${party}/restore`, { token: url.split('#key=')[1] });
    assert.equal((await phone.state()).me.name, 'Ben');
  });
  await check('Mitglieder einer anderen Party kommen nicht an die Dateien', async () => {
    const other = new Device('Andere');
    const o = await other.call('POST', '/api/parties', { name: 'Andere' });
    const id = final.results.gallery[0].proofId;
    assert.equal((await other.raw('GET', `${party}/media/${id}`)).status, 404);
    assert.equal((await other.raw('GET', `/api/parties/${o.code}/media/${id}`)).status, 404);
    await other.call('DELETE', `/api/parties/${o.code}`);
  });

  if (process.env.KEEP) {
    console.log(`\nParty ${code} bleibt stehen.`);
    return;
  }
  step('8. Löschen');
  await check('Nur der Host kann löschen, danach ist alles weg', async () => {
    await ben.call('DELETE', party, undefined, 403);
    await anna.call('DELETE', party);
    await ben.call('GET', `${party}/state`, undefined, 404);
    assert.equal((await tv.raw('GET', final.results.gallery[0].url)).status, 404);
    if (!TARGET) {
      assert.deepEqual(fs.readdirSync(path.join(dataDir, 'media')), []);
      assert.deepEqual(fs.readdirSync(path.join(dataDir, 'incoming')), []);
    }
  });
}

main()
  .catch((err) => {
    failures.push('Abbruch');
    console.error('\nABBRUCH:', err);
  })
  .finally(() => {
    server?.kill('SIGTERM');
    console.log(`\n${passed} Prüfungen bestanden, ${failures.length} fehlgeschlagen.`);
    if (failures.length) {
      const log = path.join(tmp, 'server.log');
      if (fs.existsSync(log)) console.log(`\nServer-Log:\n${fs.readFileSync(log, 'utf8').slice(-3000)}`);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exitCode = failures.length ? 1 : 0;
  });
