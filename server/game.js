const crypto = require('node:crypto');
const db = require('./db');
const media = require('./media');
const quests = require('./quests');
const config = require('./config');
const { ApiError } = require('./errors');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // ohne I, L, O, 0, 1
const randomCode = (n) => Array.from({ length: n }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const pick = (list) => list[crypto.randomInt(list.length)];
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const normalizeCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const playersOf = (party) => db.all('SELECT * FROM players WHERE party_id = ? ORDER BY id', party.id);
const roundsOf = (party) => db.all('SELECT * FROM rounds WHERE party_id = ? ORDER BY idx', party.id);
const currentRound = (party) => db.get('SELECT * FROM rounds WHERE party_id = ? AND idx = ?', party.id, party.round_idx);
const guessesOf = (round) => db.all('SELECT * FROM guesses WHERE round_id = ?', round.id);

const findParty = (code) => db.get('SELECT * FROM parties WHERE code = ?', normalizeCode(code));
const findPlayer = (party, token) =>
  (token ? db.get('SELECT * FROM players WHERE party_id = ? AND token = ?', party.id, String(token)) : undefined);

/* ---------- Party und Spieler ---------- */

function cleanName(raw) {
  const name = String(raw ?? '').normalize('NFC').replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!name) throw new ApiError(400, 'Bitte gib deinen Namen ein.');
  if ([...name].length > 20) throw new ApiError(400, 'Der Name darf höchstens 20 Zeichen haben.');
  return name;
}

function createParty(rawName) {
  const name = cleanName(rawName);
  return db.tx(() => {
    let code;
    do code = randomCode(6); while (findParty(code));
    const { lastInsertRowid } = db.run(
      'INSERT INTO parties (code, tv_code, tv_token, created_at) VALUES (?, ?, ?, ?)',
      code, randomCode(8), randomToken(), Date.now(),
    );
    const party = db.get('SELECT * FROM parties WHERE id = ?', lastInsertRowid);
    return { party, player: insertPlayer(party, name, { isHost: 1 }) };
  });
}

function insertPlayer(party, name, { isHost = 0, nonce = null } = {}) {
  const quest = party.phase === 'lobby' ? freeQuest(party) : null;
  const { lastInsertRowid } = db.run(
    'INSERT INTO players (party_id, name, name_key, token, nonce, is_host, quest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    party.id, name, name.toLocaleLowerCase('de'), randomToken(), nonce, isHost, quest, Date.now(),
  );
  return db.get('SELECT * FROM players WHERE id = ?', lastInsertRowid);
}

function join(party, rawName, rawNonce) {
  const nonce = rawNonce ? String(rawNonce).slice(0, 64) : null;
  if (nonce) {
    const known = db.get('SELECT * FROM players WHERE party_id = ? AND nonce = ?', party.id, nonce);
    if (known) return known;
  }
  const name = cleanName(rawName);
  if (party.phase === 'finished') throw new ApiError(409, 'Diese Party ist schon vorbei.');
  const players = playersOf(party);
  if (players.length >= config.maxPlayers) {
    throw new ApiError(409, `Die Party ist voll (höchstens ${config.maxPlayers} Personen).`);
  }
  if (players.some((p) => p.name_key === name.toLocaleLowerCase('de'))) {
    throw new ApiError(409, 'Diesen Namen gibt es schon. Nimm bitte einen anderen, zum Beispiel mit Anfangsbuchstaben.');
  }
  return insertPlayer(party, name, { nonce });
}

// Jede Quest gibt es pro Party möglichst nur einmal, auch zurückgegebene kommen nicht wieder.
function freeQuest(party, notThis = null) {
  const players = playersOf(party);
  const active = new Set(players.map((p) => p.quest));
  const returned = new Set(players.map((p) => p.old_quest));
  const pool = quests.all().filter((q) => q !== notThis);
  const fresh = pool.filter((q) => !active.has(q) && !returned.has(q));
  if (fresh.length) return pick(fresh);
  const inactive = pool.filter((q) => !active.has(q));
  return pick(inactive.length ? inactive : pool);
}

function swapQuest(party, player) {
  if (party.phase !== 'lobby') throw new ApiError(409, 'Die Auflösung läuft schon, Tauschen geht nicht mehr.');
  if (player.old_quest) throw new ApiError(409, 'Du hast deine Quest schon einmal getauscht.');
  if (isBurned(player)) throw new ApiError(409, 'Deine Quest wurde erwischt, Tauschen geht nicht mehr.');
  if (openAccusation('accused_id', player)) throw new ApiError(409, 'Beantworte zuerst, ob du erwischt wurdest.');
  db.tx(() => {
    db.run('UPDATE players SET quest = ?, old_quest = quest WHERE id = ?', freeQuest(party, player.quest), player.id);
    // Der alte Beweis passt nicht mehr zur neuen Quest.
    media.removeProofs(db.all('SELECT * FROM proofs WHERE player_id = ?', player.id));
  });
}

function deleteParty(party) {
  const proofs = db.all('SELECT * FROM proofs WHERE party_id = ?', party.id);
  db.run('DELETE FROM parties WHERE id = ?', party.id);
  proofs.forEach((p) => media.discard(p.id).catch(() => {}));
  media.removeParty(party.id);
}

/* ---------- Erwischt! ---------- */

const accusationsOf = (party, status) =>
  db.all('SELECT * FROM accusations WHERE party_id = ? AND status = ? ORDER BY id', party.id, status);
const openAccusation = (role, player) =>
  db.get(`SELECT * FROM accusations WHERE ${role} = ? AND status = 'open'`, player.id);

// Eine erwischte Quest ist verbrannt: kein Beweis, keine Punkte, keine Raterunde.
const isBurned = (player) => Boolean(player.quest && db.get(
  "SELECT 1 AS yes FROM accusations WHERE accused_id = ? AND status = 'hit' AND quest = ?", player.id, player.quest,
));
const openQuests = (player) => (player.quest && !isBurned(player) ? [player.quest] : []);

// Die Antwort darf nie verraten, ob jemand überhaupt noch eine offene Quest hat.
function accuse(party, player, accusedId) {
  if (party.phase !== 'lobby') throw new ApiError(409, 'Die Auflösung läuft schon, Erwischen geht nicht mehr.');
  const accused = Number.isInteger(accusedId)
    && db.get('SELECT * FROM players WHERE id = ? AND party_id = ?', accusedId, party.id);
  if (!accused) throw new ApiError(400, 'Wähle aus, wen du erwischt hast.');
  if (accused.id === player.id) throw new ApiError(400, 'Dich selbst kannst du nicht erwischen.');
  if (openAccusation('accuser_id', player)) throw new ApiError(409, 'Du wartest noch auf eine Antwort.');
  if (openAccusation('accused_id', accused)) {
    throw new ApiError(409, `${accused.name} muss gerade schon jemand anderem antworten. Versuch es gleich noch einmal.`);
  }
  db.run('INSERT INTO accusations (party_id, accuser_id, accused_id, created_at) VALUES (?, ?, ?, ?)',
    party.id, player.id, accused.id, Date.now());
}

function withdrawAccusation(player, id) {
  db.run("DELETE FROM accusations WHERE id = ? AND accuser_id = ? AND status = 'open'", id, player.id);
}

// quest = null bedeutet "Keine davon".
function answerAccusation(party, player, id, quest) {
  const accusation = db.get(
    "SELECT * FROM accusations WHERE id = ? AND accused_id = ? AND status = 'open'", id, player.id,
  );
  if (!accusation || party.phase !== 'lobby') throw new ApiError(409, 'Das ist schon erledigt.');
  if (quest === null) {
    db.run("UPDATE accusations SET status = 'miss' WHERE id = ?", id);
    return;
  }
  if (!openQuests(player).includes(quest)) throw new ApiError(400, 'Ungültige Antwort.');
  db.tx(() => {
    db.run("UPDATE accusations SET status = 'hit', quest = ? WHERE id = ?", quest, id);
    media.removeProofs(db.all('SELECT * FROM proofs WHERE player_id = ?', player.id));
  });
}

/* ---------- Beweise ---------- */

const receiving = new Map(); // party.id -> Zahl der gerade laufenden Uploads

function assertCanUpload(party, player) {
  if (!party || !player) throw new ApiError(404, 'Diese Party gibt es nicht mehr.');
  if (party.phase !== 'lobby') throw new ApiError(409, 'Die Auflösung hat schon begonnen. Beweise können nicht mehr geändert werden.');
  if (isBurned(player)) throw new ApiError(409, 'Deine Quest wurde erwischt. Dafür zählt kein Beweis mehr.');
}

async function uploadProof(party, player, req) {
  assertCanUpload(party, player);
  const id = crypto.randomBytes(12).toString('hex');
  receiving.set(party.id, (receiving.get(party.id) || 0) + 1);
  let format;
  try {
    format = await media.receive(req, id);
  } finally {
    const left = receiving.get(party.id) - 1;
    if (left) receiving.set(party.id, left); else receiving.delete(party.id);
  }

  // Ein Upload dauert. Danach muss alles noch einmal geprüft werden.
  try {
    const freshParty = db.get('SELECT * FROM parties WHERE id = ?', party.id);
    const freshPlayer = db.get('SELECT * FROM players WHERE id = ?', player.id);
    assertCanUpload(freshParty, freshPlayer);
    if (freshPlayer.quest !== player.quest) {
      throw new ApiError(409, 'Du hast inzwischen deine Quest getauscht. Bitte lade einen neuen Beweis hoch.');
    }
  } catch (err) {
    await media.discard(id);
    throw err;
  }
  // Der letzte fertige Beweis bleibt, bis der neue umgewandelt ist. Alles andere ist überholt.
  media.removeProofs(db.all("SELECT * FROM proofs WHERE player_id = ? AND status <> 'ready'", player.id));
  const kind = media.kindOf(format);
  db.run(
    "INSERT INTO proofs (id, party_id, player_id, format, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'processing', ?)",
    id, party.id, player.id, format, kind, Date.now(),
  );
  media.enqueue({ id, kind });
}

const readyProof = (player) =>
  db.get("SELECT * FROM proofs WHERE player_id = ? AND status = 'ready' ORDER BY seq DESC LIMIT 1", player.id);

const pendingCount = (party) => (receiving.get(party.id) || 0)
  + db.get("SELECT COUNT(*) AS n FROM proofs WHERE party_id = ? AND status = 'processing'", party.id).n;

// Wer darf diese Datei jetzt sehen? player = null bedeutet Big Screen.
function visibleProof(party, player, proofId) {
  const proof = db.get("SELECT * FROM proofs WHERE id = ? AND party_id = ? AND status = 'ready'", proofId, party.id);
  if (!proof) return null;
  if (player && proof.player_id === player.id) return proof;
  if (party.phase === 'lobby') return null;
  const round = db.get('SELECT * FROM rounds WHERE party_id = ? AND proof_id = ?', party.id, proofId);
  if (!round) return null;
  return party.phase === 'finished' || round.idx <= party.round_idx ? proof : null;
}

/* ---------- Auflösung ---------- */

// Wurden alle Quests erwischt, gibt es nichts zu raten. Die Party muss trotzdem enden können.
const canStart = (party) => playersOf(party).some(readyProof) || accusationsOf(party, 'hit').length > 0;

function startReveal(party, force) {
  if (party.phase !== 'lobby') return;
  const uploads = pendingCount(party);
  const accusations = accusationsOf(party, 'open').length;
  if ((uploads || accusations) && !force) {
    throw new ApiError(409, [
      uploads === 1 && 'Ein Beweis wird gerade noch hochgeladen oder umgewandelt.',
      uploads > 1 && `${uploads} Beweise werden gerade noch hochgeladen oder umgewandelt.`,
      accusations === 1 && 'Ein „Erwischt!“ ist noch unbeantwortet.',
      accusations > 1 && `${accusations} „Erwischt!“ sind noch unbeantwortet.`,
    ].filter(Boolean).join(' '), { pending: uploads + accusations });
  }
  const players = playersOf(party);
  const entries = shuffle(players.map((player) => ({ player, proof: readyProof(player) })).filter((e) => e.proof));
  if (!canStart(party)) throw new ApiError(409, 'Es gibt noch keinen fertigen Beweis.');

  // Falsche Antworten sind möglichst weder vergebene Quests (das würde sie verraten)
  // noch solche, die schon einmal zur Auswahl standen (die wären als falsch erkennbar).
  const assigned = new Set(players.map((p) => p.quest));
  const shown = new Set();
  db.tx(() => {
    entries.forEach(({ player, proof }, idx) => {
      const pool = shuffle([...new Set([...quests.all(), ...assigned])].filter((q) => q && q !== player.quest));
      const rank = (q) => (assigned.has(q) ? 2 : shown.has(q) ? 1 : 0);
      const wrong = pool.sort((a, b) => rank(a) - rank(b)).slice(0, 3);
      wrong.forEach((q) => shown.add(q));
      const options = shuffle([player.quest, ...wrong]);
      db.run(
        'INSERT INTO rounds (party_id, idx, player_id, proof_id, kind, quest, options, correct) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        party.id, idx, player.id, proof.id, proof.kind, player.quest, JSON.stringify(options), options.indexOf(player.quest),
      );
    });
    db.run("DELETE FROM accusations WHERE party_id = ? AND status = 'open'", party.id);
    db.run("UPDATE parties SET phase = ?, round_idx = 0, round_state = 'guessing' WHERE id = ?",
      entries.length ? 'reveal' : 'finished', party.id);
  });
}

function guess(party, player, roundId, choice) {
  const round = party.phase === 'reveal' ? currentRound(party) : null;
  if (!round || round.id !== roundId || party.round_state !== 'guessing') {
    throw new ApiError(409, 'Zu spät, diese Runde ist schon aufgelöst.');
  }
  if (round.player_id === player.id) throw new ApiError(403, 'Bei deinem eigenen Beweis darfst du nicht mitraten.');
  if (!Number.isInteger(choice) || choice < 0 || choice > 3) throw new ApiError(400, 'Ungültige Antwort.');
  db.run(
    'INSERT INTO guesses (round_id, player_id, choice) VALUES (?, ?, ?) ON CONFLICT (round_id, player_id) DO UPDATE SET choice = excluded.choice',
    round.id, player.id, choice,
  );
}

// showAnswer und nextRound nennen immer die Runde, die der Host gerade sieht.
// Ein Doppeltipp oder ein wiederholter Request bewirkt deshalb nichts.
function showAnswer(party, roundId) {
  const round = party.phase === 'reveal' ? currentRound(party) : null;
  if (round && round.id === roundId) db.run("UPDATE parties SET round_state = 'answer' WHERE id = ?", party.id);
}

function nextRound(party, roundId) {
  const round = party.phase === 'reveal' ? currentRound(party) : null;
  if (!round || round.id !== roundId || party.round_state !== 'answer') return;
  const next = db.get('SELECT id FROM rounds WHERE party_id = ? AND idx = ?', party.id, party.round_idx + 1);
  if (next) db.run("UPDATE parties SET round_idx = round_idx + 1, round_state = 'guessing' WHERE id = ?", party.id);
  else db.run("UPDATE parties SET phase = 'finished' WHERE id = ?", party.id);
}

const isAnswered = (party, round) => party.phase === 'finished'
  || (party.phase === 'reveal'
    && (round.idx < party.round_idx || (round.idx === party.round_idx && party.round_state === 'answer')));

function setDone(party, roundId, done) {
  const round = db.get('SELECT * FROM rounds WHERE id = ? AND party_id = ?', roundId, party.id);
  if (!round || !isAnswered(party, round)) throw new ApiError(409, 'Das geht erst, wenn die Quest aufgelöst ist.');
  db.run('UPDATE rounds SET done = ? WHERE id = ?', done ? 1 : 0, round.id);
}

/* ---------- Punkte ---------- */

const POINTS = { done: 2, unguessed: 2, guess: 1, caught: 1, wrongAccuser: -1, wrongAccused: 1 };

function scoreRound(round) {
  const right = guessesOf(round).filter((g) => g.choice === round.correct).map((g) => g.player_id);
  const owner = round.done ? POINTS.done + (right.length ? 0 : POINTS.unguessed) : 0;
  return { right, owner };
}

function results(party) {
  const players = playersOf(party);
  const nameOf = new Map(players.map((p) => [p.id, p.name]));
  const points = new Map(players.map((p) => [p.id, 0]));
  const add = (id, n) => points.set(id, points.get(id) + n);
  const gallery = roundsOf(party).map((round) => {
    const { right, owner } = scoreRound(round);
    add(round.player_id, owner);
    right.forEach((id) => add(id, POINTS.guess));
    return {
      roundId: round.id,
      proofId: round.proof_id,
      kind: round.kind,
      url: mediaUrl(party, round.proof_id),
      owner: nameOf.get(round.player_id),
      quest: round.quest,
      done: Boolean(round.done),
      right: right.map((id) => nameOf.get(id)),
    };
  });
  const caught = accusationsOf(party, 'hit').map((a) => {
    add(a.accuser_id, POINTS.caught);
    return { owner: nameOf.get(a.accused_id), quest: a.quest, by: nameOf.get(a.accuser_id) };
  });
  for (const a of accusationsOf(party, 'miss')) {
    add(a.accuser_id, POINTS.wrongAccuser);
    add(a.accused_id, POINTS.wrongAccused);
  }
  const sorted = players
    .map((p) => ({ id: p.id, name: p.name, points: points.get(p.id) }))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name, 'de'));
  const leaderboard = sorted.map((p) => ({ ...p, rank: 1 + sorted.filter((o) => o.points > p.points).length }));
  return { leaderboard, gallery, caught };
}

/* ---------- Was ein Gerät sehen darf ---------- */

const mediaUrl = (party, proofId) => `/api/parties/${party.code}/media/${proofId}`;

// Nur hier entsteht, was über eine Runde nach außen geht. Lösung und Quest gibt es erst nach dem Auflösen.
function roundView(party, viewer) {
  const round = currentRound(party);
  const players = playersOf(party);
  const nameOf = new Map(players.map((p) => [p.id, p.name]));
  const guesses = guessesOf(round);
  const view = {
    id: round.id,
    no: round.idx + 1,
    total: db.get('SELECT COUNT(*) AS n FROM rounds WHERE party_id = ?', party.id).n,
    state: party.round_state,
    owner: nameOf.get(round.player_id),
    guessed: guesses.length,
    guessers: players.length - 1,
  };
  if (viewer) {
    view.mine = viewer.id === round.player_id;
    if (!view.mine) view.options = JSON.parse(round.options);
    view.choice = guesses.find((g) => g.player_id === viewer.id)?.choice ?? null;
    if (viewer.is_host) {
      const has = new Set(guesses.map((g) => g.player_id));
      view.missing = players.filter((p) => p.id !== round.player_id && !has.has(p.id)).map((p) => p.name);
    }
  } else {
    view.media = { kind: round.kind, url: mediaUrl(party, round.proof_id) };
  }
  if (party.round_state === 'answer') {
    const { right, owner } = scoreRound(round);
    view.answer = {
      quest: round.quest,
      correct: round.correct,
      done: Boolean(round.done),
      right: right.map((id) => nameOf.get(id)),
      ownerPoints: owner,
    };
  }
  return view;
}

// Der Text einer Quest steht hier nur für den Beschuldigten oder nach einem bestätigten Treffer.
function accusationView(party, me) {
  const nameOf = new Map(playersOf(party).map((p) => [p.id, p.name]));
  const mine = db.all('SELECT * FROM accusations WHERE accuser_id = ? OR accused_id = ? ORDER BY id DESC', me.id, me.id);
  const incoming = mine.find((a) => a.status === 'open' && a.accused_id === me.id);
  const outgoing = mine.find((a) => a.status === 'open' && a.accuser_id === me.id);
  return {
    incoming: incoming ? { id: incoming.id, from: nameOf.get(incoming.accuser_id), quests: openQuests(me) } : null,
    outgoing: outgoing ? { id: outgoing.id, to: nameOf.get(outgoing.accused_id) } : null,
    log: mine.filter((a) => a.status !== 'open').map((a) => ({
      id: a.id,
      hit: a.status === 'hit',
      byMe: a.accuser_id === me.id,
      other: nameOf.get(a.accuser_id === me.id ? a.accused_id : a.accuser_id),
      quest: a.quest,
    })),
  };
}

function playerState(party, me, links) {
  const players = playersOf(party);
  const proofs = db.all('SELECT * FROM proofs WHERE player_id = ? ORDER BY seq DESC', me.id);
  const ready = proofs.find((p) => p.status === 'ready');
  const state = {
    member: true,
    code: party.code,
    phase: party.phase,
    hostName: players.find((p) => p.is_host).name,
    me: {
      id: me.id,
      name: me.name,
      isHost: Boolean(me.is_host),
      quest: me.quest,
      swapped: Boolean(me.old_quest),
      burned: isBurned(me),
      proof: ready ? { kind: ready.kind, url: mediaUrl(party, ready.id) } : null,
      processing: proofs.some((p) => p.status === 'processing'),
      failed: proofs[0]?.status === 'failed',
    },
    players: players.map((p) => ({ id: p.id, name: p.name, isHost: Boolean(p.is_host) })),
    maxUploadBytes: config.maxUploadBytes,
  };
  if (me.is_host) {
    const withProof = new Set(
      db.all("SELECT DISTINCT player_id FROM proofs WHERE party_id = ? AND status = 'ready'", party.id).map((r) => r.player_id),
    );
    state.host = {
      joinUrl: links.join,
      tvUrl: links.tv,
      tvCode: party.tv_code,
      pending: pendingCount(party),
      hasProof: players.map((p) => withProof.has(p.id)),
      canStart: canStart(party),
    };
  }
  if (party.phase === 'lobby') state.accusations = accusationView(party, me);
  if (party.phase === 'reveal') state.round = roundView(party, me);
  if (party.phase === 'finished') state.results = results(party);
  return state;
}

function tvState(party, links) {
  const players = playersOf(party);
  const state = {
    code: party.code,
    phase: party.phase,
    hostName: players.find((p) => p.is_host).name,
    players: players.map((p) => p.name),
  };
  if (party.phase === 'lobby') {
    state.joinUrl = links.join;
    state.proofs = db.get("SELECT COUNT(DISTINCT player_id) AS n FROM proofs WHERE party_id = ? AND status = 'ready'", party.id).n;
  }
  if (party.phase === 'reveal') state.round = roundView(party, null);
  if (party.phase === 'finished') state.results = results(party);
  return state;
}

module.exports = {
  normalizeCode, findParty, findPlayer, createParty, join, swapQuest, deleteParty, uploadProof, visibleProof,
  accuse, withdrawAccusation, answerAccusation, startReveal, guess, showAnswer, nextRound, setDone, results, playerState, tvState,
};
