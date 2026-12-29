/* Gemeinsame Helfer. Text landet immer über textContent im DOM, nie als HTML. */
'use strict';

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && typeof value === 'boolean') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const $ = (selector) => document.querySelector(selector);
const NO_NET = 'Keine Verbindung. Prüfe dein Netz und versuch es noch einmal.';

class RequestError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data || {};
  }
}

async function api(method, url, body) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    let res;
    try {
      res = await fetch(url, {
        method,
        signal: abort.signal,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new RequestError(NO_NET, 0);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      // Ohne JSON kam die Antwort von Caddy oder Cloudflare, die App selbst ist nicht erreichbar.
      throw new RequestError(data?.error || 'Der Server antwortet gerade nicht richtig. Versuch es gleich noch einmal.',
        data === null ? 0 : res.status, data);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 5000);
}

// Fragt alle 2 Sekunden nach. refresh() holt den Stand sofort, z. B. nach einem Tipp.
function poll(load, { onData, onError }) {
  let timer;
  let seq = 0;
  let stopped = false;
  let misses = 0;
  async function tick() {
    clearTimeout(timer);
    if (stopped) return;
    const mine = ++seq;
    try {
      const data = await load();
      if (mine !== seq || stopped) return; // ein neuerer Aufruf ist unterwegs
      misses = 0;
      $('#offline').hidden = true;
      onData(data);
    } catch (err) {
      if (mine !== seq || stopped) return;
      if (err instanceof RequestError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        stopped = true;
        onError(err);
        return;
      }
      if (!(err instanceof RequestError)) console.error(err);
      misses += 1;
      if (misses >= 2) $('#offline').hidden = false;
    }
    timer = setTimeout(tick, 2000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  tick();
  return { refresh: tick, stop() { stopped = true; clearTimeout(timer); } };
}

// Baut einen Bereich nur neu, wenn sich seine Daten geändert haben. Sonst würden Videos neu starten.
function renderIfChanged(el, data, build) {
  const key = JSON.stringify(data);
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.replaceChildren(...[build()].flat(3).filter(Boolean));
}

async function busy(button, fn) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await fn();
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
  }
}

const names = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} und ${list.at(-1)}`);
const plural = (n, one, many) => `${n < 0 ? `−${-n}` : n} ${Math.abs(n) === 1 ? one : many}`;

function leaderboardView(rows, myId) {
  return h('ol', { class: 'board' }, rows.map((p) => h('li', { class: p.id === myId ? 'me' : null },
    h('span', { class: 'rank' }, `${p.rank}.`), h('span', { class: 'name' }, p.name),
    h('strong', {}, plural(p.points, 'Punkt', 'Punkte')))));
}

function mediaView(item, thumb) {
  return item.kind === 'video'
    ? h('video', { src: `${item.url}#t=0.1`, controls: true, playsinline: '', preload: 'metadata' })
    : h('a', { href: item.url, target: '_blank' },
      h('img', { src: item.url, alt: `Beweis von ${item.owner}`, loading: thumb ? 'lazy' : null }));
}

function galleryView(gallery, extra) {
  return h('div', { class: 'gallery' }, gallery.map((item) => h('figure', {},
    mediaView(item, true),
    h('figcaption', {},
      h('strong', {}, item.owner),
      h('p', {}, item.quest),
      h('p', { class: 'hint' }, item.done ? '' : 'Nicht geschafft. ',
        item.right.length ? `Erraten von ${names(item.right)}` : 'Niemand hat es erraten'),
      extra && extra(item)))));
}

function caughtView(caught) {
  return h('ul', { class: 'caught' }, caught.map((c) => h('li', { class: 'card' },
    h('strong', {}, `${c.owner} `, h('span', { class: 'stamp' }, 'erwischt')),
    h('p', {}, c.quest),
    h('p', { class: 'hint' }, `Erwischt von ${c.by}`))));
}

// Hält den Bildschirm wach (Big Screen, laufender Upload). Nicht jeder Browser kann das.
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) await wakeLock.release();
  } catch { /* dann eben nicht */ }
}
