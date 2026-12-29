const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const sharp = require('sharp');
const config = require('./config');
const db = require('./db');
const { ApiError } = require('./errors');

const mediaDir = path.join(config.dataDir, 'media');
const incomingDir = path.join(config.dataDir, 'incoming');
fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(incomingDir, { recursive: true });

const TOO_BIG = 'Die Datei ist zu groß. Erlaubt sind höchstens 90 MB. Tipp: Kürze das Video oder nimm ein Foto.';

const fileName = (proof) => `${proof.id}.${proof.kind === 'video' ? 'mp4' : 'jpg'}`;
const partyDir = (partyId) => path.join(mediaDir, String(partyId));
const finalPath = (proof) => path.join(partyDir(proof.party_id), fileName(proof));
const originalPath = (id) => path.join(incomingDir, id);

/* ---------- Annehmen ---------- */

async function receive(req, id) {
  if (Number(req.headers['content-length'] || 0) > config.maxUploadBytes) throw new ApiError(413, TOO_BIG);

  const disk = await fsp.statfs(config.dataDir);
  if (disk.bavail * disk.bsize < config.minFreeBytes + config.maxUploadBytes) {
    throw new ApiError(507, 'Auf dem Server ist kein Speicherplatz mehr frei. Sag bitte dem Host Bescheid.');
  }

  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, done) {
      size += chunk.length;
      // Den Rest nur lesen und verwerfen: Bräche die Verbindung ab, käme die Fehlermeldung nie an.
      if (size <= config.maxUploadBytes) done(null, chunk);
      else done(size > 2 * config.maxUploadBytes ? new ApiError(413, TOO_BIG) : null);
    },
  });
  const target = originalPath(id);
  try {
    await pipeline(req, limit, fs.createWriteStream(target));
    if (size > config.maxUploadBytes) throw new ApiError(413, TOO_BIG);
    if (!size) throw new ApiError(400, 'Die Datei ist leer.');
    const format = await sniff(target);
    if (!format) throw new ApiError(415, 'Dieses Format geht leider nicht. Bitte nimm ein Foto oder ein Video.');
    return format;
  } catch (err) {
    await fsp.rm(target, { force: true });
    throw err;
  }
}

// Der Inhalt entscheidet, nicht Dateiname oder Content-Type. ffmpeg bekommt später genau dieses
// Format vorgegeben, damit untergeschobene Playlists keine anderen Dateien nachladen können.
async function sniff(file) {
  const handle = await fsp.open(file);
  const buf = Buffer.alloc(64);
  try {
    await handle.read(buf, 0, 64, 0);
  } finally {
    await handle.close();
  }
  const ascii = (from, to) => buf.toString('latin1', from, to);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image';
  if (ascii(1, 4) === 'PNG') return 'image';
  if (ascii(0, 4) === 'GIF8') return 'image';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  if (ascii(4, 8) === 'ftyp') {
    const end = Math.min(64, Math.max(16, buf.readUInt32BE(0)));
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(i, i + 4));
    if (/^(avif|avis)$/.test(brands[0]) || (brands[0] === 'mif1' && brands.includes('avif'))) return 'image';
    if (/^(hei[cxms]|hev[cxms]|mif1|msf1)$/.test(brands[0])) return 'heic';
    return 'mov';
  }
  if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(ascii(4, 8))) return 'mov';
  return null;
}

const kindOf = (format) => (format === 'mov' || format === 'matroska' ? 'video' : 'image');

/* ---------- Umwandeln ---------- */

const children = new Set();
let stopping = false;

function exec(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), config.convertTimeoutMs);
    // Die App soll auch während einer Umwandlung flott bleiben.
    try { os.setPriority(child.pid, 10); } catch { /* nicht überall erlaubt */ }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const finish = (error) => {
      clearTimeout(timer);
      children.delete(child);
      if (error) reject(error); else resolve(out);
    };
    child.on('error', finish);
    child.on('close', (code) => finish(code === 0 ? null : new Error(`${cmd} beendet mit ${code}: ${err}`)));
  });
}

async function convertImage(input, output, format) {
  let source = input;
  const decoded = `${input}.jpg`;
  try {
    if (format === 'heic') {
      await exec(process.execPath, [path.join(__dirname, 'heic.js'), input, decoded]);
      source = decoded;
    }
    // rotate() übernimmt die EXIF-Drehung. Alle Metadaten inkl. GPS fallen dabei weg.
    await sharp(source)
      .rotate()
      .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 84 })
      .toFile(output);
  } finally {
    await fsp.rm(decoded, { force: true });
  }
}

// Höchstens 1280x720 im Quer- und 720x1280 im Hochformat, nie vergrößern.
const SCALE = "scale=w='if(gte(iw,ih),min(1280,iw),min(720,iw))':h='if(gte(iw,ih),min(720,ih),min(1280,ih))'"
  + ':force_original_aspect_ratio=decrease:force_divisible_by=2';
// iPhones filmen standardmäßig in HDR. Ohne Tonemapping sähe das im SDR-Video flau aus.
const TONEMAP = 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,'
  + 'zscale=t=bt709:m=bt709:r=tv';

async function convertVideo(input, output, format) {
  const inputArgs = ['-protocol_whitelist', 'file', '-f', format, '-i', input];
  const transfer = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', ...inputArgs]);
  const run = (filter) => exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...inputArgs,
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', `${filter},setsar=1,format=yuv420p`, '-fpsmax', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-max_muxing_queue_size', '1024',
    '-movflags', '+faststart', '-f', 'mp4', output]);

  if (/arib-std-b67|smpte2084/.test(transfer)) {
    try {
      return await run(`${SCALE},${TONEMAP}`);
    } catch (err) {
      if (stopping) throw err;
      console.warn(`HDR-Umwandlung ging nicht, versuche es ohne: ${err.message.split('\n')[0]}`);
    }
  }
  return run(SCALE);
}

/* ---------- Warteschlangen: Fotos müssen nicht auf Videos warten ---------- */

const queues = { image: { jobs: [], busy: false }, video: { jobs: [], busy: false } };

function enqueue(proof) {
  queues[proof.kind].jobs.push(proof.id);
  work(queues[proof.kind]);
}

async function work(queue) {
  if (queue.busy) return;
  queue.busy = true;
  while (queue.jobs.length && !stopping) {
    const id = queue.jobs.shift();
    try {
      await processProof(id);
    } catch (err) {
      console.error(`Beweis ${id}:`, err);
    }
  }
  queue.busy = false;
}

async function processProof(id) {
  const proof = db.get('SELECT * FROM proofs WHERE id = ?', id);
  if (!proof || proof.status !== 'processing') return discard(id);
  const input = originalPath(id);
  const output = finalPath(proof);
  const partial = `${output}.part`;
  let ok = false;
  try {
    db.run('UPDATE proofs SET attempts = attempts + 1 WHERE id = ?', id);
    if (proof.attempts >= 3) throw new Error('Drei Versuche sind fehlgeschlagen.');
    await fsp.mkdir(path.dirname(output), { recursive: true });
    const started = Date.now();
    if (proof.kind === 'video') await convertVideo(input, partial, proof.format);
    else await convertImage(input, partial, proof.format);
    await fsp.rename(partial, output);
    ok = true;
    console.log(`Beweis ${id} (${proof.format}) umgewandelt in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  } catch (err) {
    if (stopping) return undefined; // bleibt auf "processing" und läuft nach dem Neustart weiter
    console.error(`Beweis ${id} konnte nicht umgewandelt werden: ${err.message}`);
    await fsp.rm(partial, { force: true });
  }

  // Inzwischen kann der Beweis ersetzt, die Party gelöscht oder die Auflösung gestartet worden sein.
  const party = db.get('SELECT * FROM parties WHERE id = ?', proof.party_id);
  const current = db.get('SELECT * FROM proofs WHERE id = ?', id);
  if (!party || !current) {
    await discard(id);
    await fsp.rm(output, { force: true });
    if (!party) await fsp.rm(partyDir(proof.party_id), { recursive: true, force: true });
    return undefined;
  }
  if (ok && party.phase === 'lobby') {
    db.run("UPDATE proofs SET status = 'ready' WHERE id = ?", id);
    removeProofs(db.all('SELECT * FROM proofs WHERE player_id = ? AND seq < ?', proof.player_id, proof.seq));
  } else if (ok) {
    removeProofs([current]);
  } else {
    db.run("UPDATE proofs SET status = 'failed' WHERE id = ?", id);
  }
  return discard(id);
}

const discard = (id) => fsp.rm(originalPath(id), { force: true });

function removeProofs(proofs) {
  for (const proof of proofs) {
    db.run('DELETE FROM proofs WHERE id = ?', proof.id);
    fs.rmSync(finalPath(proof), { force: true });
    // Läuft die Umwandlung noch, räumt processProof() danach selbst auf.
    fs.rmSync(originalPath(proof.id), { force: true });
  }
}

const removeParty = (partyId) => fs.rmSync(partyDir(partyId), { recursive: true, force: true });

// Nach einem Neustart: Reste abgebrochener Uploads löschen, offene Umwandlungen fortsetzen.
function resume() {
  const open = db.all("SELECT * FROM proofs WHERE status = 'processing' ORDER BY seq");
  const keep = new Set(open.map((p) => p.id));
  for (const name of fs.readdirSync(incomingDir)) {
    if (!keep.has(name)) fs.rmSync(path.join(incomingDir, name), { force: true });
  }
  open.forEach(enqueue);
  if (open.length) console.log(`${open.length} offene Umwandlung(en) werden fortgesetzt.`);
}

function stop() {
  stopping = true;
  for (const child of children) child.kill('SIGKILL');
}

module.exports = {
  mediaDir, receive, kindOf, enqueue, removeProofs, removeParty, discard, resume, stop, fileName, finalPath,
};
