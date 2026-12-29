// Läuft als eigener Prozess, weil das Dekodieren den Server sonst sekundenlang blockiert.
const fs = require('node:fs');
const convert = require('heic-convert');

const [input, output] = process.argv.slice(2);
convert({ buffer: fs.readFileSync(input), format: 'JPEG', quality: 0.92 })
  .then((jpeg) => fs.writeFileSync(output, Buffer.from(jpeg)))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
