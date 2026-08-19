/* Full Page Shot - service worker
 * Orchestre : injection du content script, boucle scroll -> capture,
 * assemblage dans un document offscreen, telechargement.
 */

const DEFAULTS = {
  format: 'png',       // png | jpeg | webp
  quality: 0.92,
  scaleMode: 'device', // device (net, x devicePixelRatio) | css (1x) | half
  bigMode: 'downscale',// downscale | split
  hideFixed: true,
  preload: true,
  freezeAnim: true,
  settle: 120,
  waitImages: true,
};

// Limites canvas de Chrome (marge de securite)
const MAX_DIM = 32000;
const MAX_AREA = 240e6;
const MAX_SEG_H = 16000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let running = false;

/* ------------------------------------------------------------------ */
/* Utilitaires                                                         */
/* ------------------------------------------------------------------ */

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text: text || '' });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function progress(step, total, label) {
  broadcast({ type: 'PROGRESS', step, total, label });
  setBadge(total ? String(step) + '/' + String(total) : '', '#2563eb');
}

async function send(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function ensureContentScript(tabId) {
  try {
    const r = await send(tabId, { type: 'PING' });
    if (r && r.ok) return true;
  } catch (e) {
    /* pas encore injecte */
  }
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['content.js'],
  });
  await sleep(60);
  const r = await send(tabId, { type: 'PING' });
  return !!(r && r.ok);
}

/* --- capture avec gestion du quota Chrome (2 appels/seconde) -------- */

let lastCapture = 0;
let minInterval = 260;

async function captureVisible(windowId, format, quality) {
  const opts = format === 'jpeg' ? { format: 'jpeg', quality: 92 } : { format: 'png' };
  for (let attempt = 0; attempt < 10; attempt++) {
    const wait = minInterval - (Date.now() - lastCapture);
    if (wait > 0) await sleep(wait);
    try {
      const url = await chrome.tabs.captureVisibleTab(windowId, opts);
      lastCapture = Date.now();
      if (!url) throw new Error('capture vide');
      return url;
    } catch (e) {
      const m = String((e && e.message) || e);
      lastCapture = Date.now();
      if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(m)) {
        minInterval = Math.min(1200, minInterval + 180);
        await sleep(minInterval);
        continue;
      }
      throw e;
    }
  }
  throw new Error('captureVisibleTab : quota depasse, reessayez.');
}

/* --- document offscreen (canvas + blob) ---------------------------- */

/* On passe par un port dedie : les captures pesent plusieurs Mo et
 * runtime.sendMessage les diffuserait a tous les contextes (popup inclus). */
let port = null;
let seq = 0;
const pending = new Map();

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument();
  if (!has) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Assembler les captures dans un canvas et generer le fichier image.',
    });
    port = null;
  }
  if (port) return;

  port = chrome.runtime.connect({ name: 'fps-offscreen' });
  port.onMessage.addListener((res) => {
    const p = pending.get(res.id);
    if (!p) return;
    pending.delete(res.id);
    if (res.ok) p.resolve(res);
    else p.reject(new Error(res.error || 'echec offscreen'));
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const p of pending.values()) p.reject(new Error('assemblage interrompu'));
    pending.clear();
  });
}

function toOffscreen(msg) {
  if (!port) return Promise.reject(new Error('document offscreen indisponible'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port.postMessage(Object.assign({ id }, msg));
  });
}

async function closeOffscreen() {
  try {
    if (port) port.disconnect();
  } catch (e) {
    /* ignore */
  }
  port = null;
  pending.clear();
  try {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  } catch (e) {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* Calcul de la geometrie de sortie                                    */
/* ------------------------------------------------------------------ */

function planOutput(plan, opts) {
  const dpr = plan.dpr || 1;
  let scale = 1;
  if (opts.scaleMode === 'css') scale = 1 / dpr;
  else if (opts.scaleMode === 'half') scale = 0.5;

  let W = Math.round(plan.canvasW * dpr * scale);
  let H = Math.round(plan.canvasH * dpr * scale);
  let notes = [];

  // largeur : on ne peut pas decouper horizontalement -> reduction forcee
  if (W > MAX_DIM) {
    const f = MAX_DIM / W;
    scale *= f;
    W = Math.round(plan.canvasW * dpr * scale);
    H = Math.round(plan.canvasH * dpr * scale);
    notes.push('largeur reduite pour tenir dans les limites du canvas');
  }

  if (opts.bigMode === 'downscale') {
    let guard = 0;
    let reduced = false;
    while ((H > MAX_DIM || W * H > MAX_AREA) && guard < 200) {
      guard++;
      reduced = true;
      scale *= 0.94;
      W = Math.round(plan.canvasW * dpr * scale);
      H = Math.round(plan.canvasH * dpr * scale);
    }
    if (reduced) notes.push('image reduite (page tres longue)');
    return { scale, W, H, segments: [{ y0: 0, h: H }], notes };
  }

  // mode "split" : plusieurs fichiers empiles verticalement
  const maxH = Math.max(1000, Math.min(MAX_SEG_H, Math.floor(MAX_AREA / Math.max(1, W))));
  const segments = [];
  for (let y = 0; y < H; y += maxH) {
    segments.push({ y0: y, h: Math.min(maxH, H - y) });
  }
  if (segments.length > 1) notes.push(segments.length + ' fichiers generes');
  return { scale, W, H, segments, notes };
}

/* ------------------------------------------------------------------ */
/* Boucle principale                                                   */
/* ------------------------------------------------------------------ */

async function runCapture(tabId, userOpts) {
  if (running) throw new Error('Une capture est deja en cours.');
  running = true;
  const opts = Object.assign({}, DEFAULTS, userOpts || {});
  let prepared = false;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!/^https?:|^file:/.test(tab.url || '')) {
      throw new Error("Page non capturable (pages chrome:// et Web Store interdites).");
    }

    progress(0, 0, 'Analyse de la page...');
    const ok = await ensureContentScript(tabId);
    if (!ok) throw new Error("Impossible d'injecter le script dans cette page.");

    const plan = await send(tabId, { type: 'PREPARE', opts });
    if (!plan || !plan.ok) throw new Error((plan && plan.error) || 'preparation impossible');
    prepared = true;

    const out = planOutput(plan, opts);
    const total = plan.positions.length;

    await ensureOffscreen();
    await toOffscreen({
      cmd: 'INIT',
      width: out.W,
      height: out.H,
      segments: out.segments,
      background: '#ffffff',
    });

    const dpr = plan.dpr || 1;
    const s = out.scale;

    for (let i = 0; i < total; i++) {
      const pos = plan.positions[i];
      progress(i + 1, total, plan.label);

      const st = await send(tabId, {
        type: 'STEP',
        x: pos.x,
        y: pos.y,
        first: i === 0,
        settle: opts.settle,
        waitImages: opts.waitImages,
      });
      if (!st || !st.ok) throw new Error((st && st.error) || 'echec du defilement');

      const active = await chrome.tabs.get(tabId);
      if (!active.active) {
        throw new Error("L'onglet doit rester au premier plan pendant la capture.");
      }

      const dataUrl = await captureVisible(tab.windowId, 'png');

      await toOffscreen({
        cmd: 'DRAW',
        dataUrl,
        sx: Math.round(plan.crop.x * dpr),
        sy: Math.round(plan.crop.y * dpr),
        sw: Math.round(plan.crop.w * dpr),
        sh: Math.round(plan.crop.h * dpr),
        dx: Math.round(st.scrollLeft * dpr * s),
        dy: Math.round(st.scrollTop * dpr * s),
        dw: Math.round(plan.crop.w * dpr * s),
        dh: Math.round(plan.crop.h * dpr * s),
      });
    }

    await send(tabId, { type: 'RESTORE' }).catch(() => {});
    prepared = false;

    progress(total, total, 'Assemblage...');
    const res = await toOffscreen({
      cmd: 'EXPORT',
      format: opts.format,
      quality: Number(opts.quality) || 0.92,
    });

    const base = fileBase(plan);
    const ext = opts.format === 'jpeg' ? 'jpg' : opts.format;
    const files = [];
    for (let i = 0; i < res.urls.length; i++) {
      const suffix = res.urls.length > 1 ? '_partie' + (i + 1) : '';
      const filename = 'full-page-shot/' + base + suffix + '.' + ext;
      const id = await chrome.downloads.download({
        url: res.urls[i],
        filename,
        saveAs: !!opts.saveAs,
      });
      files.push({ id, filename });
      await waitDownload(id);
    }

    await toOffscreen({ cmd: 'CLEANUP' });
    await closeOffscreen();

    setBadge('OK', '#16a34a');
    setTimeout(() => setBadge(''), 3000);

    return {
      ok: true,
      files,
      label: plan.label,
      width: out.W,
      height: out.H,
      shots: total,
      notes: out.notes,
      clipped: plan.clipped,
    };
  } catch (e) {
    if (prepared) await send(tabId, { type: 'RESTORE' }).catch(() => {});
    await closeOffscreen();
    setBadge('!', '#dc2626');
    setTimeout(() => setBadge(''), 4000);
    throw e;
  } finally {
    running = false;
  }
}

function fileBase(plan) {
  let host = 'page';
  try {
    host = new URL(plan.href).hostname.replace(/^www\./, '') || 'page';
  } catch (e) {
    /* file:// */
  }
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    '-' +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds());
  const title = (plan.title || '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return [host, title, stamp].filter(Boolean).join('_');
}

function waitDownload(id) {
  return new Promise((resolve) => {
    const done = (delta) => {
      if (delta.id !== id) return;
      if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        chrome.downloads.onChanged.removeListener(done);
        resolve();
      }
    };
    chrome.downloads.onChanged.addListener(done);
    setTimeout(() => {
      chrome.downloads.onChanged.removeListener(done);
      resolve();
    }, 20000);
  });
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'START') {
    (async () => {
      try {
        const tabId = msg.tabId || (await activeTabId());
        const r = await runCapture(tabId, msg.opts);
        sendResponse(r);
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'PICK_START') {
    (async () => {
      try {
        const tabId = msg.tabId || (await activeTabId());
        await ensureContentScript(tabId);
        await send(tabId, { type: 'PICK' });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'PROBE_REQ') {
    (async () => {
      try {
        const tabId = msg.tabId || (await activeTabId());
        await ensureContentScript(tabId);
        sendResponse(await send(tabId, { type: 'PROBE' }));
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'CLEAR_FORCED_REQ') {
    (async () => {
      try {
        const tabId = msg.tabId || (await activeTabId());
        sendResponse(await send(tabId, { type: 'CLEAR_FORCED' }));
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  // le content script signale qu'une zone vient d'etre choisie
  if (msg.type === 'PICKED') {
    broadcast({ type: 'PICKED_UI', ok: msg.ok, label: msg.label });
    return;
  }
});

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('Aucun onglet actif.');
  return tab.id;
}

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'capture-full-page') return;
  try {
    const tabId = await activeTabId();
    const stored = await chrome.storage.local.get('opts');
    await runCapture(tabId, stored.opts || {});
  } catch (e) {
    console.error('[Full Page Shot]', e);
  }
});
