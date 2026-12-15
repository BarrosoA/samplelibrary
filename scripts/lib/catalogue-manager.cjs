const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const media = require('./media-store.cjs');

const execFileAsync = promisify(execFile);
const EXEC_OPTS = { windowsHide: true };

const PUBLIC_TRACKS_PATH = path.resolve(__dirname, '../../public/tracks.json');
const SRC_TRACKS_PATH = path.resolve(__dirname, '../../src/data/tracks.json');
const IMAGES_DIR = path.resolve(__dirname, '../../public/images');

function loadCatalogue() {
  const content = fs.readFileSync(PUBLIC_TRACKS_PATH, 'utf8');
  return JSON.parse(content);
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// url slug from the pack name, unique among packs (ids and old slugs included)
function uniqueSlug(packs, name, self) {
  const taken = new Set();
  packs.forEach((p) => {
    if (p === self) return;
    taken.add(p.id);
    if (p.slug) taken.add(p.slug);
    (p.oldSlugs || []).forEach((s) => taken.add(s));
  });
  const base = slugify(name) || 'pack';
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}

// keep the url slug in step with the pack name; old slugs stay so shared links keep working
function syncPackSlug(packs, pack) {
  const wanted = slugify(pack.name) || 'pack';
  // a "-2" style suffix added for uniqueness still counts as matching
  if (pack.slug && (pack.slug === wanted || new RegExp(`^${wanted}-\\d+$`).test(pack.slug))) return;
  if (pack.slug) {
    pack.oldSlugs = (pack.oldSlugs || []).filter((s) => s !== pack.slug);
    pack.oldSlugs.push(pack.slug);
  }
  pack.slug = uniqueSlug(packs, pack.name, pack);
  if (pack.oldSlugs) {
    pack.oldSlugs = pack.oldSlugs.filter((s) => s !== pack.slug);
    if (!pack.oldSlugs.length) delete pack.oldSlugs;
  }
}

function saveCatalogue(data) {
  if (data.packs) {
    data.packs.forEach((p) => {
      p.trackCount = p.tracks ? p.tracks.length : 0;
      syncPackSlug(data.packs, p);
    });
  }
  // waveforms on one line each instead of 160
  const formatted = JSON.stringify(data, null, 2).replace(/"peaks": \[[\d,\s]*\]/g, (m) => m.replace(/\s+/g, '').replace(':', ': ')) + '\n';
  fs.writeFileSync(PUBLIC_TRACKS_PATH, formatted, 'utf8');
  fs.writeFileSync(SRC_TRACKS_PATH, formatted, 'utf8');
  return data;
}

function deleteTrack(packId, trackId) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);

  const trackIndex = (pack.tracks || []).findIndex((t) => t.id === trackId);
  if (trackIndex === -1) throw new Error(`track ${trackId} not found in pack ${packId}`);

  const [removedTrack] = pack.tracks.splice(trackIndex, 1);
  media.retireTracks([removedTrack], data);

  saveCatalogue(data);
  return { success: true, removedTrack };
}

function moveTrack(sourcePackId, targetPackId, trackId) {
  const data = loadCatalogue();
  const sourcePack = (data.packs || []).find((p) => p.id === sourcePackId);
  if (!sourcePack) throw new Error(`source pack ${sourcePackId} not found`);

  const targetPack = (data.packs || []).find((p) => p.id === targetPackId);
  if (!targetPack) throw new Error(`target pack ${targetPackId} not found`);

  const trackIndex = (sourcePack.tracks || []).findIndex((t) => t.id === trackId);
  if (trackIndex === -1) throw new Error(`track ${trackId} not found in source pack`);

  const [trackToMove] = sourcePack.tracks.splice(trackIndex, 1);
  if (!targetPack.tracks) targetPack.tracks = [];
  targetPack.tracks.push(trackToMove);

  saveCatalogue(data);
  return { success: true, track: trackToMove, from: sourcePackId, to: targetPackId };
}

function reorderTracks(packId, trackIds) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);

  const currentTracks = pack.tracks || [];
  const trackMap = new Map(currentTracks.map((t) => [t.id, t]));

  const reordered = [];
  trackIds.forEach((id) => {
    if (trackMap.has(id)) {
      reordered.push(trackMap.get(id));
      trackMap.delete(id);
    }
  });

  // append any tracks that were not in trackIds list
  trackMap.forEach((t) => reordered.push(t));

  pack.tracks = reordered;
  saveCatalogue(data);
  return { success: true, tracks: reordered };
}

function reorderPacks(packIds) {
  const data = loadCatalogue();
  const currentPacks = data.packs || [];
  const packMap = new Map(currentPacks.map((p) => [p.id, p]));

  const reordered = [];
  packIds.forEach((id) => {
    if (packMap.has(id)) {
      reordered.push(packMap.get(id));
      packMap.delete(id);
    }
  });

  // append any remaining packs
  packMap.forEach((p) => reordered.push(p));

  data.packs = reordered;
  saveCatalogue(data);
  return { success: true, packs: reordered };
}

function deletePack(packId) {
  const data = loadCatalogue();
  const packIndex = (data.packs || []).findIndex((p) => p.id === packId);
  if (packIndex === -1) throw new Error(`pack ${packId} not found`);

  const [pack] = data.packs.splice(packIndex, 1);
  media.retireTracks(pack.tracks || [], data);

  // delete cover if custom (legacy local file or cloudflare media store)
  if (pack.cover && pack.cover.startsWith('/images/custom-')) {
    const coverFile = path.join(IMAGES_DIR, path.basename(pack.cover));
    if (fs.existsSync(coverFile)) {
      try {
        fs.unlinkSync(coverFile);
      } catch (e) {}
    }
  } else if (pack.cover) {
    media.retireCover(pack.cover, data);
  }

  saveCatalogue(data);
  return { success: true, removedPack: pack };
}

function normalizeKey(str) {
  if (!str) return '-';
  let k = str.trim();
  const note = k[0].toUpperCase();
  let acc = '';
  let rest = k.slice(1);
  if (rest.startsWith('#') || rest.toLowerCase().startsWith('b')) {
    acc = rest[0] === '#' ? '#' : 'b';
    rest = rest.slice(1);
  }
  rest = rest.toLowerCase();
  let mode = '';
  if (rest.includes('min') || rest === 'm') mode = 'm';
  else if (rest.includes('maj')) mode = 'Maj';
  return note + acc + mode;
}

function parseAudioMetadataFromFilename(filename) {
  const nameWithoutExt = filename.replace(/\.[^/.]+$/, '');
  let bpm = null;
  let key = null;

  const bpmMatch = nameWithoutExt.match(/(?:^|[\s_#-])(\d{2,3})\s*(?:bpm)?(?:[\s_#-]|$)/i);
  if (bpmMatch) {
    bpm = parseInt(bpmMatch[1], 10);
  }

  const keyMatch = nameWithoutExt.match(/(?:^|[\s_#-])([A-Ga-g][#b]?(?:min(?:or)?|maj(?:or)?|m)?)(?:[\s_#-]|$)/i);
  if (keyMatch) {
    key = normalizeKey(keyMatch[1]);
  }

  // clean title
  let title = nameWithoutExt
    .replace(/_/g, ' ')
    .replace(/(?:^|\s)\d{2,3}\s*(?:bpm)?(?:\s|$)/gi, ' ')
    .replace(/(?:^|\s)[A-Ga-g][#b]?(?:min(?:or)?|maj(?:or)?|m)?(?:\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!title) title = nameWithoutExt;

  return { title, bpm: bpm || 130, key: key || '-', hasBpm: Boolean(bpm), hasKey: Boolean(key) };
}

async function probeDuration(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { ...EXEC_OPTS, encoding: 'utf8' }
    );
    const sec = parseFloat(stdout.trim());
    return isNaN(sec) ? 10.0 : Math.round(sec * 100) / 100;
  } catch (err) {
    return 10.0;
  }
}

// loudness-normalize preview to -14 LUFS so quiet samples are audible; master WAV left untouched
async function encodePreviewAudio(inputFilePath) {
  const outPath = path.join(os.tmpdir(), `preview-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.opus`);
  try {
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', inputFilePath, '-af', 'loudnorm=I=-14:TP=-1.0:LRA=11', '-c:a', 'libopus', '-b:a', '128k', '-vbr', 'on', outPath],
        EXEC_OPTS
      );
    } catch {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', inputFilePath, '-c:a', 'libopus', '-b:a', '128k', '-vbr', 'on', outPath],
        EXEC_OPTS
      );
    }
    return media.addPreview(outPath);
  } finally {
    fs.rmSync(outPath, { force: true });
  }
}

// video formats supported for pack covers
const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi'];

function isVideoFile(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return VIDEO_EXTENSIONS.includes(ext);
}

// convert video clip to square animated webp for pack cover
async function convertVideoToCoverWebp(inputPath, options = {}) {
  const startTime = Math.max(0, parseFloat(options.startTime) || 0);
  const duration = Math.min(10, Math.max(0.5, parseFloat(options.duration) || 4));
  const fps = Math.min(30, Math.max(10, parseInt(options.fps, 10) || 15));
  const size = Math.min(800, Math.max(240, parseInt(options.size, 10) || 480));
  const quality = Math.min(100, Math.max(40, parseInt(options.quality, 10) || 75));

  const outPath = path.join(os.tmpdir(), `cover-${process.pid}-${Date.now()}.webp`);
  const filter = `crop=min(iw\\,ih):min(iw\\,ih),scale=${size}:${size},fps=${fps}`;

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(startTime),
        '-t',
        String(duration),
        '-i',
        inputPath,
        '-vf',
        filter,
        '-vcodec',
        'libwebp',
        '-lossless',
        '0',
        '-compression_level',
        '4',
        '-q:v',
        String(quality),
        '-loop',
        '0',
        '-an',
        outPath,
      ],
      EXEC_OPTS
    );
    return outPath;
  } catch (err) {
    if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true });
    throw new Error(`failed to convert video cover: ${err.message}`);
  }
}

const PEAK_COUNT = 100;

// waveform for the player: PEAK_COUNT bar heights from 0 to 100, loudest bar = 100.
// average loudness (RMS) per bar follows the music's shape; single peaks made it spiky
async function computePeaks(audioPath) {
  try {
    // mono 16-bit at a low rate is plenty for bar heights and keeps a long file to a few MB
    const { stdout: raw } = await execFileAsync(
      'ffmpeg',
      ['-v', 'error', '-i', audioPath, '-ac', '1', '-ar', '4000', '-f', 's16le', '-'],
      { ...EXEC_OPTS, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }
    );
    const samples = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
    if (samples.length === 0) return null;

    const levels = [];
    const size = samples.length / PEAK_COUNT;
    for (let i = 0; i < PEAK_COUNT; i++) {
      const from = Math.floor(i * size);
      const to = Math.max(from + 1, Math.floor((i + 1) * size));
      let sum = 0;
      for (let j = from; j < to; j++) sum += samples[j] * samples[j];
      levels.push(Math.sqrt(sum / (to - from)));
    }
    const loudest = Math.max(...levels) || 1;
    // the curve lifts quiet passages so they stay visible next to loud ones
    return levels.map((l) => Math.round(Math.pow(l / loudest, 0.6) * 100));
  } catch (err) {
    console.warn(`[peaks] skipped ${path.basename(audioPath)}: ${err.message.split('\n')[0]}`);
    return null;
  }
}

async function buildTrack({ id, audioPath, originalName, sourcePath }) {
  const meta = parseAudioMetadataFromFilename(originalName);
  const [duration, peaks, previewUrl] = await Promise.all([
    probeDuration(audioPath),
    computePeaks(audioPath),
    encodePreviewAudio(audioPath),
  ]);
  return {
    id,
    title: meta.title,
    bpm: meta.bpm,
    key: meta.key,
    instrument: 'Master Sample',
    duration,
    peaks,
    previewUrl,
    master: media.addMaster(audioPath, originalName, sourcePath),
    format: (path.extname(originalName).replace('.', '') || 'WAV').toUpperCase(),
  };
}

function resolveLoopFile(filePath) {
  if (!media.isLoopPath(filePath) || !fs.existsSync(filePath)) {
    throw new Error('That file is not a loop in your Compositions folder');
  }
  return path.resolve(filePath);
}

function listInbox() {
  const { compositionsDir } = media.loadEnvConfig();
  if (!compositionsDir) return { enabled: false, items: [] };

  const state = media.readInboxState();
  const data = loadCatalogue();
  const tracksByKey = new Map();
  (data.packs || []).forEach((p) =>
    (p.tracks || []).forEach((t) => {
      const key = media.masterKey(t.master);
      if (!key) return;
      if (!tracksByKey.has(key)) tracksByKey.set(key, []);
      tracksByKey.get(key).push({ id: t.id, title: t.title, packId: p.id, packName: p.name, size: t.master.size });
    })
  );
  const sourceByPath = new Map(
    Object.entries(media.readSources()).map(([key, s]) => [path.resolve(s.path).toLowerCase(), { key, ...s }])
  );
  const librarySizes = new Set([...tracksByKey.values()].flat().map((t) => t.size));

  const items = [];
  for (const f of media.listLoopFiles()) {
    if (media.isSeenAtStart(state, f.path)) continue;
    if (state.dismissed[f.path] === f.mtimeMs) continue;
    const src = sourceByPath.get(f.path.toLowerCase());
    if (src && src.size === f.size && src.mtimeMs === f.mtimeMs && tracksByKey.has(src.key)) continue;

    const name = path.basename(f.path);
    const meta = parseAudioMetadataFromFilename(name);
    // still being exported if it was touched in the last few seconds
    const writing = Date.now() - f.arrivedMs < 8000;
    const warnings = [];
    if (!meta.hasBpm) warnings.push('No BPM in filename, it will be saved as 130');
    if (!meta.hasKey) warnings.push('No key in filename');
    const tag = path.basename(name, path.extname(name)).match(/@[\w.]+/);
    if (tag && tag[0].toLowerCase() !== '@noluvmusic') warnings.push(`Tag is spelled "${tag[0]}"`);

    const updates = src && tracksByKey.has(src.key) ? tracksByKey.get(src.key) : null;
    if (!updates && !writing && librarySizes.has(f.size)) {
      const same = tracksByKey.get(media.hashFile(f.path));
      if (same) warnings.push(`Exact same file is already in the library as "${same[0].title}" (${same[0].packName})`);
    }

    items.push({
      path: f.path,
      name,
      folder: path.relative(compositionsDir, path.dirname(f.path)),
      size: f.size,
      mtimeMs: f.arrivedMs,
      title: meta.title,
      bpm: meta.bpm,
      key: meta.key,
      warnings,
      writing,
      updates,
    });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { enabled: true, items };
}

async function addTrackFromFile(packId, filePath) {
  const source = resolveLoopFile(filePath);
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);
  if (!pack.tracks) pack.tracks = [];

  const track = await buildTrack({
    id: `${pack.id.replace(/^pack-/, '')}-${pack.tracks.length + 1}-${Date.now().toString().slice(-3)}`,
    audioPath: source,
    originalName: path.basename(source),
    sourcePath: source,
  });
  pack.tracks.push(track);
  saveCatalogue(data);
  return { success: true, track, pack };
}

// swaps in a re-exported version of a loop that is already in the library, keeping its place and id
async function updateTrackFromFile(filePath) {
  const source = resolveLoopFile(filePath);
  const entry = Object.entries(media.readSources()).find(([, s]) => path.resolve(s.path).toLowerCase() === source.toLowerCase());
  if (!entry) throw new Error('No library sample uses this file');
  const oldKey = entry[0];

  const data = loadCatalogue();
  const targets = (data.packs || []).flatMap((p) => (p.tracks || []).filter((t) => media.masterKey(t.master) === oldKey));
  if (targets.length === 0) throw new Error('No library sample uses this file');

  const [previewUrl, duration, peaks] = await Promise.all([
    encodePreviewAudio(source),
    probeDuration(source),
    computePeaks(source),
  ]);
  const master = media.addMaster(source, path.basename(source), source);
  const before = targets.map((t) => ({ ...t }));
  targets.forEach((t) => Object.assign(t, { previewUrl, master, duration, peaks }));
  saveCatalogue(data);
  media.retireTracks(before, data);
  return { success: true, updated: targets.map((t) => t.title) };
}

function dismissInbox(filePath) {
  media.dismissInboxFile(resolveLoopFile(filePath));
  return { success: true };
}

async function importPackFromStaging({ folderPath, packName, description }) {
  if (!fs.existsSync(folderPath)) {
    throw new Error(`staging folder ${folderPath} does not exist`);
  }

  const slug = slugify(packName) || `pack-${Date.now()}`;

  const files = fs.readdirSync(folderPath);

  // find cover image
  const imageExtensions = ['.png', '.jpg', '.jpeg', '.webp'];
  const coverFile = files.find((f) =>
    imageExtensions.includes(path.extname(f).toLowerCase())
  );

  let coverPath = '/images/pack-cover.jpg';
  if (coverFile) {
    const ext = path.extname(coverFile).toLowerCase();
    coverPath = media.addCover(path.join(folderPath, coverFile), ext);
  } else {
    // fallback check for video cover in folder
    const videoCoverFile = files.find((f) => isVideoFile(f));
    if (videoCoverFile) {
      const converted = await convertVideoToCoverWebp(path.join(folderPath, videoCoverFile), { duration: 4, fps: 15 });
      try {
        coverPath = media.addCover(converted, '.webp');
      } finally {
        if (fs.existsSync(converted)) fs.rmSync(converted, { force: true });
      }
    }
  }

  // find audio files
  const audioExtensions = ['.wav', '.mp3', '.flac', '.aiff', '.m4a', '.opus'];
  const audioFiles = files
    .filter((f) => audioExtensions.includes(path.extname(f).toLowerCase()))
    .sort();

  if (audioFiles.length === 0) {
    throw new Error(`no audio files found in ${folderPath}`);
  }

  const tracks = [];
  for (let index = 0; index < audioFiles.length; index++) {
    const file = audioFiles[index];
    tracks.push(
      await buildTrack({
        id: `${slug}-${index + 1}`,
        audioPath: path.join(folderPath, file),
        originalName: file,
        sourcePath: path.join(folderPath, file),
      })
    );
  }

  const newPack = {
    id: `pack-${slug}`,
    name: packName.toUpperCase(),
    cover: coverPath,
    trackCount: tracks.length,
    description: description ? description.trim() : '',
    format: 'WAV',
    license: 'Royalty-Free',
    tracks,
  };

  const data = loadCatalogue();
  data.packs = data.packs || [];
  data.packs.unshift(newPack);
  saveCatalogue(data);

  return { success: true, pack: newPack };
}

function updatePack(packId, updates = {}) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);

  if (typeof updates.name === 'string') {
    const trimmed = updates.name.trim();
    if (trimmed) pack.name = trimmed;
  }
  if (typeof updates.description === 'string') {
    pack.description = updates.description.trim();
  }

  saveCatalogue(data);
  return { success: true, pack };
}

function updateTrack(packId, trackId, updates = {}) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);
  const track = (pack.tracks || []).find((t) => t.id === trackId);
  if (!track) throw new Error(`sample ${trackId} not found`);

  if (typeof updates.title === 'string') {
    const trimmed = updates.title.trim();
    if (trimmed) track.title = trimmed;
  }

  if (updates.bpm !== undefined) {
    const bpm = Number(updates.bpm);
    if (!Number.isInteger(bpm) || bpm < 20 || bpm > 999) throw new Error('BPM must be a whole number between 20 and 999');
    track.bpm = bpm;
  }

  if (typeof updates.key === 'string') {
    track.key = updates.key.trim() || '-';
  }

  saveCatalogue(data);
  return { success: true, track };
}

function createBlankPack({ name = 'UNTITLED PACK' } = {}) {
  const data = loadCatalogue();
  data.packs = data.packs || [];

  const baseSlug = slugify(name) || 'pack';
  const idSlug = `${baseSlug}-${Date.now().toString().slice(-4)}`;

  const newPack = {
    id: `pack-${idSlug}`,
    name: name.toUpperCase(),
    cover: '/images/pack-cover.jpg',
    trackCount: 0,
    description: '',
    format: 'WAV',
    license: 'Royalty-Free',
    tracks: [],
  };

  data.packs.unshift(newPack);
  saveCatalogue(data);
  return { success: true, pack: newPack };
}

async function updatePackCover(packId, tempFilePath, originalFilename, options = {}) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);

  const rawExt = (path.extname(originalFilename || '') || '').toLowerCase();
  const isVideo = isVideoFile(originalFilename || tempFilePath);

  let finalTempPath = tempFilePath;
  let finalExt = isVideo ? '.webp' : (rawExt || '.png');
  let convertedTempPath = null;

  if (isVideo) {
    convertedTempPath = await convertVideoToCoverWebp(tempFilePath, options);
    finalTempPath = convertedTempPath;
  }

  let newCoverUrl;
  try {
    newCoverUrl = media.addCover(finalTempPath, finalExt);
  } finally {
    if (convertedTempPath && fs.existsSync(convertedTempPath)) {
      try {
        fs.rmSync(convertedTempPath, { force: true });
      } catch (e) {}
    }
  }

  const previousCover = pack.cover;
  pack.cover = newCoverUrl;
  saveCatalogue(data);

  // remove previous custom cover if present
  if (previousCover && previousCover !== newCoverUrl) {
    if (previousCover.startsWith('/images/custom-')) {
      const oldCoverFile = path.join(IMAGES_DIR, path.basename(previousCover));
      if (fs.existsSync(oldCoverFile)) {
        try {
          fs.unlinkSync(oldCoverFile);
        } catch (e) {}
      }
    } else {
      media.retireCover(previousCover, data);
    }
  }

  return { success: true, cover: pack.cover, pack };
}

async function addTracksToPack(packId, files) {
  const data = loadCatalogue();
  const pack = (data.packs || []).find((p) => p.id === packId);
  if (!pack) throw new Error(`pack ${packId} not found`);

  if (!pack.tracks) pack.tracks = [];

  const addedTracks = [];
  for (const file of files) {
    const originalName = file.originalFilename || path.basename(file.filepath || file.path);
    const trackIndex = pack.tracks.length + 1;
    const newTrack = await buildTrack({
      id: `${pack.id.replace(/^pack-/, '')}-${trackIndex}-${Date.now().toString().slice(-3)}`,
      audioPath: file.filepath || file.path,
      originalName,
    });
    pack.tracks.push(newTrack);
    addedTracks.push(newTrack);
  }

  saveCatalogue(data);
  return { success: true, tracks: addedTracks, pack };
}

// publishes media, covers, and tracks.json directly to Cloudflare Pages without git/vercel
async function publishToLive({ onProgress } = {}) {
  try {
    const mediaResult = await media.deploy({ catalogue: loadCatalogue(), onProgress });
    return { success: true, message: mediaResult.message };
  } catch (err) {
    console.error('[Publish Error]:', err.message);
    return { success: false, error: err.message };
  }
}

async function publishToGit({ onProgress } = {}) {
  try {
    const projectRoot = path.resolve(__dirname, '../..');
    const git = (...args) => execFileAsync('git', args, { cwd: projectRoot, encoding: 'utf8', ...EXEC_OPTS });

    const mediaResult = await media.deploy({ catalogue: loadCatalogue(), onProgress });

    if (typeof onProgress === 'function') onProgress('Pushing catalogue to GitHub...');
    await git('add', 'public/tracks.json', 'src/data/tracks.json', 'public/images');
    const { stdout: staged } = await git('diff', '--cached', '--name-only');
    if (!staged.trim()) {
      return { success: true, message: `${mediaResult.message} Catalogue already up to date on GitHub.` };
    }

    const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    await git('commit', '-m', `update catalogue [studio manager] ${timestamp}`);
    const { stdout: branchOut } = await git('rev-parse', '--abbrev-ref', 'HEAD');
    const currentBranch = branchOut.trim() || 'main';
    await git('push', 'origin', currentBranch);

    return {
      success: true,
      message: `${mediaResult.message} Catalogue pushed to GitHub.`,
    };
  } catch (err) {
    console.error('[Git Publish Error]:', err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  loadCatalogue,
  saveCatalogue,
  deleteTrack,
  moveTrack,
  reorderTracks,
  reorderPacks,
  deletePack,
  updatePack,
  updateTrack,
  createBlankPack,
  updatePackCover,
  addTracksToPack,
  importPackFromStaging,
  listInbox,
  addTrackFromFile,
  updateTrackFromFile,
  dismissInbox,
  resolveLoopFile,
  parseAudioMetadataFromFilename,
  probeDuration,
  computePeaks,
  encodePreviewAudio,
  convertVideoToCoverWebp,
  isVideoFile,
  publishToLive,
  publishToGit,
};


