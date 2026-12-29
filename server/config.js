const path = require('node:path');

const root = path.join(__dirname, '..');
const MB = 1024 * 1024;

module.exports = {
  root,
  port: Number(process.env.PORT || 3000),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, 'data')),
  questsFile: path.resolve(process.env.QUESTS_FILE || path.join(root, 'quests', 'quests.json')),
  // Öffentliche Adresse, z. B. https://party.example.com. Steht im QR-Code.
  baseUrl: (process.env.BASE_URL || '').trim().replace(/\/+$/, ''),
  // Cloudflare (Free/Pro) lehnt Requests über 100 MB ab, deshalb nicht höher setzen.
  maxUploadBytes: 90 * MB,
  // Uploads werden abgelehnt, wenn weniger Platz frei wäre.
  minFreeBytes: Number(process.env.MIN_FREE_MB || 1024) * MB,
  maxPlayers: 50,
  convertTimeoutMs: 15 * 60 * 1000,
};
