/* Full Page Shot - popup */

const $ = (id) => document.getElementById(id);

const FIELDS = {
  format: 'value',
  quality: 'value',
  scaleMode: 'value',
  bigMode: 'value',
  settle: 'value',
  hideFixed: 'checked',
  preload: 'checked',
  freezeAnim: 'checked',
  waitImages: 'checked',
  saveAs: 'checked',
};

let tabId = null;

/* ---------------- options persistees ---------------- */

async function loadOpts() {
  const { opts } = await chrome.storage.local.get('opts');
  if (!opts) return;
  for (const key of Object.keys(FIELDS)) {
    if (opts[key] === undefined) continue;
    $(key)[FIELDS[key]] = opts[key];
  }
}

function readOpts() {
  const opts = {};
  for (const key of Object.keys(FIELDS)) {
    const prop = FIELDS[key];
    let v = $(key)[prop];
    if (key === 'quality' || key === 'settle') v = Number(v);
    opts[key] = v;
  }
  return opts;
}

function saveOpts() {
  chrome.storage.local.set({ opts: readOpts() });
}

function syncUI() {
  const f = $('format').value;
  $('qualityField').hidden = f === 'png';
  $('qualityOut').textContent = Math.round($('quality').value * 100) + ' %';
}

/* ---------------- zone detectee ---------------- */

async function probe() {
  $('detected').textContent = 'Analyse…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'PROBE_REQ', tabId });
    if (!r || !r.ok) throw new Error((r && r.error) || 'analyse impossible');

    if (r.forced) {
      $('detected').innerHTML =
        '<b>' + esc(r.forced) + '</b><span class="hint"> — choisie manuellement</span>';
      $('clear').hidden = false;
      return;
    }
    $('clear').hidden = true;

    if (!r.list.length) {
      $('detected').innerHTML =
        '<span class="hint">Aucun conteneur défilant trouvé — la page tient sûrement dans l\'écran.</span>';
      return;
    }
    const best = r.list[0];
    const others = r.list.length - 1;
    $('detected').innerHTML =
      '<b>' + esc(best.label) + '</b>' +
      '<span class="hint"> — ' + Math.round(best.overY) + ' px à faire défiler' +
      (others > 0 ? ' · ' + others + ' autre(s) candidat(s)' : '') +
      '</span>';
  } catch (e) {
    $('detected').innerHTML = '<span class="hint">' + esc(String(e.message || e)) + '</span>';
  }
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])
  );
}

/* ---------------- statut ---------------- */

function status(text, cls, pct) {
  $('status').hidden = false;
  const msg = $('msg');
  msg.textContent = text;
  msg.className = cls || '';
  if (pct != null) $('bar').style.width = Math.max(0, Math.min(100, pct)) + '%';
}

/* ---------------- actions ---------------- */

async function start() {
  $('go').disabled = true;
  saveOpts();
  status('Préparation…', '', 2);
  try {
    const r = await chrome.runtime.sendMessage({
      type: 'START',
      tabId,
      opts: readOpts(),
    });
    if (!r) {
      // le popup a perdu la reponse : la capture continue en arriere-plan
      status('Capture lancée — voir le badge de l\'extension.', '', 100);
      return;
    }
    if (!r.ok) throw new Error(r.error);

    const lines = [
      'Terminé : ' + r.files.length + ' fichier(s) dans Téléchargements/full-page-shot',
      r.width + ' × ' + r.height + ' px · ' + r.shots + ' captures · ' + r.label,
    ];
    if (r.clipped > 1) {
      lines.push(
        'Note : ' + r.clipped + ' px du conteneur restaient hors écran — ' +
          'agrandissez la fenêtre ou passez en plein écran pour tout capturer.'
      );
    }
    if (r.notes && r.notes.length) lines.push(r.notes.join(' · '));
    status(lines.join('\n'), 'ok', 100);
  } catch (e) {
    status('Échec : ' + (e.message || e), 'err', 100);
  } finally {
    $('go').disabled = false;
  }
}

/* ---------------- init ---------------- */

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'PROGRESS') {
    const pct = msg.total ? (msg.step / msg.total) * 100 : 4;
    status(
      msg.total
        ? 'Capture ' + msg.step + '/' + msg.total + (msg.label ? ' — ' + msg.label : '')
        : msg.label || 'Préparation…',
      '',
      pct
    );
  }
  if (msg.type === 'PICKED_UI') {
    if (msg.ok) probe();
  }
});

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab && tab.id;

  await loadOpts();
  syncUI();
  probe();

  for (const key of Object.keys(FIELDS)) {
    $(key).addEventListener('change', () => {
      syncUI();
      saveOpts();
    });
  }
  $('quality').addEventListener('input', syncUI);

  $('go').addEventListener('click', start);
  $('probe').addEventListener('click', probe);

  $('pick').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'PICK_START', tabId });
    window.close(); // laisser l'utilisateur cliquer dans la page
  });

  $('clear').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_FORCED_REQ', tabId });
    probe();
  });
})();
