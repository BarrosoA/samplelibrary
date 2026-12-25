export function triggerDirectDownload(url) {
  if (!url) return;
  // silent iframe download, no blank tab
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.src = url;
  document.body.appendChild(iframe);
  setTimeout(() => {
    if (document.body.contains(iframe)) {
      document.body.removeChild(iframe);
    }
  }, 30000);
}

export function registerDownloadWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('Download worker unavailable, using in-page fallback:', err);
    });
  }
}

export const hasMaster = (track) => Boolean(track?.master?.parts?.length);

export const canDownloadTrack = (track) => hasMaster(track) || Boolean(track?.downloadUrl);

const workerReady = () => Boolean(navigator.serviceWorker?.controller);

function safeName(name) {
  return String(name).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'download';
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function formatDownloadSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function toPercent(loaded, total) {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

function makeJobId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// listens for byte progress posted by sw.js; falls back cleanly if an older sw is active
function trackWorkerDownload(jobId, total, onProgress) {
  onProgress?.({ loaded: 0, total, percent: 0 });
  return new Promise((resolve, reject) => {
    let sawMessage = false;
    const cleanup = () => {
      clearTimeout(staleTimer);
      navigator.serviceWorker.removeEventListener('message', onMessage);
    };
    const onMessage = (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'dl-progress' || msg.jobId !== jobId) return;
      if (!sawMessage) {
        sawMessage = true;
        clearTimeout(staleTimer);
      }
      const loaded = Number(msg.loaded) || 0;
      const msgTotal = Number(msg.total) || total;
      onProgress?.({ loaded, total: msgTotal, percent: toPercent(loaded, msgTotal) });
      if (msg.done) {
        cleanup();
        if (msg.error) reject(new Error(msg.error));
        else resolve();
      }
    };
    const staleTimer = setTimeout(() => {
      cleanup();
      resolve();
    }, 3500);
    navigator.serviceWorker.addEventListener('message', onMessage);
  });
}

const PART_CONCURRENCY = 4;

async function readResponseBlob(res, onBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const blob = await res.blob();
    if (onBytes) onBytes(blob.size);
    return blob;
  }
  const reader = res.body.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    if (onBytes) onBytes(value.byteLength);
  }
  return new Blob(chunks);
}

async function fetchMaster(track, onBytes) {
  const urls = track.master.parts;
  const parts = new Array(urls.length);
  const controller = new AbortController();
  let next = 0;

  const worker = async () => {
    while (next < urls.length) {
      const idx = next++;
      const res = await fetch(urls[idx], { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      parts[idx] = await readResponseBlob(res, onBytes);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, urls.length) }, worker));
  } catch (err) {
    controller.abort();
    throw err;
  }
  return new Blob(parts, { type: 'audio/wav' });
}

const isLocalhost = () => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

// best-effort ping to the download counter; never holds up the download.
// it goes to this site (vercel.json forwards it to cloudflare) because blockers like brave drop cross-site pings
function countDownload(tracks, packId) {
  const ids = tracks.filter(hasMaster).map((t) => t.id);
  if (ids.length === 0 || isLocalhost()) return;
  fetch('/api/downloaded', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(packId ? { pack: packId, tracks: ids } : { tracks: ids }),
    keepalive: true,
  }).catch(() => {
    // counting is optional
  });
}

function createThrottledProgress(total, onProgress) {
  let loaded = 0;
  let lastSent = 0;
  return {
    add(bytes) {
      loaded += bytes;
      if (!onProgress) return;
      const now = Date.now();
      if (now - lastSent < 80) return;
      lastSent = now;
      onProgress({ loaded, total, percent: toPercent(loaded, total) });
    },
    done() {
      onProgress?.({ loaded: total || loaded, total: total || loaded, percent: 100 });
    },
  };
}

// resolves once the download finishes (or after timeout if an older service worker is active)
export async function downloadTrack(pack, track, onProgress) {
  countDownload([track]);
  if (!hasMaster(track)) {
    triggerDirectDownload(track?.downloadUrl);
    return;
  }
  const total = track.master.size || 0;
  if (workerReady() && pack) {
    const jobId = makeJobId();
    const wait = trackWorkerDownload(jobId, total, onProgress);
    triggerDirectDownload(`/_dl/t/${encodeURIComponent(pack.id)}/${encodeURIComponent(track.id)}?job=${encodeURIComponent(jobId)}`);
    await wait;
    return;
  }
  const progress = createThrottledProgress(total, onProgress);
  onProgress?.({ loaded: 0, total, percent: 0 });
  saveBlob(await fetchMaster(track, (n) => progress.add(n)), safeName(track.master.filename));
  progress.done();
}

export async function downloadPack(pack, onProgress) {
  const tracks = (pack.tracks || []).filter(hasMaster);
  countDownload(tracks, pack.id);
  if (tracks.length === 0) {
    (pack.tracks || []).forEach((t, i) => setTimeout(() => triggerDirectDownload(t.downloadUrl), i * 600));
    return;
  }
  const total = tracks.reduce((sum, t) => sum + (t.master?.size || 0), 0);
  if (workerReady()) {
    const jobId = makeJobId();
    const wait = trackWorkerDownload(jobId, total, onProgress);
    triggerDirectDownload(`/_dl/p/${encodeURIComponent(pack.id)}?job=${encodeURIComponent(jobId)}`);
    await wait;
    return;
  }

  const { downloadZip } = await import('client-zip');
  const progress = createThrottledProgress(total, onProgress);
  onProgress?.({ loaded: 0, total, percent: 0 });
  const folder = safeName(pack.name);
  const used = new Set();
  const files = [];
  for (const t of tracks) {
    const base = safeName(t.master.filename);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = base.replace(/(\.[^.]*)?$/, ` (${n})$1`);
    used.add(name.toLowerCase());
    files.push({ name: `${folder}/${name}`, input: await fetchMaster(t, (n) => progress.add(n)), lastModified: new Date() });
  }
  saveBlob(await downloadZip(files).blob(), `${folder}.zip`);
  progress.done();
}
