/* Full Page Shot - content script
 * Role : trouver le VRAI conteneur qui scrolle (pas forcement window),
 * preparer la page, la scroller pas a pas, puis tout restaurer.
 */
(() => {
  if (window.__FULL_PAGE_SHOT__) return;
  window.__FULL_PAGE_SHOT__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf2 = () =>
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const state = {
    forced: null,   // element choisi manuellement via le selecteur
    target: null,   // element reellement scrolle pendant la capture
    styleEl: null,
    hiddenEls: [],
    saved: null,
    picker: null,
  };

  /* ------------------------------------------------------------------ */
  /* Detection des conteneurs scrollables                                */
  /* ------------------------------------------------------------------ */

  function* walk(root) {
    let list;
    try {
      list = root.querySelectorAll('*');
    } catch (e) {
      return;
    }
    for (const el of list) {
      yield el;
      if (el.shadowRoot) yield* walk(el.shadowRoot);
    }
  }

  function isDocScroller(el) {
    return (
      el === document.scrollingElement ||
      el === document.documentElement ||
      el === document.body
    );
  }

  function viewportSize() {
    return {
      vw: document.documentElement.clientWidth || window.innerWidth,
      vh: document.documentElement.clientHeight || window.innerHeight,
    };
  }

  function visibleRect(el) {
    const r = el.getBoundingClientRect();
    const { vw, vh } = viewportSize();
    const x = Math.max(0, r.left);
    const y = Math.max(0, r.top);
    const w = Math.min(vw, r.right) - x;
    const h = Math.min(vh, r.bottom) - y;
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  }

  // Boite "client" (interieur des bordures, hors scrollbar) intersectee au viewport
  function clientCropRect(el) {
    const { vw, vh } = viewportSize();
    if (isDocScroller(el)) {
      return { x: 0, y: 0, w: vw, h: vh, clipTop: 0, clipLeft: 0 };
    }

    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const bl = parseFloat(cs.borderLeftWidth) || 0;
    const bt = parseFloat(cs.borderTopWidth) || 0;
    const left = r.left + bl;
    const top = r.top + bt;
    const right = left + el.clientWidth;
    const bottom = top + el.clientHeight;

    const x = Math.max(0, left);
    const y = Math.max(0, top);
    const w = Math.min(vw, right) - x;
    const h = Math.min(vh, bottom) - y;
    return {
      x,
      y,
      w: Math.max(0, w),
      h: Math.max(0, h),
      // parties de la boite client rognees par le viewport : ce contenu
      // n'apparait jamais a l'ecran, donc jamais dans la capture
      clipTop: Math.max(0, y - top),
      clipLeft: Math.max(0, x - left),
      clipBottom: Math.max(0, bottom - Math.min(vh, bottom)),
      clipRight: Math.max(0, right - Math.min(vw, right)),
    };
  }

  /* Ramene la boite du conteneur dans le viewport en faisant defiler ses
   * ancetres : sans cela, les bandes rognees en haut/bas sont perdues. */
  function scrollableAncestors(el) {
    const out = [];
    let p = parentOf(el);
    while (p) {
      if (p.nodeType === 1 && !isDocScroller(p)) {
        const overY = p.scrollHeight - p.clientHeight;
        const overX = p.scrollWidth - p.clientWidth;
        if (overY > 4 || overX > 4) out.push(p);
      }
      p = parentOf(p);
    }
    return out;
  }

  function parentOf(el) {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  }

  function bringIntoView(el) {
    if (isDocScroller(el)) return;
    const c = clientCropRect(el);
    if (c.clipTop <= 1 && c.clipBottom <= 1) return;
    try {
      el.scrollIntoView({ block: 'start', inline: 'nearest' });
    } catch (e) {
      /* ignore */
    }
  }

  function candidates() {
    const out = [];
    const { vw, vh } = viewportSize();
    const viewArea = vw * vh;

    // 1) le scroller du document
    const doc = document.scrollingElement || document.documentElement;
    const docOverY = doc.scrollHeight - doc.clientHeight;
    const docOverX = doc.scrollWidth - doc.clientWidth;
    if (docOverY > 4 || docOverX > 4) {
      out.push({ el: doc, score: viewArea * 1.6, overY: docOverY, overX: docOverX });
    }

    // 2) tous les conteneurs internes (shadow DOM inclus)
    for (const el of walk(document)) {
      if (el.nodeType !== 1) continue;
      const overY = el.scrollHeight - el.clientHeight;
      const overX = el.scrollWidth - el.clientWidth;
      if (overY <= 4 && overX <= 4) continue;
      if (el.clientHeight < 120 && el.clientWidth < 200) continue;

      let cs;
      try {
        cs = getComputedStyle(el);
      } catch (e) {
        continue;
      }
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) === 0) continue;

      const scrollableY = /(auto|scroll|overlay)/.test(cs.overflowY);
      const scrollableX = /(auto|scroll|overlay)/.test(cs.overflowX);
      const hiddenY = cs.overflowY === 'hidden';
      if (!scrollableY && !scrollableX && !hiddenY) continue;

      const vr = visibleRect(el);
      if (vr.w < 80 || vr.h < 80) continue;

      const ratio = Math.min(6, el.scrollHeight / Math.max(1, el.clientHeight));
      // un conteneur reellement scrollable prime sur un overflow:hidden
      const kind = scrollableY || scrollableX ? 1 : 0.25;
      const coverage = (vr.w * vr.h) / viewArea; // 0..1
      const score = vr.w * vr.h * (0.6 + 0.4 * ratio) * kind * (0.5 + coverage);
      out.push({ el, score, overY, overX });
    }

    out.sort((a, b) => b.score - a.score);
    return out;
  }

  function pickTarget() {
    if (state.forced && state.forced.isConnected) return state.forced;
    const c = candidates();
    if (!c.length) return document.scrollingElement || document.documentElement;
    return c[0].el;
  }

  function describe(el) {
    if (!el) return '?';
    if (isDocScroller(el)) return 'document (scroll de page)';
    const id = el.id ? '#' + el.id : '';
    const cls =
      el.className && typeof el.className === 'string'
        ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.')
        : '';
    return el.tagName.toLowerCase() + id + cls;
  }

  /* ------------------------------------------------------------------ */
  /* Preparation / restauration de la page                               */
  /* ------------------------------------------------------------------ */

  const PREP_CSS = [
    'html, body, * { scroll-behavior: auto !important; }',
    '*::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }',
    '* { scrollbar-width: none !important; }',
    '.__fps_hidden__ { visibility: hidden !important; }',
    '.__fps_nofx__, .__fps_nofx__ * {',
    '  animation: none !important;',
    '  transition: none !important;',
    '  caret-color: transparent !important;',
    '}',
  ].join('\n');

  function applyPrep(opts) {
    state.styleEl = document.createElement('style');
    state.styleEl.id = '__fps_style__';
    state.styleEl.textContent = PREP_CSS;
    (document.head || document.documentElement).appendChild(state.styleEl);
    if (opts.freezeAnim !== false) {
      document.documentElement.classList.add('__fps_nofx__');
    }
  }

  function collectFixed(cropRect) {
    const els = [];
    for (const el of walk(document)) {
      if (el.nodeType !== 1) continue;
      if (el === state.styleEl) continue;
      let cs;
      try {
        cs = getComputedStyle(el);
      } catch (e) {
        continue;
      }
      const p = cs.position;
      if (p !== 'fixed' && p !== 'sticky') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // n'interesse que ce qui se superpose a la zone capturee
      if (r.bottom < cropRect.y || r.top > cropRect.y + cropRect.h) continue;
      if (r.right < cropRect.x || r.left > cropRect.x + cropRect.w) continue;
      els.push(el);
    }
    return els;
  }

  function setFixedHidden(hidden) {
    for (const el of state.hiddenEls) {
      el.classList.toggle('__fps_hidden__', hidden);
    }
  }

  function restore() {
    setFixedHidden(false);
    state.hiddenEls = [];
    document.documentElement.classList.remove('__fps_nofx__');
    if (state.styleEl) {
      state.styleEl.remove();
      state.styleEl = null;
    }
    if (state.saved) {
      for (const a of state.saved.ancestors || []) {
        if (!a.el.isConnected) continue;
        a.el.scrollTop = a.top;
        a.el.scrollLeft = a.left;
      }
      if (state.target && state.target.isConnected) {
        state.target.scrollTop = state.saved.top;
        state.target.scrollLeft = state.saved.left;
      }
      window.scrollTo(state.saved.winX, state.saved.winY);
    }
    state.saved = null;
    state.target = null;
  }

  /* ------------------------------------------------------------------ */
  /* Pre-chargement (lazy loading) et attente de stabilisation           */
  /* ------------------------------------------------------------------ */

  async function preload(el, stepY, maxY) {
    const start = el.scrollTop;
    const step = Math.max(1, stepY * 0.8);
    for (let y = 0; y <= maxY; y += step) {
      el.scrollTop = y;
      await raf2();
      await sleep(45);
    }
    el.scrollTop = maxY;
    await sleep(120);
    el.scrollTop = start;
    await raf2();
    await sleep(250);
  }

  async function waitImages(timeout) {
    const limit = timeout || 1200;
    const t0 = performance.now();
    const pending = () =>
      Array.prototype.filter.call(document.images, (img) => {
        if (img.complete) return false;
        const r = img.getBoundingClientRect();
        return r.bottom > -200 && r.top < window.innerHeight + 200;
      });
    while (pending().length && performance.now() - t0 < limit) await sleep(60);
  }

  /* ------------------------------------------------------------------ */
  /* Selecteur de zone manuel                                            */
  /* ------------------------------------------------------------------ */

  function startPicker() {
    if (state.picker) return;
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      zIndex: '2147483647',
      pointerEvents: 'none',
      border: '2px solid #2563eb',
      background: 'rgba(37,99,235,.14)',
      borderRadius: '4px',
      boxSizing: 'border-box',
    });
    const tip = document.createElement('div');
    Object.assign(tip.style, {
      position: 'fixed',
      zIndex: '2147483647',
      left: '50%',
      top: '14px',
      transform: 'translateX(-50%)',
      background: '#111827',
      color: '#fff',
      font: '13px/1.4 system-ui, sans-serif',
      padding: '8px 14px',
      borderRadius: '8px',
      pointerEvents: 'none',
      boxShadow: '0 6px 20px rgba(0,0,0,.3)',
      maxWidth: '90vw',
    });
    tip.textContent = 'Cliquez sur la zone qui defile - Echap pour annuler';
    document.documentElement.appendChild(box);
    document.documentElement.appendChild(tip);

    let current = null;

    const findScrollableAt = (x, y) => {
      let el = document.elementFromPoint(x, y);
      while (el) {
        let cs;
        try {
          cs = getComputedStyle(el);
        } catch (e) {
          break;
        }
        const overY = el.scrollHeight - el.clientHeight;
        if (overY > 4 && /(auto|scroll|overlay|hidden)/.test(cs.overflowY)) return el;
        const root = el.getRootNode();
        el = el.parentElement || (root instanceof ShadowRoot ? root.host : null);
      }
      return document.scrollingElement || document.documentElement;
    };

    const onMove = (e) => {
      current = findScrollableAt(e.clientX, e.clientY);
      if (!current) return;
      const r = isDocScroller(current)
        ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
        : current.getBoundingClientRect();
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
      tip.textContent =
        describe(current) +
        ' - contenu ' +
        Math.round(current.scrollHeight) +
        'px - Echap pour annuler';
    };

    const stop = (picked) => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      box.remove();
      tip.remove();
      state.picker = null;
      try {
        chrome.runtime.sendMessage({
          type: 'PICKED',
          ok: !!picked,
          label: picked ? describe(picked) : null,
        });
      } catch (e) {
        /* popup fermee */
      }
    };

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.forced = current;
      stop(current);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        stop(null);
      }
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    state.picker = { stop };
  }

  /* ------------------------------------------------------------------ */
  /* API messages                                                        */
  /* ------------------------------------------------------------------ */

  async function prepare(opts) {
    const el = pickTarget();
    state.target = el;
    state.saved = {
      top: el.scrollTop,
      left: el.scrollLeft,
      winX: window.scrollX,
      winY: window.scrollY,
      ancestors: scrollableAncestors(el).map((a) => ({
        el: a,
        top: a.scrollTop,
        left: a.scrollLeft,
      })),
    };

    applyPrep(opts);
    await raf2(); // laisser le layout se recalculer sans les scrollbars

    bringIntoView(el);
    await raf2();

    const crop = clientCropRect(el);
    if (crop.w < 20 || crop.h < 20) {
      restore();
      return { ok: false, error: "La zone detectee n'est pas visible a l'ecran." };
    }

    const maxScrollY = Math.max(0, el.scrollHeight - el.clientHeight);
    const maxScrollX = Math.max(0, el.scrollWidth - el.clientWidth);

    if (opts.hideFixed !== false) state.hiddenEls = collectFixed(crop);

    if (opts.preload !== false && maxScrollY > 0) {
      await preload(el, crop.h, maxScrollY);
    }

    // positions de scroll a visiter
    const axis = (max, step) => {
      const out = [];
      for (let v = 0; v < max; v += step) out.push(Math.round(v));
      out.push(Math.round(max));
      return Array.from(new Set(out));
    };
    const ys = axis(maxScrollY, Math.max(50, crop.h));
    const xs = axis(maxScrollX, Math.max(50, crop.w));

    const positions = [];
    for (const y of ys) for (const x of xs) positions.push({ x, y });

    return {
      ok: true,
      dpr: window.devicePixelRatio || 1,
      crop: { x: crop.x, y: crop.y, w: crop.w, h: crop.h },
      canvasW: maxScrollX + crop.w,
      canvasH: maxScrollY + crop.h,
      maxScrollX,
      maxScrollY,
      positions,
      label: describe(el),
      clipped: Math.round((crop.clipTop || 0) + (crop.clipBottom || 0)),
      fixedCount: state.hiddenEls.length,
      title: document.title,
      href: location.href,
    };
  }

  async function step(msg) {
    const el = state.target;
    if (!el || !el.isConnected) {
      return { ok: false, error: 'Conteneur perdu (la page a change ?)' };
    }

    setFixedHidden(!msg.first);

    el.scrollTop = msg.y;
    el.scrollLeft = msg.x;
    await raf2();
    await sleep(Math.max(0, msg.settle == null ? 120 : msg.settle));
    if (msg.waitImages !== false) await waitImages();
    await raf2();

    return { ok: true, scrollTop: el.scrollTop, scrollLeft: el.scrollLeft };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        switch (msg.type) {
          case 'PING':
            return sendResponse({ ok: true });
          case 'PICK':
            startPicker();
            return sendResponse({ ok: true });
          case 'PROBE': {
            const list = candidates()
              .slice(0, 6)
              .map((c) => ({ label: describe(c.el), overY: c.overY, overX: c.overX }));
            return sendResponse({
              ok: true,
              list,
              forced: state.forced ? describe(state.forced) : null,
            });
          }
          case 'CLEAR_FORCED':
            state.forced = null;
            return sendResponse({ ok: true });
          case 'PREPARE':
            return sendResponse(await prepare(msg.opts || {}));
          case 'STEP':
            return sendResponse(await step(msg));
          case 'RESTORE':
            restore();
            return sendResponse({ ok: true });
          default:
            return sendResponse({ ok: false, error: 'message inconnu' });
        }
      } catch (e) {
        try {
          restore();
        } catch (e2) {
          /* ignore */
        }
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true; // reponse asynchrone
  });
})();
