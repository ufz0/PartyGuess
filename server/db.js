const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.dataDir, { recursive: true });
const db = new DatabaseSync(path.join(config.dataDir, 'party.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS parties (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    code        TEXT NOT NULL UNIQUE,
    tv_code     TEXT NOT NULL UNIQUE,
    tv_token    TEXT NOT NULL,
    phase       TEXT NOT NULL DEFAULT 'lobby',     -- lobby | reveal | finished
    round_idx   INTEGER NOT NULL DEFAULT 0,
    round_state TEXT NOT NULL DEFAULT 'guessing',  -- guessing | answer
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS players (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id   INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    name_key   TEXT NOT NULL,
    token      TEXT NOT NULL,
    nonce      TEXT,               -- macht wiederholtes Beitreten bei Funkloch harmlos
    is_host    INTEGER NOT NULL DEFAULT 0,
    quest      TEXT,               -- NULL = erst während der Auflösung dazugekommen
    old_quest  TEXT,               -- gesetzt = Tausch verbraucht
    created_at INTEGER NOT NULL,
    UNIQUE (party_id, name_key)
  );
  CREATE TABLE IF NOT EXISTS proofs (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    id         TEXT NOT NULL UNIQUE,
    party_id   INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    player_id  INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    format     TEXT NOT NULL,      -- erkanntes Eingabeformat
    kind       TEXT NOT NULL,      -- image | video
    status     TEXT NOT NULL,      -- processing | ready | failed
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proofs_player ON proofs(player_id);
  CREATE TABLE IF NOT EXISTS rounds (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id  INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    idx       INTEGER NOT NULL,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    proof_id  TEXT NOT NULL,
    kind      TEXT NOT NULL,
    quest     TEXT NOT NULL,
    options   TEXT NOT NULL,       -- JSON-Array mit 4 Texten
    correct   INTEGER NOT NULL,
    done      INTEGER NOT NULL DEFAULT 1,
    UNIQUE (party_id, idx)
  );
  CREATE TABLE IF NOT EXISTS guesses (
    round_id  INTEGER NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    choice    INTEGER NOT NULL,
    PRIMARY KEY (round_id, player_id)
  );
  CREATE TABLE IF NOT EXISTS accusations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id   INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    accuser_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    accused_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    status     TEXT NOT NULL DEFAULT 'open',       -- open | hit | miss
    quest      TEXT,               -- nur bei "hit": die verbrannte Quest
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS accusations_party ON accusations(party_id);
`);

const cache = new Map();
function stmt(sql) {
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}

module.exports = {
  get: (sql, ...args) => stmt(sql).get(...args),
  all: (sql, ...args) => stmt(sql).all(...args),
  run: (sql, ...args) => stmt(sql).run(...args),
  // Alles läuft synchron in einem Prozess, dadurch gibt es keine verschachtelten Transaktionen.
  tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },
  close: () => db.close(),
};
