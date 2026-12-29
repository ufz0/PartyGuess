'use strict';

const app = $('#app');
let poller = null;
let state = null;

const remembered = {
  get() { try { return localStorage.tvParty || null; } catch { return null; } },
  set(value) { try { if (value) localStorage.tvParty = value; else delete localStorage.tvParty; } catch { /* egal */ } },
};

async function connect(tvCode) {
  const { code } = await api('POST', '/api/tv', { code: tvCode });
  remembered.set(code);
  watch(code);
}

function watch(code) {
  keepAwake(true);
  poller = poll(() => api('GET', `/api/parties/${code}/tv-state`), {
    onData(data) {
      state = data;
      render();
    },
    onError(err) {
      remembered.set(null);
      toast(err.message);
      showEntry();
    },
  });
}

function showEntry() {
  if (poller) poller.stop();
  const input = h('input', { class: 'code-input', maxlength: 9, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', required: true });
  const button = h('button', { class: 'btn primary' }, 'Verbinden');
  delete app.dataset.key;
  app.replaceChildren(h('form', { class: 'card stack tv-entry', onsubmit: (event) => {
    event.preventDefault();
    busy(button, () => connect(input.value));
  } }, h('h1', {}, 'Big Screen'),
  h('p', {}, 'Den TV-Code findet der Host auf dem Handy unter „Party leiten“.'),
  h('label', {}, 'TV-Code', input), button));
  input.focus();
}

function render() {
  const { phase, round } = state;
  if (phase === 'lobby') return renderIfChanged(app, state, lobby);
  if (phase === 'finished') return renderIfChanged(app, state, finished);
  // Medium und Text getrennt, damit das Video beim Auflösen weiterläuft.
  renderIfChanged(app, ['round', round.id], () => {
    const el = proof(round);
    return h('div', { class: 'tv-round' }, h('div', { class: 'tv-media' }, el), h('div', { class: 'tv-text', id: 'text' }));
  });
  renderIfChanged($('#text'), round, () => roundText(round));
  $('#text').classList.toggle('answered', Boolean(round.answer));
  return undefined;
}

function lobby() {
  const n = state.players.length;
  return h('div', { class: 'tv-lobby' },
    h('div', { class: 'stack center' },
      h('img', { class: 'qr', src: `/api/parties/${state.code}/qr.svg`, alt: 'QR-Code zum Beitreten' }),
      h('p', { class: 'big-code' }, state.code),
      h('p', { class: 'hint' }, state.joinUrl.replace(/^https?:\/\//, ''))),
    h('div', { class: 'stack-lg' },
      h('h1', {}, `Party von ${state.hostName}`),
      h('p', { class: 'lead' }, 'Scanne den Code und hol dir deine geheime Quest.'),
      h('ul', { class: 'chips' }, state.players.map((name) => h('li', {}, name))),
      h('p', { class: 'lead' }, `${state.proofs} von ${plural(n, 'Beweis', 'Beweisen')} da`)));
}

function proof(round) {
  if (round.media.kind === 'image') return h('img', { src: round.media.url, alt: `Beweis von ${round.owner}` });
  const video = h('video', { src: round.media.url, playsinline: '', loop: true, preload: 'auto' });
  playWithSound(video);
  return video;
}

// Browser erlauben Ton erst nach einem Klick auf der Seite, etwa nach einem Neuladen.
async function playWithSound(video) {
  try {
    await video.play();
    $('#sound').hidden = true;
  } catch (err) {
    if (err.name !== 'NotAllowedError') return;
    video.muted = true;
    $('#sound').hidden = false;
    video.play().catch(() => {});
  }
}

function roundText(round) {
  const { answer } = round;
  const head = h('p', { class: 'hint' }, `Beweis ${round.no} von ${round.total}`);
  if (!answer) {
    return [head, h('h1', {}, `Welche Quest hatte ${round.owner}?`),
      h('p', { class: 'lead' }, 'Tippt auf euren Handys!'),
      h('p', { class: 'count' }, `${round.guessed} von ${round.guessers} haben getippt`)];
  }
  return [head,
    h('div', { class: 'secret open' }, h('p', {}, `Die Quest von ${round.owner}:`), h('p', { class: 'quest' }, answer.quest)),
    answer.right.length
      ? [h('p', { class: 'lead' }, 'Richtig geraten:'), h('ul', { class: 'chips' }, answer.right.map((name) => h('li', {}, name)))]
      : h('p', { class: 'lead' }, 'Niemand hat es erraten!'),
    h('p', { class: 'count' }, answer.done
      ? `${plural(answer.ownerPoints, 'Punkt', 'Punkte')} für ${round.owner}` : 'Nicht geschafft: 0 Punkte für die Quest')];
}

function finished() {
  const { leaderboard, gallery, caught } = state.results;
  const winners = leaderboard.filter((p) => p.rank === 1).map((p) => p.name);
  return h('div', { class: 'tv-end stack-lg' },
    h('h1', {}, `${names(winners)} ${winners.length > 1 ? 'gewinnen' : 'gewinnt'}!`),
    leaderboardView(leaderboard),
    gallery.length > 0 && [h('h2', {}, 'Alle Beweise'), galleryView(gallery)],
    caught.length > 0 && [h('h2', {}, 'Erwischt!'), caughtView(caught)]);
}

$('#sound').addEventListener('click', () => {
  $('#sound').hidden = true;
  const video = $('.tv-media video');
  if (video) video.muted = false;
});
$('#full').hidden = !document.documentElement.requestFullscreen;
$('#full').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
});
document.addEventListener('fullscreenchange', () => {
  $('#full').textContent = document.fullscreenElement ? 'Vollbild beenden' : 'Vollbild';
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) keepAwake(true); });

(async () => {
  const fromLink = location.hash.slice(1);
  if (fromLink) {
    history.replaceState(null, '', location.pathname);
    try {
      await connect(fromLink);
      return;
    } catch (err) {
      toast(err.message);
    }
  } else if (remembered.get()) {
    watch(remembered.get());
    return;
  }
  showEntry();
})();
