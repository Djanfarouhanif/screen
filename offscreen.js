/* Full Page Shot - document offscreen
 * Assemble les captures dans un (ou plusieurs) canvas puis produit les blobs.
 */

const store = {
  segments: [], // [{ y0, h, canvas, ctx }]
  width: 0,
  height: 0,
  urls: [],
};

function init(msg) {
  cleanup();
  store.width = msg.width;
  store.height = msg.height;
  store.segments = msg.segments.map((s) => {
    const canvas = document.createElement('canvas');
    canvas.width = msg.width;
    canvas.height = s.h;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (msg.background) {
      ctx.fillStyle = msg.background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return { y0: s.y0, h: s.h, canvas, ctx };
  });
  return { ok: true, segments: store.segments.length };
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image de capture illisible'));
    img.src = dataUrl;
  });
}

async function draw(msg) {
  const img = await loadImage(msg.dataUrl);

  // securite : ne jamais depasser les bornes de la capture
  const sx = Math.max(0, Math.min(msg.sx, img.width));
  const sy = Math.max(0, Math.min(msg.sy, img.height));
  const sw = Math.max(1, Math.min(msg.sw, img.width - sx));
  const sh = Math.max(1, Math.min(msg.sh, img.height - sy));

  const ratio = sh / Math.max(1, msg.dh); // px source par px destination

  for (const seg of store.segments) {
    const top = Math.max(msg.dy, seg.y0);
    const bottom = Math.min(msg.dy + msg.dh, seg.y0 + seg.h);
    const overlap = bottom - top;
    if (overlap <= 0) continue;

    const srcYOff = (top - msg.dy) * ratio;
    const srcH = Math.max(1, Math.min(overlap * ratio, sh - srcYOff));

    seg.ctx.drawImage(
      img,
      sx,
      sy + srcYOff,
      sw,
      srcH,
      msg.dx,
      top - seg.y0,
      msg.dw,
      overlap
    );
  }

  if (img.close) img.close();
  return { ok: true };
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('encodage image impossible'))),
      type,
      quality
    );
  });
}

async function exportAll(msg) {
  const type =
    msg.format === 'jpeg' ? 'image/jpeg' : msg.format === 'webp' ? 'image/webp' : 'image/png';
  const quality = type === 'image/png' ? undefined : msg.quality;

  const urls = [];
  for (const seg of store.segments) {
    const blob = await toBlob(seg.canvas, type, quality);
    urls.push(URL.createObjectURL(blob));
  }
  store.urls = urls;
  return { ok: true, urls, width: store.width, height: store.height };
}

function cleanup() {
  for (const u of store.urls) URL.revokeObjectURL(u);
  store.urls = [];
  for (const seg of store.segments) {
    seg.canvas.width = 1;
    seg.canvas.height = 1;
  }
  store.segments = [];
  return { ok: true };
}

async function handle(msg) {
  switch (msg.cmd) {
    case 'INIT':
      return init(msg);
    case 'DRAW':
      return await draw(msg);
    case 'EXPORT':
      return await exportAll(msg);
    case 'CLEANUP':
      return cleanup();
    default:
      return { ok: false, error: 'commande inconnue' };
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'fps-offscreen') return;
  port.onMessage.addListener(async (msg) => {
    let res;
    try {
      res = await handle(msg);
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e) };
    }
    try {
      port.postMessage(Object.assign({ id: msg.id }, res));
    } catch (e) {
      /* port ferme */
    }
  });
});
