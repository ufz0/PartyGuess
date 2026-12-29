'use strict';

const code = decodeURIComponent(location.pathname.split('/')[2] || '').toUpperCase();
const base = `/api/parties/${encodeURIComponent(code)}`;
const app = $('#app');

let state = null;
let poller = null;
let questOpen = false;
let tab = null; // nur beim Host: 'host' oder 'quest'
let pendingChoice = null; // { round, choice }, bis der Server geantwortet hat
let accuseOpen = false; // Namensliste zum Beschuldigen
let answerOpen = false; // Antwort auf eine Beschuldigung aufgedeckt
let upload = null; // { file, pct, error, xhr }

/* ---------- Gerüst ---------- */

const parts = {
  top: h('header', { class: 'top' }),
  main: h('div', { class: 'stack-lg' }),
  bar: h('div', { class: 'hostbar', hidden: true }),
};

function showOnly(...nodes) {
  app.replaceChildren(...nodes);
}

async function start() {
  const key = new URLSearchParams(location.hash.slice(1)).get('key');
  if (key) {
    history.replaceState(null, '', location.pathname);
    try {
      await api('POST', `${base}/restore`, { token: key });
    } catch (err) {
      toast(err.message);
    }
  }
  poller = poll(() => api('GET', `${base}/state`), {
    onData(data) {
      state = data;
      render();
    },
    onError(err) {
      parts.bar.hidden = true;
      showOnly(h('div', { class: 'card stack' }, h('h2', {}, 'Party nicht gefunden'), h('p', {}, err.message),
        h('a', { class: 'btn', href: '/' }, 'Zur Startseite')));
    },
  });
}

function render() {
  if (!state.member) return renderJoin();
  if (!parts.top.isConnected) showOnly(parts.top, parts.main, parts.bar);
  renderIfChanged(parts.top, [state.hostName, state.me.name], () => [
    h('strong', {}, `Party von ${state.hostName}`), h('span', {}, state.me.name)]);
  const view = { lobby: renderLobby, reveal: renderRound, finished: renderResults }[state.phase];
  view();
  renderHostBar();
}

// Wechselt der Abschnitt, werden die Bereiche neu angelegt. Danach aktualisiert sich jeder für sich.
let sections = {};
let layout = '';
function useSections(name, ids) {
  if (layout !== name) {
    layout = name;
    sections = Object.fromEntries(ids.map((id) => [id, h('section', { class: `s-${id}` })]));
    parts.main.replaceChildren(...ids.map((id) => sections[id]));
    window.scrollTo(0, 0);
  }
  return sections;
}

/* ---------- Beitreten ---------- */

function joinNonce() {
  const key = `nonce_${code}`;
  try {
    if (!sessionStorage[key]) {
      sessionStorage[key] = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return sessionStorage[key];
  } catch {
    return null;
  }
}

function renderJoin() {
  renderIfChanged(app, ['join', state.phase], () => {
    if (state.phase === 'finished') {
      return h('div', { class: 'card stack' }, h('h2', {}, 'Diese Party ist schon vorbei'),
        h('p', {}, 'Wenn du mitgespielt hast, öffne sie auf dem Handy, mit dem du dabei warst.'),
        h('a', { class: 'btn', href: '/' }, 'Zur Startseite'));
    }
    const input = h('input', { name: 'name', maxlength: 20, autocomplete: 'given-name', required: true });
    const button = h('button', { class: 'btn primary' }, 'Mitspielen');
    const submit = (event) => {
      event.preventDefault();
      busy(button, async () => {
        await api('POST', `${base}/join`, { name: input.value, nonce: joinNonce() });
        delete app.dataset.key;
        await poller.refresh();
      });
    };
    return [
      h('header', { class: 'hero' }, h('h1', {}, `Party von ${state.hostName}`),
        h('p', {}, state.phase === 'lobby'
          ? 'Du bekommst gleich eine geheime Quest. Verrate sie niemandem!'
          : 'Die Auflösung läuft schon. Eine Quest bekommst du nicht mehr, aber du kannst noch mitraten.')),
      h('form', { class: 'card stack', onsubmit: submit }, h('label', {}, 'Dein Name', input), button),
    ];
  });
}

/* ---------- Lobby ---------- */

function renderLobby() {
  const { me } = state;
  if (me.isHost && !tab) tab = 'host';
  const s = useSections('lobby', ['tabs', 'alert', 'quest', 'accuse', 'proof', 'info', 'invite', 'players', 'tv', 'danger']);
  const hostTab = me.isHost && tab === 'host';
  sections.tabs.hidden = !me.isHost;
  for (const id of ['quest', 'proof', 'accuse', 'info']) s[id].hidden = hostTab;
  for (const id of ['invite', 'players', 'tv', 'danger']) s[id].hidden = !hostTab;

  if (me.isHost) {
    renderIfChanged(s.tabs, tab, () => h('div', { class: 'tabs' },
      [['host', 'Party leiten'], ['quest', 'Meine Quest']].map(([id, label]) =>
        h('button', { type: 'button', 'aria-pressed': String(tab === id), onclick: () => { tab = id; questOpen = false; render(); } }, label))));
    renderHostLobby(s);
  }
  if (me.burned && upload) {
    const { xhr } = upload;
    upload = null;
    xhr?.abort();
    keepAwake(false);
  }
  renderIncoming(s.alert);
  renderQuest(s.quest);
  s.proof.hidden = s.proof.hidden || me.burned;
  renderProof(s.proof);
  renderAccuse(s.accuse);
  renderIfChanged(s.info, state.players, () => h('div', { class: 'card stack' },
    h('h2', {}, plural(state.players.length, 'Person dabei', 'Leute dabei')),
    h('p', {}, state.players.map((p) => p.name).join(', ')),
    h('p', { class: 'hint' }, 'Punkte: 2 für deine geschaffte Quest, 2 extra, wenn sie niemand errät, und 1 für jede Quest, die du errätst. „Erwischt!“ bringt dir 1 Punkt, wenn du richtigliegst. Sonst verlierst du 1 Punkt und die andere Person bekommt ihn.'),
    personalLink()));
}

function renderQuest(el) {
  const { me } = state;
  renderIfChanged(el, [questOpen, me.quest, me.swapped, me.burned, me.proof], () => {
    const toggle = () => { questOpen = !questOpen; render(); };
    if (!questOpen) {
      return h('button', { type: 'button', class: 'secret closed', onclick: toggle },
        h('span', { class: 'secret-title' }, 'Deine geheime Quest'),
        h('span', {}, me.burned ? 'Erwischt! Sie zählt nicht mehr.' : 'Antippen, wenn niemand zuschaut'));
    }
    return h('div', { class: 'secret open' },
      me.burned && h('p', {}, h('span', { class: 'stamp' }, 'erwischt')),
      h('p', { class: 'quest' }, me.quest),
      me.burned && h('p', {}, 'Diese Quest zählt nicht mehr. Du kannst weiter andere erwischen und am Ende mitraten.'),
      me.proof && h('div', { class: 'preview' }, me.proof.kind === 'video'
        ? h('video', { src: `${me.proof.url}#t=0.1`, controls: true, playsinline: '', preload: 'metadata' })
        : h('img', { src: me.proof.url, alt: 'Dein Beweis' })),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn dark', onclick: toggle }, 'Verdecken'),
        !me.swapped && !me.burned && h('button', { type: 'button', class: 'btn ghost', onclick: swap }, 'Quest tauschen (1×)')));
  });
}

function swap(event) {
  const hasProof = state.me.proof || state.me.processing || state.me.failed;
  const question = `Quest wirklich tauschen? Das geht nur einmal.${hasProof ? ' Dein hochgeladener Beweis wird dabei gelöscht.' : ''}`;
  if (!confirm(question)) return;
  busy(event.currentTarget, async () => {
    await api('POST', `${base}/swap`);
    await poller.refresh();
  });
}

/* ---------- Erwischt! ---------- */

// Wer beschuldigt, steht meist direkt daneben. Deshalb bleibt die Quest auch hier erst verdeckt.
function renderIncoming(el) {
  const { incoming } = state.accusations;
  if (!incoming) answerOpen = false;
  el.hidden = !incoming;
  renderIfChanged(el, [incoming, answerOpen], () => {
    if (!incoming) return null;
    const answer = (quest, question) => (event) => {
      if (!confirm(question)) return;
      busy(event.currentTarget, async () => {
        try {
          await api('POST', `${base}/accusations/${incoming.id}/answer`, { quest });
        } finally {
          await poller.refresh();
        }
      });
    };
    if (!answerOpen) {
      return h('div', { class: 'card alert stack' },
        h('h2', {}, `${incoming.from} ruft „Erwischt!“`),
        h('p', {}, `${incoming.from} glaubt, dass deine Bitte gerade eben eine Quest war. Halte dein Handy so, dass niemand mitliest.`),
        h('button', { type: 'button', class: 'btn dark', onclick: () => { answerOpen = true; render(); } }, 'Verdeckt antworten'));
    }
    return h('div', { class: 'card alert stack' },
      h('h2', {}, 'Was war es? Antworte ehrlich.'),
      incoming.quests.map((q) => h('button', {
        type: 'button', class: 'option', onclick: answer(q, 'Ja, erwischt? Deine Quest zählt dann nicht mehr und ein Beweis dafür wird gelöscht.'),
      }, q)),
      h('button', {
        type: 'button', class: 'option', onclick: answer(null, `Wirklich keine Quest? ${incoming.from} verliert 1 Punkt, du bekommst 1.`),
      }, 'Keine davon'));
  });
}

function renderAccuse(el) {
  const { outgoing, log } = state.accusations;
  if (outgoing) accuseOpen = false;
  renderIfChanged(el, [outgoing, log, accuseOpen, accuseOpen && state.players], () => h('div', { class: 'card stack' },
    h('h2', {}, 'Jemanden erwischt?'),
    outgoing ? waitingView(outgoing) : accuseForm(),
    log.length > 0 && h('ul', { class: 'log' }, log.map((a) => h('li', {}, logText(a))))));
}

function accuseForm() {
  const toggle = () => { accuseOpen = !accuseOpen; render(); };
  if (!accuseOpen) {
    return [h('p', {}, 'Bittet dich jemand gerade um etwas Merkwürdiges? Vielleicht ist das eine Quest.'),
      h('button', { type: 'button', class: 'btn primary', onclick: toggle }, 'Erwischt!')];
  }
  const others = state.players.filter((p) => p.id !== state.me.id);
  return [
    h('p', {}, others.length ? 'Wer hat dich gerade um etwas gebeten?' : 'Außer dir ist noch niemand dabei.'),
    h('div', { class: 'row' }, others.map((p) => h('button', { type: 'button', class: 'btn', onclick: (event) => {
      if (!confirm(`${p.name} erwischt? Richtig: 1 Punkt für dich. Falsch: Du verlierst 1 Punkt und ${p.name} bekommt 1.`)) return;
      busy(event.currentTarget, async () => {
        try {
          await api('POST', `${base}/accusations`, { player: p.id });
          accuseOpen = false;
        } finally {
          await poller.refresh();
        }
      });
    } }, p.name))),
    h('button', { type: 'button', class: 'btn', onclick: toggle }, 'Abbrechen')];
}

function waitingView(outgoing) {
  return [
    h('p', { class: 'note' }, `Warte auf die Antwort von ${outgoing.to} …`),
    h('button', { type: 'button', class: 'btn', onclick: (event) => busy(event.currentTarget, async () => {
      await api('DELETE', `${base}/accusations/${outgoing.id}`);
      await poller.refresh();
    }) }, 'Zurückziehen')];
}

function logText(a) {
  if (a.byMe) {
    return a.hit ? [h('strong', { class: 'yes' }, `${a.other} erwischt, +1 Punkt. `), `Die Quest war: ${a.quest}`]
      : h('strong', { class: 'bad' }, `Bei ${a.other} lagst du falsch, −1 Punkt.`);
  }
  return a.hit ? h('strong', { class: 'bad' }, `${a.other} hat dich erwischt.`)
    : h('strong', { class: 'yes' }, `${a.other} lag bei dir falsch, +1 Punkt für dich.`);
}

/* ---------- Beweis ---------- */

function renderProof(el) {
  const { me } = state;
  const status = upload ? { up: true, error: upload.error, name: upload.file.name } : null;
  renderIfChanged(el, [status, Boolean(me.proof), me.proof?.kind, me.processing, me.failed], () => h('div', { class: 'card stack' },
    h('h2', {}, 'Dein Beweis'),
    upload ? uploadView() : [proofStatus(), pickers()]));
  if (upload && !upload.error) showProgress();
}

function proofStatus() {
  const { me } = state;
  const what = me.proof?.kind === 'video' ? 'Video' : 'Foto';
  if (me.processing) return h('p', { class: 'note' }, 'Hochgeladen! Dein Beweis wird noch umgewandelt. Du kannst die Seite schließen.');
  if (me.failed) {
    return h('p', { class: 'note bad' }, 'Diese Datei konnte nicht umgewandelt werden. Bitte nimm eine andere.',
      me.proof ? ` Dein voriges ${what} gilt weiter.` : '');
  }
  if (me.proof) return h('p', { class: 'note good' }, `${what} gespeichert. Du kannst es ersetzen, bis die Auflösung startet.`);
  return h('p', {}, 'Halte deine Quest in einem Foto oder kurzen Video fest und lade es hier hoch. Höchstens 90 MB.');
}

// Drei Eingaben, weil Android bei "Foto oder Video" in einem Feld oft keine Kamera anbietet.
function pickers() {
  const picker = (label, accept, capture, cls) => h('label', { class: `btn ${cls || ''}` }, label,
    h('input', { type: 'file', accept, capture, class: 'visually-hidden', onchange: (e) => pickFile(e.target) }));
  return h('div', { class: 'pickers' },
    picker('Foto aufnehmen', 'image/*', 'environment', 'primary'),
    picker('Video aufnehmen', 'video/*', 'environment', 'primary'),
    picker('Aus der Galerie wählen', 'image/*,video/*', null, 'wide'));
}

function pickFile(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (file.size > state.maxUploadBytes) {
    const mb = (n) => Math.ceil(n / 1048576);
    upload = {
      file, final: true,
      error: `Die Datei ist ${mb(file.size)} MB groß. Erlaubt sind höchstens ${mb(state.maxUploadBytes)} MB. Tipp: Kürze das Video oder nimm ein Foto.`,
    };
    render();
    return;
  }
  sendFile(file);
}

function sendFile(file) {
  const xhr = new XMLHttpRequest();
  const mine = { file, pct: 0, error: null, xhr };
  upload = mine;
  keepAwake(true);
  const fail = (message, final) => {
    if (upload !== mine) return;
    mine.error = message;
    mine.final = final;
    keepAwake(false);
    render();
  };
  xhr.upload.onprogress = (event) => {
    if (event.lengthComputable) mine.pct = Math.floor((event.loaded / event.total) * 100);
    if (upload === mine) showProgress();
  };
  xhr.onload = async () => {
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch { /* Fehlerseite von Caddy oder Cloudflare */ }
    if (xhr.status === 200 && data) {
      await poller.refresh();
      if (upload === mine) upload = null;
      keepAwake(false);
      render();
    } else if (xhr.status === 413) {
      fail(data?.error || 'Die Datei ist zu groß. Erlaubt sind höchstens 90 MB.', true);
    } else {
      fail(data?.error || 'Der Server hat den Upload nicht angenommen.', [409, 415].includes(xhr.status));
    }
  };
  xhr.onerror = () => fail('Die Verbindung ist abgebrochen. Lass die Seite beim Hochladen geöffnet.');
  xhr.open('PUT', `${base}/proof`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.send(file);
  render();
}

function uploadView() {
  const close = () => {
    const { xhr } = upload;
    upload = null;
    if (xhr) xhr.abort();
    keepAwake(false);
    render();
  };
  if (upload.error) {
    return [h('p', { class: 'note bad' }, upload.error),
      h('div', { class: 'row' },
        !upload.final && h('button', { type: 'button', class: 'btn primary', onclick: () => sendFile(upload.file) }, 'Nochmal versuchen'),
        h('button', { type: 'button', class: 'btn', onclick: close }, 'Andere Datei wählen'))];
  }
  return [
    h('p', { class: 'progress-text' }),
    h('progress', { max: 100, value: 0, 'aria-label': 'Upload' }),
    h('p', { class: 'hint' }, 'Lass die Seite so lange geöffnet.'),
    h('button', { type: 'button', class: 'btn', onclick: close }, 'Abbrechen')];
}

function showProgress() {
  const text = $('.progress-text');
  const progress = $('progress');
  if (!text || !progress) return;
  progress.value = upload.pct;
  text.textContent = upload.pct < 100 ? `Wird hochgeladen: ${upload.pct} %` : 'Fast fertig, der Server speichert die Datei …';
}

function personalLink() {
  const box = h('div', { class: 'stack' }, h('p', { class: 'hint' },
    'Mit diesem Link kommst du auf einem anderen Handy oder Browser wieder in dein Spiel. Gib ihn niemandem, damit sieht man deine Quest.'));
  const button = h('button', { type: 'button', class: 'btn', onclick: () => busy(button, async () => {
    const { url } = await api('GET', `${base}/personal-link`);
    if (!box.querySelector('input')) box.append(linkField(url));
    copy(url);
  }) }, 'Persönlichen Link kopieren');
  box.append(button);
  return h('details', {}, h('summary', {}, 'Handy wechseln'), box);
}

const linkField = (url) => h('input', { readonly: '', value: url, 'aria-label': 'Link', onfocus: (e) => e.target.select() });

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Link kopiert.');
  } catch {
    toast('Kopieren geht hier nicht. Markiere den Link und kopiere ihn von Hand.');
  }
}

/* ---------- Host in der Lobby ---------- */

function renderHostLobby(s) {
  const { host } = state;
  renderIfChanged(s.invite, host.joinUrl, () => h('div', { class: 'card stack center' },
    h('h2', {}, 'Leute einladen'),
    h('img', { class: 'qr', src: `${base}/qr.svg`, alt: 'QR-Code zum Beitreten' }),
    h('p', { class: 'big-code' }, state.code),
    linkField(host.joinUrl),
    h('button', { type: 'button', class: 'btn primary', onclick: () => share(host.joinUrl) }, 'Link teilen')));

  renderIfChanged(s.players, [state.players, host.hasProof, host.pending, host.canStart], () => {
    const ready = host.hasProof.filter(Boolean).length;
    return h('div', { class: 'card stack' },
      h('h2', {}, `${ready} von ${plural(state.players.length, 'Beweis', 'Beweisen')} da`),
      h('ul', { class: 'people' }, state.players.map((p, i) => h('li', {},
        h('span', {}, p.name), h('span', { class: host.hasProof[i] ? 'yes' : 'no' }, host.hasProof[i] ? 'Beweis da' : 'noch offen')))),
      host.pending > 0 && h('p', { class: 'hint' }, `${plural(host.pending, 'Beweis wird', 'Beweise werden')} gerade verarbeitet.`),
      h('button', { type: 'button', class: 'btn primary', disabled: !host.canStart, onclick: startReveal }, 'Auflösung starten'),
      h('p', { class: 'hint' }, 'Danach kann niemand mehr etwas hochladen oder ersetzen.'));
  });

  renderIfChanged(s.tv, [host.tvUrl, host.tvCode], () => h('div', { class: 'card stack' },
    h('h2', {}, 'Big Screen verbinden'),
    h('p', {}, 'Öffne am Laptop oder Fernseher ', h('strong', {}, host.tvUrl.replace(/^https?:\/\//, '')), ' und gib diesen Code ein:'),
    h('p', { class: 'big-code' }, `${host.tvCode.slice(0, 4)}-${host.tvCode.slice(4)}`),
    h('a', { href: `/tv#${host.tvCode}`, target: '_blank' }, 'Oder hier in einem neuen Tab öffnen')));

  renderIfChanged(s.danger, 'x', dangerZone);
}

async function share(url) {
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Geheime Quests', text: 'Spiel mit bei unserer Party!', url });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  copy(url);
}

function startReveal(event) {
  const open = state.host.hasProof.filter((x) => !x).length;
  const question = open
    ? `${plural(open, 'Person hat', 'Leute haben')} noch keinen Beweis. Auflösung trotzdem starten? Das lässt sich nicht rückgängig machen.`
    : 'Auflösung jetzt starten? Das lässt sich nicht rückgängig machen.';
  if (!confirm(question)) return;
  busy(event.currentTarget, async () => {
    try {
      await api('POST', `${base}/host/start`, {});
    } catch (err) {
      if (!err.data.pending) throw err;
      if (!confirm(`${err.message} Trotzdem starten? Was noch nicht fertig ist, zählt dann nicht.`)) return;
      await api('POST', `${base}/host/start`, { force: true });
    }
    await poller.refresh();
  });
}

function dangerZone() {
  const button = h('button', { type: 'button', class: 'btn danger', onclick: () => {
    if (!confirm('Party mit allen Fotos und Videos endgültig löschen? Das gilt für alle und lässt sich nicht rückgängig machen.')) return;
    busy(button, async () => {
      await api('DELETE', base);
      location.href = '/';
    });
  } }, 'Party löschen');
  return h('details', { class: 'card' }, h('summary', {}, 'Party löschen'),
    h('div', { class: 'stack' }, h('p', {}, 'Löscht die Party samt aller Beweise vom Server.'), button));
}

/* ---------- Auflösung ---------- */

function renderRound() {
  const { round, me } = state;
  if (upload) {
    upload.xhr?.abort();
    upload = null;
    keepAwake(false);
    toast('Die Auflösung hat begonnen. Dein letzter Upload zählt leider nicht mehr.');
  }
  if (pendingChoice && pendingChoice.round !== round.id) pendingChoice = null;
  const choice = pendingChoice ? pendingChoice.choice : round.choice;
  const s = useSections(`round-${round.id}`, ['round']);
  renderIfChanged(s.round, [round.state, choice, round.answer, me.id], () => [
    h('p', { class: 'hint' }, `Beweis ${round.no} von ${round.total}`),
    round.answer ? answerView(round, choice) : guessView(round, choice)]);
}

function guessView(round, choice) {
  if (round.mine) {
    return h('div', { class: 'card stack' }, h('h1', {}, 'Das ist dein Beweis!'),
      h('p', {}, 'Lass dir nichts anmerken. Die anderen raten gerade.'));
  }
  return [
    h('h1', {}, `Welche Quest hatte ${round.owner}?`),
    h('div', { class: 'options' }, round.options.map((text, i) => h('button', {
      type: 'button', class: `option o${i}`, 'aria-pressed': String(choice === i), onclick: () => sendGuess(round.id, i),
    }, text))),
    h('p', { class: 'hint' }, choice === null ? 'Schau auf den großen Bildschirm und tippe eine Antwort an.'
      : 'Gespeichert. Du kannst dich noch umentscheiden, bis aufgelöst wird.')];
}

async function sendGuess(round, choice) {
  const mine = { round, choice };
  pendingChoice = mine;
  render();
  try {
    await api('POST', `${base}/guess`, { round, choice });
  } catch (err) {
    toast(err.message);
  }
  await poller.refresh();
  if (pendingChoice === mine) pendingChoice = null;
  render();
}

function answerView(round, choice) {
  const { answer } = round;
  const others = answer.right.length ? `Erraten von ${names(answer.right)}.` : 'Niemand hat es erraten.';
  let title;
  if (round.mine) title = `Du bekommst ${plural(answer.ownerPoints, 'Punkt', 'Punkte')}`;
  else if (choice === answer.correct) title = 'Richtig! 1 Punkt für dich';
  else title = choice === null ? 'Du hast nicht getippt' : 'Leider falsch';
  return [
    h('h1', {}, title),
    h('div', { class: 'secret open' }, h('p', {}, `Die Quest von ${round.owner}:`), h('p', { class: 'quest' }, answer.quest)),
    !round.mine && choice !== null && choice !== answer.correct && h('p', {}, `Dein Tipp: ${round.options[choice]}`),
    h('p', {}, others, answer.done ? '' : ' Die Quest gilt als nicht geschafft.')];
}

/* ---------- Leiste des Hosts während der Auflösung ---------- */

function renderHostBar() {
  const show = state.me.isHost && state.phase === 'reveal';
  parts.bar.hidden = !show;
  document.body.classList.toggle('with-bar', Boolean(show));
  if (!show) return;
  const { round } = state;
  renderIfChanged(parts.bar, [round.id, round.state, round.guessed, round.missing, round.answer], () => {
    const act = (path, body) => (event) => busy(event.currentTarget, async () => {
      await api('POST', `${base}/host/${path}`, { round: round.id, ...body });
      await poller.refresh();
    });
    if (!round.answer) {
      const reveal = act('answer');
      const open = round.missing;
      const missing = open.length > 4 ? `${open.slice(0, 3).join(', ')} und ${open.length - 3} weitere` : names(open);
      return [
        h('p', {}, open.length ? `${round.guessed} von ${round.guessers} haben getippt. ${open.length > 1 ? 'Es fehlen' : 'Es fehlt'} ${missing}.` : 'Alle haben getippt.'),
        h('button', { type: 'button', class: 'btn primary', onclick: (event) => {
          if (!open.length || confirm(`Noch nicht getippt: ${names(open)}. Trotzdem auflösen?`)) reveal(event);
        } }, 'Auflösen')];
    }
    return [
      h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: !round.answer.done, onchange: (event) => {
          event.target.checked = !round.answer.done; // der Server entscheidet, das Häkchen folgt
          act('done', { done: !round.answer.done })(event);
        } }),
        'Quest nicht geschafft'),
      h('button', { type: 'button', class: 'btn primary', onclick: act('next') },
        round.no < round.total ? 'Nächster Beweis' : 'Zur Rangliste')];
  });
}

/* ---------- Ende ---------- */

function renderResults() {
  const { results, me } = state;
  const s = useSections('results', ['board', 'gallery', 'caught', 'host', 'danger']);
  renderIfChanged(s.board, results.leaderboard, () => {
    const winners = results.leaderboard.filter((p) => p.rank === 1).map((p) => p.name);
    return h('div', { class: 'stack' }, h('h1', {}, `${names(winners)} ${winners.length > 1 ? 'gewinnen' : 'gewinnt'}!`),
      h('div', { class: 'card' }, leaderboardView(results.leaderboard, me.id)));
  });
  renderIfChanged(s.gallery, results.gallery, () => h('div', { class: 'stack' }, h('h2', {}, 'Alle Beweise'),
    galleryView(results.gallery, me.isHost && ((item) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: !item.done, onchange: (event) => {
        event.target.checked = !item.done;
        busy(event.target, async () => {
          await api('POST', `${base}/host/done`, { round: item.roundId, done: !item.done });
          await poller.refresh();
        });
      } }), 'Nicht geschafft')))));
  s.gallery.hidden = !results.gallery.length;
  s.caught.hidden = !results.caught.length;
  renderIfChanged(s.caught, results.caught, () => h('div', { class: 'stack' }, h('h2', {}, 'Erwischt!'), caughtView(results.caught)));
  s.host.hidden = !me.isHost;
  s.danger.hidden = !me.isHost;
  if (me.isHost) {
    renderIfChanged(s.host, 'x', () => h('div', { class: 'card stack' }, h('h2', {}, 'Alles sichern'),
      h('a', { class: 'btn primary', href: `${base}/download.zip`, download: '' }, 'Alles herunterladen (ZIP)')));
    renderIfChanged(s.danger, 'x', dangerZone);
  }
}

// Beim Weglegen des Handys wird die Quest wieder verdeckt.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (questOpen || answerOpen)) {
    questOpen = false;
    answerOpen = false;
    render();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (upload && !upload.error) event.preventDefault();
});

start();
