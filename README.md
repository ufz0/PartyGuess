# Geheime Quests

Partyspiel: Jeder bekommt eine geheime Quest, lädt einen Foto- oder Videobeweis hoch, und am Ende raten alle auf dem Handy, wer was tun musste.

## Starten auf dem Homelab

1. Ordner auf den Server kopieren und die Einstellungen anlegen:

   ```bash
   cp .env.example .env
   ```

2. In `.env` die öffentliche Adresse als `BASE_URL` eintragen. Sie landet im QR-Code.
3. Bauen und starten:

   ```bash
   docker compose up -d --build
   ```

4. Caddy davorhängen. TLS macht Cloudflare, der Tunnel zeigt auf Caddy (Port 80):

   ```
   http://party.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

   Läuft Caddy selbst in Docker, erreicht es `127.0.0.1` des Rechners nicht. Hänge dann beide Container in
   dasselbe Docker-Netz und nimm `reverse_proxy geheime-quests:3000`.

Für die Adresse bei Cloudflare keine Regel "Cache Everything" und kein Cloudflare Access anlegen. Die Grenze von
90 MB passt zum Limit von 100 MB pro Anfrage in den Tarifen Free und Pro.

## Am Abend

- Der Host erstellt die Party **auf dem eigenen Handy**, denn dort liegt auch seine geheime Quest.
- Am Laptop oder Fernseher `<Adresse>/tv` öffnen und den TV-Code vom Handy des Hosts eingeben.
- Handy leer oder Browser gewechselt? Unter "Meine Quest" > "Handy wechseln" gibt es einen persönlichen Link.
  Der Host sollte seinen vorher sichern: Ohne ihn lässt sich die Party nicht mehr steuern.
- Seite nicht im privaten Modus öffnen, sonst ist der Platz nach dem Schließen weg.

## Erwischt!

Wer glaubt, dass eine Bitte gerade eben eine Quest ist, tippt auf "Erwischt!" und wählt die Person. Sie antwortet
ehrlich auf dem eigenen Handy.

- Es war die Quest: 1 Punkt für den, der sie erwischt hat. Die Quest zählt nicht mehr, ein schon hochgeladener Beweis
  wird gelöscht, und sie kommt beim Raten nicht vor. Am Ende steht sie als "erwischt" in der Übersicht.
- "Keine davon": 1 Punkt Abzug für den, der falsch lag, und 1 Punkt für die beschuldigte Person.

Vor dem Ende erfährt niemand sonst davon, auch der Host nicht. Bei ihm steht die Person weiter als "noch offen".

## Quests ändern

`quests/quests.json` ist eine einfache Liste von Texten. Änderungen gelten sofort für neu vergebene Quests, ohne
Neustart. Schreib sie möglichst ohne "Foto" oder "Video", sonst verrät die Art des Beweises beim Raten zu viel.

## Daten

Datenbank und Beweise liegen im Docker-Volume `quests-data` (im Container `/data`). "Party löschen" entfernt alles
zu einer Party. Automatisch gelöscht wird nichts. Ist weniger als etwa 1 GB frei, nimmt die App keine Uploads mehr an.

## Testen

Spielt eine komplette Runde mit 6 Leuten samt Absturz und Neustart. Braucht Node ab Version 24, ffmpeg und unzip:

```bash
npm install
npm test
```

Gegen den laufenden Container (startet ihn zwischendurch neu, also nicht während einer Party):

```bash
TARGET_URL=http://127.0.0.1:3000 RESTART_CMD="docker restart geheime-quests" npm test
```
