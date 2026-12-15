const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execSync } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const ENV_LOCAL_PATH = path.join(PROJECT_ROOT, '.env.local');

// cloudflare pages rejects files over 25 MiB
const PART_SIZE = 24 * 1024 * 1024;
const LOOP_EXTENSIONS = ['.wav', '.aif', '.aiff', '.flac'];
const COUNTER_SOURCE = path.join(__dirname, '../cloudflare/download-counter.js');

function loadEnvConfig() {
  const env = {};
  if (fs.existsSync(ENV_LOCAL_PATH)) {
    fs.readFileSync(ENV_LOCAL_PATH, 'utf8').split('\n').forEach((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const idx = trimmed.indexOf('=');
        env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      }
    });
  }
  const get = (k) => process.env[k] || env[k] || '';
  const projectName = get('CF_PAGES_PROJECT') || 'musicportfolio';
  return {
    env,
    projectName,
    mediaRoot: path.resolve(PROJECT_ROOT, get('MEDIA_DIR') || '../samplelibrary-media'),
    baseUrl: (get('MEDIA_BASE_URL') || `https://${projectName}.pages.dev`).replace(/\/+$/, ''),
    compositionsDir: get('COMPOSITIONS_DIR') ? path.resolve(get('COMPOSITIONS_DIR')) : '',
  };
}

function dirs() {
  const { mediaRoot } = loadEnvConfig();
  return {
    root: mediaRoot,
    deploy: path.join(mediaRoot, 'deploy'),
    removed: path.join(mediaRoot, 'removed'),
    staging: path.join(mediaRoot, 'staging'),
    state: path.join(mediaRoot, 'last-deploy.json'),
    sources: path.join(mediaRoot, 'sources.json'),
    inbox: path.join(mediaRoot, 'inbox.json'),
    telegram: path.join(mediaRoot, 'telegram.json'),
    cfCache: path.join(mediaRoot, 'cf-cache.json'),
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const HEADERS_FILE = `/*
  Access-Control-Allow-Origin: *
  X-Robots-Tag: noindex, nofollow, noarchive, noai, noimageai
  Cache-Control: public, max-age=31536000, immutable

/tracks.json
  Access-Control-Allow-Origin: *
  Cache-Control: public, max-age=0, must-revalidate

/robots.txt
  Cache-Control: public, max-age=3600
`;

const ROBOTS_FILE = `User-agent: *
Disallow: /
`;

function ensureMediaDir() {
  const d = dirs();
  for (const sub of [d.deploy, path.join(d.deploy, 'p'), path.join(d.deploy, 'm'), path.join(d.deploy, 'c'), d.removed]) {
    fs.mkdirSync(sub, { recursive: true });
  }
  fs.writeFileSync(path.join(d.deploy, '_headers'), HEADERS_FILE);
  fs.writeFileSync(path.join(d.deploy, 'robots.txt'), ROBOTS_FILE);
  // without a 404.html pages falls back to single-page-app routing
  fs.writeFileSync(path.join(d.deploy, '404.html'), 'Not found\n');
  return d;
}

const hashCache = new Map();

function hashFile(filePath) {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}|${st.size}|${st.mtimeMs}`;
  if (hashCache.has(cacheKey)) return hashCache.get(cacheKey);

  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  fs.closeSync(fd);
  const digest = hash.digest('hex').slice(0, 24);
  hashCache.set(cacheKey, digest);
  return digest;
}

function urlFor(relPath) {
  return `${loadEnvConfig().baseUrl}/${relPath}`;
}

function relPathFromUrl(url) {
  const { baseUrl } = loadEnvConfig();
  if (typeof url !== 'string' || !url.startsWith(`${baseUrl}/`)) return null;
  return url.slice(baseUrl.length + 1);
}

// the deploy folder's copy of a preview, which exists before it has been published
function localPreviewFile(url) {
  const rel = relPathFromUrl(url);
  if (!rel || !/^p\/[0-9a-f]{24}\.opus$/.test(rel)) return null;
  const file = path.join(dirs().deploy, rel);
  return fs.existsSync(file) ? file : null;
}

// the deploy folder's copy of a custom pack cover, which exists before it has been published
function localCoverFile(url) {
  const rel = relPathFromUrl(url);
  if (!rel || !/^c\/[0-9a-f]{24}\.[a-z0-9]+$/i.test(rel)) return null;
  const file = path.join(dirs().deploy, rel);
  return fs.existsSync(file) ? file : null;
}

function masterKey(master) {
  const rel = master && master.parts && relPathFromUrl(master.parts[0]);
  return rel ? path.basename(rel).split('.')[0] : null;
}

// loops are files directly inside <compositions>/<year>/<month>/; deeper folders are project audio
function isLoopPath(absPath) {
  const { compositionsDir } = loadEnvConfig();
  if (!compositionsDir || !absPath) return false;
  const rel = path.relative(compositionsDir, path.resolve(absPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const segments = rel.split(path.sep);
  return segments.length === 3 && /^\d{4}$/.test(segments[0]) && LOOP_EXTENSIONS.includes(path.extname(rel).toLowerCase());
}

function listLoopFiles() {
  const { compositionsDir } = loadEnvConfig();
  if (!compositionsDir || !fs.existsSync(compositionsDir)) return [];
  const subdirs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  const loops = [];
  for (const yearDir of subdirs(compositionsDir).filter((d) => /^\d{4}$/.test(path.basename(d)))) {
    for (const monthDir of subdirs(yearDir)) {
      for (const e of fs.readdirSync(monthDir, { withFileTypes: true })) {
        const full = path.join(monthDir, e.name);
        if (e.isFile() && isLoopPath(full)) {
          const st = fs.statSync(full);
          // windows keeps the old modified date on copied files, so creation time marks when it arrived
          loops.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, arrivedMs: Math.max(st.mtimeMs, st.birthtimeMs) });
        }
      }
    }
  }
  return loops;
}

function findSource(key, size) {
  const match = listLoopFiles().find((f) => f.size === size && hashFile(f.path) === key);
  return match || null;
}

function addPreview(localOpusPath) {
  const d = ensureMediaDir();
  const rel = `p/${hashFile(localOpusPath)}.opus`;
  const dest = path.join(d.deploy, rel);
  if (!fs.existsSync(dest)) fs.copyFileSync(localOpusPath, dest);
  return urlFor(rel);
}

function addCover(localImagePath, ext = '.png') {
  const d = ensureMediaDir();
  const cleanExt = (ext && ext.startsWith('.') ? ext : `.${ext || 'png'}`).toLowerCase();
  const rel = `c/${hashFile(localImagePath)}${cleanExt}`;
  const dest = path.join(d.deploy, rel);
  if (!fs.existsSync(dest)) fs.copyFileSync(localImagePath, dest);
  return urlFor(rel);
}

function retireCover(coverUrl, catalogue) {
  const rel = relPathFromUrl(coverUrl);
  if (!rel || !rel.startsWith('c/')) return;
  const stillUsed = (catalogue.packs || []).some((p) => p.cover === coverUrl);
  if (stillUsed) return;
  const d = dirs();
  const src = path.join(d.deploy, rel);
  if (!fs.existsSync(src)) return;
  const dest = path.join(d.removed, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(src, dest);
}

function writeParts(sourcePath, key, size, destDir) {
  const fd = fs.openSync(sourcePath, 'r');
  const hash = crypto.createHash('sha256');
  try {
    const partCount = Math.max(1, Math.ceil(size / PART_SIZE));
    for (let i = 0; i < partCount; i++) {
      const len = Math.min(PART_SIZE, size - i * PART_SIZE);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, i * PART_SIZE);
      hash.update(buf);
      fs.writeFileSync(path.join(destDir, `${key}.${i}`), buf);
    }
  } finally {
    fs.closeSync(fd);
  }
  if (hash.digest('hex').slice(0, 24) !== key) throw new Error(`${sourcePath} changed while it was being read`);
}

function partUrls(key, size) {
  const partCount = Math.max(1, Math.ceil(size / PART_SIZE));
  return Array.from({ length: partCount }, (_, i) => urlFor(`m/${key}.${i}`));
}

// originals inside the compositions folder are referenced, not copied; anything else is kept as parts
function addMaster(localFilePath, filename, sourceHint) {
  const d = ensureMediaDir();
  const key = hashFile(localFilePath);
  const size = fs.statSync(localFilePath).size;

  const source = isLoopPath(sourceHint) ? { path: path.resolve(sourceHint) } : findSource(key, size);
  if (source) {
    const sources = readJson(d.sources, {});
    sources[key] = { path: source.path, size, mtimeMs: fs.statSync(source.path).mtimeMs };
    writeJson(d.sources, sources);
  } else if (!fs.existsSync(path.join(d.deploy, 'm', `${key}.0`))) {
    writeParts(localFilePath, key, size, path.join(d.deploy, 'm'));
  }

  return { filename, size, parts: partUrls(key, size) };
}

function trackMediaUrls(track) {
  const urls = [];
  if (track.previewUrl) urls.push(track.previewUrl);
  if (track.master && Array.isArray(track.master.parts)) urls.push(...track.master.parts);
  return urls;
}

// moves files out of the deploy folder (never deletes) unless the catalogue still uses them
function retireTracks(removedTracks, catalogue) {
  const d = dirs();
  const stillUsed = new Set();
  const keysInUse = new Set();
  (catalogue.packs || []).forEach((p) =>
    (p.tracks || []).forEach((t) => {
      trackMediaUrls(t).forEach((u) => stillUsed.add(u));
      keysInUse.add(masterKey(t.master));
    })
  );

  removedTracks.flatMap(trackMediaUrls).forEach((url) => {
    if (stillUsed.has(url)) return;
    const rel = relPathFromUrl(url);
    if (!rel) return;
    const src = path.join(d.deploy, rel);
    if (!fs.existsSync(src)) return;
    const dest = path.join(d.removed, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
  });

  const sources = readJson(d.sources, {});
  let changed = false;
  removedTracks.forEach((t) => {
    const key = masterKey(t.master);
    if (key && sources[key] && !keysInUse.has(key)) {
      delete sources[key];
      changed = true;
    }
  });
  if (changed) writeJson(d.sources, sources);
}

// the download counter only accepts ids listed here and uses the names in its telegram messages
function counterNames(catalogue) {
  const names = { tracks: {}, packs: {} };
  for (const p of catalogue.packs || []) {
    names.packs[p.id] = p.name;
    for (const t of p.tracks || []) names.tracks[t.id] = t.title;
  }
  return names;
}

function catalogueMasters(catalogue) {
  const masters = new Map();
  (catalogue.packs || []).forEach((p) =>
    (p.tracks || []).forEach((t) => {
      const key = masterKey(t.master);
      if (key && !masters.has(key)) masters.set(key, { key, size: t.master.size, title: t.title, pack: p.name });
    })
  );
  return [...masters.values()];
}

// confirms the original still matches; follows it if it was moved or renamed
function resolveSource(key, size, sources) {
  const entry = sources[key];
  if (entry && fs.existsSync(entry.path)) {
    const st = fs.statSync(entry.path);
    if (st.size === size && (st.mtimeMs === entry.mtimeMs || hashFile(entry.path) === key)) {
      entry.mtimeMs = st.mtimeMs;
      return { path: entry.path };
    }
  }
  const found = findSource(key, size);
  if (found) {
    sources[key] = { path: found.path, size, mtimeMs: found.mtimeMs };
    return { path: found.path, relinked: true };
  }
  return { problem: entry && fs.existsSync(entry.path) ? 'changed' : 'missing', path: entry && entry.path };
}

function hasKeptParts(key, size) {
  const d = dirs();
  return partUrls(key, size).every((u) => fs.existsSync(path.join(d.deploy, relPathFromUrl(u))));
}

function checkSources(catalogue) {
  const d = dirs();
  const sources = readJson(d.sources, {});
  const problems = [];
  const resolved = [];
  for (const m of catalogueMasters(catalogue)) {
    if (hasKeptParts(m.key, m.size)) continue;
    const r = resolveSource(m.key, m.size, sources);
    if (r.problem) problems.push({ ...m, ...r });
    else resolved.push({ ...m, ...r });
  }
  writeJson(d.sources, sources);
  return { problems, resolved };
}

function describeProblems(problems) {
  return problems
    .map((p) =>
      p.problem === 'changed'
        ? `"${p.title}" (${p.pack}): the original file changed since it was added (${p.path}). Use UPDATE in NEW LOOPS, or restore the old export.`
        : `"${p.title}" (${p.pack}): the original file can't be found${p.path ? ` (was ${p.path})` : ''}. Put it back in your Compositions folder.`
    )
    .join(' ');
}

function linkOrCopy(src, dest) {
  try {
    fs.linkSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
  }
}

async function recoverMasterFromLive(master) {
  const d = ensureMediaDir();
  const destDir = path.join(d.deploy, 'm');
  const urls = partUrls(master.key, master.size);
  const temps = [];
  const hash = crypto.createHash('sha256');
  let totalBytes = 0;

  try {
    for (let i = 0; i < urls.length; i++) {
      const res = await fetch(urls[i], { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${urls[i]}`);
      const buf = Buffer.from(await res.arrayBuffer());
      totalBytes += buf.length;
      hash.update(buf);
      const tmp = path.join(destDir, `${master.key}.${i}.tmp`);
      fs.writeFileSync(tmp, buf);
      temps.push({ tmp, final: path.join(destDir, `${master.key}.${i}`) });
    }
    if (totalBytes !== master.size || hash.digest('hex').slice(0, 24) !== master.key) {
      throw new Error(`downloaded bytes did not match ${master.key}`);
    }
    for (const { tmp, final } of temps) fs.renameSync(tmp, final);
    return true;
  } catch {
    for (const { tmp } of temps) fs.rmSync(tmp, { force: true });
    return false;
  }
}

async function recoverMissingSources(problems) {
  const d = dirs();
  const sources = readJson(d.sources, {});
  const recovered = [];
  const remaining = [];
  let sourcesChanged = false;

  for (const p of problems) {
    if (p.problem === 'missing' && (await recoverMasterFromLive(p))) {
      if (sources[p.key]) {
        delete sources[p.key];
        sourcesChanged = true;
      }
      recovered.push(p);
    } else {
      remaining.push(p);
    }
  }
  if (sourcesChanged) writeJson(d.sources, sources);
  return { recovered, remaining };
}

async function buildStaging(catalogue) {
  const d = ensureMediaDir();
  const { problems, resolved } = checkSources(catalogue);
  const { recovered, remaining } = problems.length ? await recoverMissingSources(problems) : { recovered: [], remaining: [] };
  if (remaining.length) throw new Error(`Publish stopped, nothing was uploaded. ${describeProblems(remaining)}`);

  fs.rmSync(d.staging, { recursive: true, force: true });
  const mirror = (srcDir, destDir) => {
    fs.mkdirSync(destDir, { recursive: true });
    for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, e.name);
      const t = path.join(destDir, e.name);
      if (e.isDirectory()) mirror(s, t);
      else linkOrCopy(s, t);
    }
  };
  mirror(d.deploy, d.staging);
  for (const m of resolved) writeParts(m.path, m.key, m.size, path.join(d.staging, 'm'));
  fs.copyFileSync(COUNTER_SOURCE, path.join(d.staging, '_worker.js'));
  fs.mkdirSync(path.join(d.staging, 'meta'), { recursive: true });
  writeJson(path.join(d.staging, 'meta/names.json'), counterNames(catalogue));
  writeJson(path.join(d.staging, '_routes.json'), { version: 1, include: ['/api/*'], exclude: [] });
  // publish tracks.json alongside media so catalogue edits go live without git/vercel
  const formattedTracks =
    JSON.stringify(catalogue, null, 2).replace(/"peaks": \[[\d,\s]*\]/g, (m) => m.replace(/\s+/g, '').replace(':', ': ')) + '\n';
  fs.writeFileSync(path.join(d.staging, 'tracks.json'), formattedTracks, 'utf8');
  return { staging: d.staging, recovered };
}

function listDeployFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return listDeployFiles(full, base);
    const st = fs.statSync(full);
    return [`${path.relative(base, full).split(path.sep).join('/')}:${st.size}`];
  });
}

// called by path so it also runs from the media folder, where npx can't see this project's wrangler
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules/wrangler/bin/wrangler.js');

function wranglerOptions(cwd) {
  const { env } = loadEnvConfig();
  const childEnv = { ...process.env };
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    if (env[k]) childEnv[k] = env[k];
  }
  return { cwd, env: childEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true };
}

function wrangler(args, cwd = PROJECT_ROOT) {
  return execSync(`node "${WRANGLER_BIN}" ${args}`, { ...wranglerOptions(cwd), stdio: ['ignore', 'pipe', 'pipe'] });
}

// non-blocking wrangler invocation with no shell window
async function wranglerAsync(args, cwd = PROJECT_ROOT) {
  const argv = Array.isArray(args) ? args : args.match(/(?:[^\s"]+|"[^"]*")+/g).map((s) => s.replace(/^"|"$/g, ''));
  const { stdout } = await execFileAsync(process.execPath, [WRANGLER_BIN, ...argv], wranglerOptions(cwd));
  return stdout;
}

function readCfCache() {
  const { projectName } = loadEnvConfig();
  const all = readJson(dirs().cfCache, {});
  return all[projectName] || {};
}

function writeCfCache(entry) {
  const { projectName } = loadEnvConfig();
  const all = readJson(dirs().cfCache, {});
  all[projectName] = { ...(all[projectName] || {}), ...entry };
  writeJson(dirs().cfCache, all);
}

function clearCfCache() {
  const { projectName } = loadEnvConfig();
  const all = readJson(dirs().cfCache, {});
  delete all[projectName];
  writeJson(dirs().cfCache, all);
}

async function ensureProject({ forceCheck = false } = {}) {
  const { projectName, baseUrl } = loadEnvConfig();
  const cache = readCfCache();
  if (!forceCheck && cache.projectVerified && cache.baseUrl === baseUrl) return;

  let projects;
  try {
    projects = JSON.parse(await wranglerAsync(['pages', 'project', 'list', '--json']));
  } catch (err) {
    throw new Error(`Could not reach Cloudflare. Run "npx wrangler login" once, then try again. (${(err.stderr || err.message).trim().split('\n').pop()})`);
  }
  let project = projects.find((p) => (p['Project Name'] || p.name) === projectName);
  if (!project) {
    // --force keeps it a classic Pages project; newer wrangler otherwise tries to create a Worker and fails on a plain folder
    await wranglerAsync(['pages', 'project', 'create', projectName, '--production-branch=main', '--force']);
    projects = JSON.parse(await wranglerAsync(['pages', 'project', 'list', '--json']));
    project = projects.find((p) => (p['Project Name'] || p.name) === projectName);
  }
  const domains = String((project && (project['Project Domains'] || project.domains)) || '');
  const host = new URL(baseUrl).host;
  if (domains && !domains.includes(host)) {
    throw new Error(`Cloudflare project "${projectName}" is served at ${domains}, but MEDIA_BASE_URL is ${baseUrl}. Set MEDIA_BASE_URL in .env.local to the right address and run "npm run media:rebase".`);
  }
  writeCfCache({ projectVerified: true, baseUrl });
}

const AGE_UNITS = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 };

// wrangler only reports age as text such as "3 days ago"; anything unreadable counts as brand new
function parseAgeDays(text) {
  const m = /^(\d+|an?|a few)\s+(second|minute|hour|day|week|month|year)s?\s+ago$/i.exec(String(text || '').trim());
  if (!m) return 0;
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : 1;
  return n * AGE_UNITS[m[2].toLowerCase()];
}

function keepSettings() {
  const { env } = loadEnvConfig();
  return {
    keepCount: Math.max(1, Number(env.CF_KEEP_DEPLOYMENTS || process.env.CF_KEEP_DEPLOYMENTS) || 5),
    keepDays: Math.max(1, Number(env.CF_KEEP_DAYS || process.env.CF_KEEP_DAYS) || 14),
  };
}

// old deployments keep serving retired files at their own URLs, so prune ones that are both old and not recent
async function pruneDeployments() {
  const { projectName } = loadEnvConfig();
  const { keepCount, keepDays } = keepSettings();

  const deployments = JSON.parse(await wranglerAsync(['pages', 'deployment', 'list', `--project-name=${projectName}`, '--json']))
    .map((dep) => ({ id: dep.Id, ageDays: parseAgeDays(dep.Status) }))
    .filter((dep) => dep.id)
    .sort((a, b) => a.ageDays - b.ageDays);

  const doomed = deployments.slice(keepCount).filter((dep) => dep.ageDays > keepDays);
  let removed = 0;
  for (const dep of doomed) {
    try {
      // no --force: cloudflare refuses to delete a deployment that is still live
      await wranglerAsync(['pages', 'deployment', 'delete', dep.id, `--project-name=${projectName}`]);
      removed++;
    } catch (err) {
      console.warn(`[media] kept deployment ${dep.id}: ${(err.stderr || err.message).trim().split('\n').pop()}`);
    }
  }
  return { removed, kept: deployments.length - removed, keepCount, keepDays };
}

// a changed counter or catalogue has to be uploaded even when no audio changed
function deploySnapshot(catalogue) {
  const d = dirs();
  return [
    ...listDeployFiles(d.deploy),
    ...catalogueMasters(catalogue).map((m) => `master:${m.key}:${m.size}`),
    `catalogue:${crypto.createHash('sha256').update(JSON.stringify(catalogue)).digest('hex').slice(0, 24)}`,
    `counter:${hashFile(COUNTER_SOURCE)}`,
    `counter:names:${crypto.createHash('sha256').update(JSON.stringify(counterNames(catalogue))).digest('hex').slice(0, 24)}`,
    // pages secrets only reach the counter on the next deployment
    ...(fs.existsSync(d.telegram) ? [`counter:telegram:${fs.statSync(d.telegram).mtimeMs}`] : []),
  ].sort();
}

// free plan allows 20,000 files per deployment and has no total size cap
const PAGES_FILE_LIMIT = 20000;

function measureSnapshot(snapshot, sizeByKey) {
  const stored = new Set();
  let files = 0;
  let bytes = 0;
  for (const entry of snapshot.filter((e) => !e.startsWith('master:') && !e.startsWith('counter:') && !e.startsWith('catalogue:'))) {
    const idx = entry.lastIndexOf(':');
    stored.add(entry.slice(0, idx));
    files += 1;
    bytes += Number(entry.slice(idx + 1)) || 0;
  }
  // one per sample: its preview and its master (however many parts) are the same sample
  const masters = snapshot.filter((e) => e.startsWith('master:'));
  // masters rebuilt from originals at publish time; ones kept as parts were already counted above
  for (const entry of masters) {
    const [, key, size] = entry.split(':');
    if (stored.has(`m/${key}.0`)) continue;
    const n = Number(size) || sizeByKey.get(key) || 0;
    files += Math.max(1, Math.ceil(n / PART_SIZE));
    bytes += n;
  }
  return { files, bytes, samples: masters.length };
}

// older snapshots recorded masters without their size
function readLastSnapshot(catalogue) {
  const d = dirs();
  if (!fs.existsSync(d.state)) return null;
  const sizeByKey = new Map(catalogueMasters(catalogue).map((m) => [m.key, m.size]));
  return readJson(d.state, [])
    .map((e) => (/^master:[0-9a-f]+$/.test(e) && sizeByKey.has(e.slice(7)) ? `${e}:${sizeByKey.get(e.slice(7))}` : e))
    .sort();
}

function cloudUsage(catalogue) {
  const d = ensureMediaDir();
  const sizeByKey = new Map(catalogueMasters(catalogue).map((m) => [m.key, m.size]));
  const current = deploySnapshot(catalogue);
  const live = readLastSnapshot(catalogue);
  return {
    fileLimit: PAGES_FILE_LIMIT,
    ...keepSettings(),
    live: live ? { ...measureSnapshot(live, sizeByKey), publishedAt: fs.statSync(d.state).mtimeMs } : null,
    afterPublish: measureSnapshot(current, sizeByKey),
    unpublishedChanges: !live || JSON.stringify(current) !== JSON.stringify(live),
  };
}

async function deploy({ catalogue, force = false, onProgress, backgroundPrune = true }) {
  const report = (step) => {
    if (typeof onProgress === 'function') onProgress(step);
  };
  const d = ensureMediaDir();
  const { projectName } = loadEnvConfig();
  const snapshot = deploySnapshot(catalogue);
  const previous = readLastSnapshot(catalogue) || [];

  let message;
  let deployed = false;
  if (!force && JSON.stringify(snapshot) === JSON.stringify(previous)) {
    report('Checking originals...');
    // still catch originals that were deleted or edited since the last upload
    const { problems } = checkSources(catalogue);
    const { recovered, remaining } = problems.length ? await recoverMissingSources(problems) : { recovered: [], remaining: [] };
    if (recovered.length) writeJson(d.state, deploySnapshot(catalogue));
    message = 'Everything is already live on Cloudflare.';
    if (recovered.length) message = `Recovered ${recovered.length} missing master(s) from Cloudflare. ${message}`;
    if (remaining.length) message += ` Warning: ${describeProblems(remaining)}`;
  } else {
    report('Staging media & catalogue...');
    const { staging, recovered } = await buildStaging(catalogue);
    try {
      const runUpload = async (forceCheck) => {
        report(forceCheck ? 'Verifying Cloudflare project...' : 'Preparing Cloudflare deploy...');
        await ensureProject({ forceCheck });
        const db = await ensureCounterDb({ forceCheck });
        writePagesConfig(db);
        report('Uploading to Cloudflare...');
        await wranglerAsync(['pages', 'deploy', 'staging', `--project-name=${projectName}`, '--branch=main', '--commit-dirty=true'], d.root);
      };
      try {
        await runUpload(false);
      } catch (firstErr) {
        // retry once with fresh project/db lookup in case cached ids went stale
        clearCfCache();
        await runUpload(true).catch(() => {
          throw firstErr;
        });
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    writeJson(d.state, recovered.length ? deploySnapshot(catalogue) : snapshot);
    deployed = true;
    message = recovered.length
      ? `Recovered ${recovered.length} missing master(s) from Cloudflare. Published live to Cloudflare.`
      : 'Published live to Cloudflare.';
  }

  if (backgroundPrune) {
    // prune old snapshots asynchronously so publish returns immediately
    pruneDeployments().catch((err) => {
      console.warn(`[media] snapshot cleanup skipped: ${(err.stderr || err.message).split('\n')[0]}`);
    });
  } else {
    try {
      const pruned = await pruneDeployments();
      if (pruned.removed) message += ` Removed ${pruned.removed} old snapshot(s).`;
    } catch (err) {
      console.warn(`[media] snapshot cleanup skipped: ${(err.stderr || err.message).split('\n')[0]}`);
    }
  }
  return { deployed, message };
}

const counterDbName = () => `${loadEnvConfig().projectName}-downloads`;

// the D1 database the download counter writes to, created on first publish and cached locally
async function ensureCounterDb({ forceCheck = false } = {}) {
  const name = counterDbName();
  const cache = readCfCache();
  if (!forceCheck && cache.db && cache.db.name === name && cache.db.id) {
    return cache.db;
  }

  const find = async () => JSON.parse(await wranglerAsync(['d1', 'list', '--json'])).find((db) => db.name === name);
  let db = await find();
  if (!db) {
    await wranglerAsync(['d1', 'create', name]);
    db = await find();
    if (!db) throw new Error(`Created the "${name}" database on Cloudflare but could not find it afterwards.`);
  }
  await wranglerAsync([
    'd1',
    'execute',
    name,
    '--remote',
    '--command',
    'CREATE TABLE IF NOT EXISTS counts (key TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS notify_log (hour TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0)',
  ]);
  const info = { name, id: db.uuid };
  writeCfCache({ db: info });
  return info;
}

// value goes in through stdin so it never shows up in a command line or a file
function setPagesSecret(name, value) {
  const { projectName } = loadEnvConfig();
  execSync(`node "${WRANGLER_BIN}" pages secret put ${name} --project-name=${projectName}`, {
    ...wranglerOptions(PROJECT_ROOT),
    input: value,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// remembers that telegram is set up (never the token), which makes the next publish redeploy the counter
function markTelegramSetUp(chatId) {
  writeJson(dirs().telegram, { chatId, setUpAt: new Date().toISOString() });
}

// pages only reads its config from the folder wrangler runs in, so it lives next to the staging folder
function writePagesConfig(db) {
  const { projectName } = loadEnvConfig();
  const toml = [
    `name = "${projectName}"`,
    'pages_build_output_dir = "staging"',
    'compatibility_date = "2025-09-01"',
    '',
    '[[d1_databases]]',
    'binding = "DB"',
    `database_name = "${db.name}"`,
    `database_id = "${db.id}"`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dirs().root, 'wrangler.toml'), toml);
}

// counts stay off until a publish has uploaded the counter
async function downloadCounts() {
  const live = readJson(dirs().state, []);
  if (!live.some((e) => e.startsWith('counter:'))) return { live: false };

  const out = await wranglerAsync(['d1', 'execute', counterDbName(), '--remote', '--json', '--command', 'SELECT key, n FROM counts']);
  const tracks = {};
  const packs = {};
  for (const { key, n } of JSON.parse(out)[0]?.results || []) {
    const split = key.indexOf(':');
    const kind = key.slice(0, split);
    const id = key.slice(split + 1);
    if (kind === 'p') {
      packs[id] = n;
      continue;
    }
    tracks[id] = tracks[id] || { single: 0, inPack: 0 };
    tracks[id][kind === 't' ? 'single' : 'inPack'] = n;
  }
  return { live: true, tracks, packs };
}

// drops stored parts for masters whose original is found in the compositions folder
function adoptKeptMasters(catalogue) {
  const d = ensureMediaDir();
  const sources = readJson(d.sources, {});
  const result = { adopted: [], kept: [] };
  for (const m of catalogueMasters(catalogue)) {
    if (!hasKeptParts(m.key, m.size)) continue;
    const found = findSource(m.key, m.size);
    if (!found) {
      result.kept.push(m.title);
      continue;
    }
    sources[m.key] = { path: found.path, size: m.size, mtimeMs: found.mtimeMs };
    writeJson(d.sources, sources);
    partUrls(m.key, m.size).forEach((u) => fs.rmSync(path.join(d.deploy, relPathFromUrl(u))));
    result.adopted.push(`${m.title} -> ${found.path}`);
  }
  return result;
}

function readSources() {
  return readJson(dirs().sources, {});
}

const pathKey = (p) => path.resolve(p).toLowerCase();

// files already in the folder when the feature started count as seen; dates can't tell,
// because moving a file into the folder keeps its old creation and modified dates
function readInboxState() {
  const d = dirs();
  let state = readJson(d.inbox, null);
  if (!state) {
    state = { baselineMs: Date.now(), seen: listLoopFiles().map((f) => pathKey(f.path)), dismissed: {} };
    writeJson(d.inbox, state);
  } else if (!Array.isArray(state.seen)) {
    state.seen = listLoopFiles()
      .filter((f) => f.arrivedMs <= state.baselineMs)
      .map((f) => pathKey(f.path));
    writeJson(d.inbox, state);
  }
  return state;
}

function isSeenAtStart(state, filePath) {
  if (!state.seenSet) state.seenSet = new Set(state.seen);
  return state.seenSet.has(pathKey(filePath));
}

function dismissInboxFile(filePath) {
  const d = dirs();
  const state = readInboxState();
  state.dismissed[path.resolve(filePath)] = fs.statSync(filePath).mtimeMs;
  writeJson(d.inbox, state);
}

module.exports = {
  PART_SIZE,
  loadEnvConfig,
  ensureMediaDir,
  hashFile,
  addPreview,
  addCover,
  retireCover,
  addMaster,
  masterKey,
  isLoopPath,
  listLoopFiles,
  retireTracks,
  relPathFromUrl,
  localPreviewFile,
  localCoverFile,
  checkSources,
  recoverMissingSources,
  describeProblems,
  adoptKeptMasters,
  readSources,
  readInboxState,
  isSeenAtStart,
  dismissInboxFile,
  parseAgeDays,
  pruneDeployments,
  cloudUsage,
  downloadCounts,
  ensureProject,
  setPagesSecret,
  markTelegramSetUp,
  deploy,
};
