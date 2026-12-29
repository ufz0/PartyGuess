'use strict';

const PHASE = { lobby: 'läuft', reveal: 'Auflösung läuft', finished: 'beendet' };

$('#join').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = event.target.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  busy(event.submitter || $('#join button'), async () => {
    await api('GET', `/api/parties/${encodeURIComponent(code || '-')}/state`);
    location.href = `/p/${code}`;
  });
});

$('#create').addEventListener('submit', (event) => {
  event.preventDefault();
  busy(event.submitter || $('#create button'), async () => {
    const { code } = await api('POST', '/api/parties', { name: event.target.name.value });
    location.href = `/p/${code}`;
  });
});

async function loadMine() {
  const parties = await api('GET', '/api/my-parties');
  $('#mine').hidden = !parties.length;
  $('#mine-list').replaceChildren(...parties.map((p) => h('a', { class: 'btn', href: `/p/${p.code}` },
    `Party von ${p.hostName} (${PHASE[p.phase]})`)));
}
loadMine().catch(() => {});
window.addEventListener('pageshow', (event) => { if (event.persisted) loadMine().catch(() => {}); });
