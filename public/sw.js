/* global downloadZip */
importScripts('/vendor/client-zip.js');

const DL_PREFIX = '/_dl/';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// cloudflare pages ignores Range headers, which breaks seeking (and Safari playback) for previews
const PREVIEW_PATH = /^\/p\/[0-9a-f]{24}\.opus$/;
const PREVIEW_CACHE = 'previews-v1';
const PREVIEW_CACHE_LIMIT = 40;
const previewFetches = new Map();

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'GET' && PREVIEW_PATH.test(url.pathname)) {
    event.respondWith(servePreview(event.request).catch(() => fetch(event.request)));
    return;
  }
  if (url.origin !== self.location.origin || !url.pathname.startsWith(DL_PREFIX)) return;

  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  // keep the worker alive until the whole file has streamed out
  event.waitUntil(done);
  event.respondWith(
    handleDownload(url, finish).catch((err) => {
      postProgress(url.searchParams.get('job'), { done: true, error: err.message });
      finish();
      return new Response(`Download failed: ${err.message}`, { status: 500 });
    })
  );
});

async function loadPreview(url) {
  const cache = await caches.open(PREVIEW_CACHE);
  const cached = await cache.match(url);
  if (cached) return cached.blob();

  if (!previewFetches.has(url)) {
    const pending = (async () => {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await cache.put(url, res.clone());
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - PREVIEW_CACHE_LIMIT)).map((k) => cache.delete(k)));
      return res.blob();
    })().finally(() => previewFetches.delete(url));
    previewFetches.set(url, pending);
  }
  return previewFetches.get(url);
}

async function servePreview(request) {
  const blob = await loadPreview(request.url);
  const size = blob.size;
  const headers = { 'Content-Type': blob.type || 'audio/ogg', 'Accept-Ranges': 'bytes' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');

  if (!match || (!match[1] && !match[2])) {
    return new Response(blob, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  }

  let start;
  let end;
  if (match[1]) {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  } else {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  }
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
    },
  });
}

function safeName(name) {
  return String(name).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'download';
}

function attachmentHeaders(filename, type, length) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  const headers = {
    'Content-Type': type,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  };
  if (length != null) headers['Content-Length'] = String(length);
  return headers;
}

async function postProgress(jobId, payload) {
  if (!jobId) return;
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: 'dl-progress', jobId, ...payload });
    }
  } catch {
    // progress updates are best-effort
  }
}

function createProgressReporter(jobId, total) {
  let loaded = 0;
  let lastSent = 0;
  let finished = false;
  const send = (extra, force = false) => {
    if (!jobId) return;
    const now = Date.now();
    if (!force && now - lastSent < 100) return;
    lastSent = now;
    postProgress(jobId, { loaded, total, ...extra });
  };
  return {
    start() {
      send({ done: false }, true);
    },
    add(bytes) {
      loaded += bytes;
      send({ done: false });
    },
    done() {
      if (finished) return;
      finished = true;
      if (total > 0) loaded = total;
      send({ done: true }, true);
    },
    fail(err) {
      if (finished) return;
      finished = true;
      send({ done: true, error: err ? err.message : 'Download failed' }, true);
    },
  };
}

const PART_PREFETCH = 3;

function joinParts(parts, onEndOnce, onBytes, onError) {
  let nextToStart = 0;
  let reader = null;
  let currentController = null;
  let ended = false;
  const queue = [];

  const abortQueued = () => {
    if (currentController) {
      currentController.abort();
      currentController = null;
    }
    while (queue.length) {
      queue.shift().controller.abort();
    }
  };

  const onEnd = () => {
    abortQueued();
    if (!ended) {
      ended = true;
      onEndOnce();
    }
  };

  const fillQueue = () => {
    while (nextToStart < parts.length && queue.length + (reader ? 1 : 0) < PART_PREFETCH) {
      const partNumber = nextToStart + 1;
      const url = parts[nextToStart++];
      const controller = new AbortController();
      // handle rejection here so a prefetched failure never fires an unhandled rejection early
      const promise = fetch(url, { mode: 'cors', signal: controller.signal }).then(
        (res) => (res.ok ? { ok: true, res } : { ok: false, err: new Error(`part ${partNumber} returned HTTP ${res.status}`) }),
        (err) => ({ ok: false, err })
      );
      queue.push({ controller, promise });
    }
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          if (!reader) {
            fillQueue();
            if (queue.length === 0) {
              controller.close();
              onEnd();
              return;
            }
            const item = queue.shift();
            currentController = item.controller;
            const result = await item.promise;
            currentController = null;
            if (!result.ok) throw result.err;
            reader = result.res.body.getReader();
            fillQueue();
          }
          const { done, value } = await reader.read();
          if (done) {
            reader = null;
            continue;
          }
          controller.enqueue(value);
          if (onBytes) onBytes(value.byteLength);
          return;
        }
      } catch (err) {
        if (onError) onError(err);
        onEnd();
        throw err;
      }
    },
    cancel(reason) {
      if (reader) reader.cancel(reason).catch(() => {});
      reader = null;
      onEnd();
    },
  });
}

function getMediaOrigin(catalogue) {
  for (const p of catalogue.packs || []) {
    for (const t of p.tracks || []) {
      const u = t.previewUrl || (t.master && t.master.parts && t.master.parts[0]);
      if (typeof u === 'string' && /^https?:\/\//.test(u)) {
        try {
          return new URL(u).origin;
        } catch {
          // ignore malformed url
        }
      }
    }
  }
  return '';
}

async function fetchCatalogue() {
  const localRes = await fetch('/tracks.json', { cache: 'no-cache' });
  const localCat = await localRes.json();
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(self.location.hostname);
  if (isLocal) return localCat;

  // match Library.jsx: read live catalogue from cloudflare so newly published packs download without a vercel rebuild
  const mediaOrigin = getMediaOrigin(localCat);
  if (!mediaOrigin) return localCat;
  try {
    const liveRes = await fetch(`${mediaOrigin}/tracks.json`, { mode: 'cors', cache: 'no-cache' });
    if (liveRes.ok) return await liveRes.json();
  } catch {
    // fall back to vercel's bundled copy
  }
  return localCat;
}

async function loadPack(packId) {
  const catalogue = await fetchCatalogue();
  const pack = (catalogue.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error('pack not found');
  return pack;
}

function packEntries(pack) {
  const folder = safeName(pack.name);
  const used = new Set();
  return (pack.tracks || [])
    .filter((t) => t.master && t.master.parts && t.master.parts.length)
    .map((t) => {
      const base = safeName(t.master.filename);
      let name = base;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = base.replace(/(\.[^.]*)?$/, ` (${n})$1`);
      used.add(name.toLowerCase());
      return { track: t, name: `${folder}/${name}`, size: t.master.size };
    });
}

async function handleDownload(url, finish) {
  const [kind, ...ids] = url.pathname.slice(DL_PREFIX.length).split('/').map(decodeURIComponent);
  const jobId = url.searchParams.get('job') || '';
  const pack = await loadPack(ids[0]);

  if (kind === 't') {
    const track = (pack.tracks || []).find((t) => t.id === ids[1]);
    if (!track || !track.master) throw new Error('sample not found');
    const reporter = createProgressReporter(jobId, track.master.size || 0);
    reporter.start();
    let failed = false;
    const onDone = () => {
      if (!failed) reporter.done();
      finish();
    };
    const onErr = (err) => {
      failed = true;
      reporter.fail(err);
    };
    return new Response(
      joinParts(track.master.parts, onDone, (n) => reporter.add(n), onErr),
      { headers: attachmentHeaders(safeName(track.master.filename), 'audio/wav', track.master.size) }
    );
  }

  if (kind === 'p') {
    const entries = packEntries(pack);
    if (!entries.length) throw new Error('pack has no downloadable samples');
    const total = entries.reduce((sum, e) => sum + (e.size || 0), 0);
    const reporter = createProgressReporter(jobId, total);
    reporter.start();
    let remaining = entries.length;
    let failed = false;
    const onEntryEnd = () => {
      if (--remaining === 0) {
        if (!failed) reporter.done();
        finish();
      }
    };
    const onEntryErr = (err) => {
      failed = true;
      reporter.fail(err);
    };
    const files = entries.map((e) => ({
      name: e.name,
      size: e.size,
      lastModified: new Date(),
      input: joinParts(e.track.master.parts, onEntryEnd, (n) => reporter.add(n), onEntryErr),
    }));
    const zip = downloadZip(files, { metadata: entries.map(({ name, size }) => ({ name, size })) });
    return new Response(zip.body, {
      headers: attachmentHeaders(`${safeName(pack.name)}.zip`, 'application/zip', zip.headers.get('Content-Length')),
    });
  }

  throw new Error('unknown download type');
}
