const fs = require('node:fs');
const config = require('./config');

let quests = [];
let loadedMtime = 0;

function parse(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data) || data.some((q) => typeof q !== 'string')) {
    throw new Error('Die Datei muss eine Liste von Texten sein: ["Quest 1", "Quest 2", ...]');
  }
  const list = [...new Set(data.map((q) => q.trim()).filter(Boolean))];
  if (list.length < 8) throw new Error('Es müssen mindestens 8 verschiedene Quests drinstehen.');
  return list;
}

// Änderungen an der Datei gelten sofort. Ist sie gerade kaputt, bleibt die letzte gültige Liste aktiv.
function all() {
  try {
    const mtime = fs.statSync(config.questsFile).mtimeMs;
    if (mtime !== loadedMtime) {
      loadedMtime = mtime;
      quests = parse(fs.readFileSync(config.questsFile, 'utf8'));
      console.log(`${quests.length} Quests geladen.`);
    }
  } catch (err) {
    if (!quests.length) throw new Error(`Quest-Datei ${config.questsFile} ist nicht lesbar: ${err.message}`);
    console.error(`Quest-Datei ist fehlerhaft, die alte Liste bleibt aktiv: ${err.message}`);
  }
  return quests;
}

module.exports = { all };
