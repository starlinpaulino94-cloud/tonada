'use strict';
// Tonada: buscador, reproductor y biblioteca personal. Sin dependencias de npm.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || process.env.TONADA_PORT) || 5177;
// Modo nube (TONADA_CLOUD=1): corre en un servidor, nunca hay acceso libre y todo pide la clave.
const CLOUD = process.env.TONADA_CLOUD === '1';
const WIN = process.platform === 'win32';
const BIN = path.join(ROOT, 'bin');
const DATA = process.env.TONADA_DATA || path.join(ROOT, 'data');
const THUMBS = path.join(DATA, 'thumbs');
const PUBLIC = path.join(ROOT, 'public');
const YTDLP = path.join(BIN, WIN ? 'yt-dlp.exe' : 'yt-dlp');
const CONFIG_FILE = path.join(DATA, 'config.json');
const LIBRARY_FILE = path.join(DATA, 'library.json');
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_ACTIVE = 2;

fs.mkdirSync(THUMBS, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });

// ---------- configuración y biblioteca ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

const cfg = readJson(CONFIG_FILE, {});
if (!/^\d{6}$/.test(cfg.pin || '')) cfg.pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
if (!cfg.secret) cfg.secret = crypto.randomBytes(24).toString('hex');
if (CLOUD) cfg.mediaDir = path.join(DATA, 'media');
else if (!cfg.mediaDir) cfg.mediaDir = path.join(os.homedir(), 'Music', 'Tonada');
writeJson(CONFIG_FILE, cfg);
if (CLOUD) {
  // La clave sale de una variable de entorno (no se guarda en disco) y debe ser larga: aquí cualquiera en internet puede intentarla.
  const envPin = String(process.env.TONADA_PIN || '');
  if (envPin.length < 8) { console.error('Falta TONADA_PIN (mínimo 8 caracteres) para el modo nube.'); process.exit(1); }
  cfg.pin = envPin;
}
const DIRS = { audio: path.join(cfg.mediaDir, 'Audio'), video: path.join(cfg.mediaDir, 'Video') };
fs.mkdirSync(DIRS.audio, { recursive: true });
fs.mkdirSync(DIRS.video, { recursive: true });

let library = readJson(LIBRARY_FILE, []);
if (!Array.isArray(library)) library = [];
const saveLibrary = () => writeJson(LIBRARY_FILE, library);
const itemPath = (it) => path.join(DIRS[it.kind], it.file);
function listLibrary() {
  const before = library.length;
  library = library.filter((it) => DIRS[it.kind] && fs.existsSync(itemPath(it)));
  if (library.length !== before) saveLibrary();
  return library;
}

// ---------- motor (yt-dlp / ffmpeg) ----------
const engine = { ytdlp: false, version: null, ffmpeg: false, ffmpegDir: null, jsRuntimes: false, checkedAt: 0 };

function run(file, args, { timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    } catch (e) { return resolve({ code: -1, out: '', err: String(e.message || e) }); }
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } };
    const timer = setTimeout(() => { killTree(child); err += '\nERROR: tiempo de espera agotado'; finish(-2); }, timeout);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += String(e.message || e); finish(-1); });
    child.on('close', (code) => finish(code));
  });
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (WIN) {
    // El .exe de yt-dlp lanza un proceso hijo; hay que cerrar el árbol entero.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else child.kill('SIGTERM');
}

async function detectEngine() {
  engine.checkedAt = Date.now();
  engine.ytdlp = false; engine.version = null;
  if (fs.existsSync(YTDLP)) {
    const v = await run(YTDLP, ['--version'], { timeout: 30000 });
    if (v.code === 0) {
      engine.ytdlp = true; engine.version = v.out.trim();
      const h = await run(YTDLP, ['--help'], { timeout: 30000 });
      engine.jsRuntimes = h.out.includes('--js-runtimes');
    }
  }
  engine.ffmpeg = false; engine.ffmpegDir = null;
  if (fs.existsSync(path.join(BIN, WIN ? 'ffmpeg.exe' : 'ffmpeg'))) { engine.ffmpeg = true; engine.ffmpegDir = BIN; }
  else if ((await run('ffmpeg', ['-version'], { timeout: 15000 })).code === 0) engine.ffmpeg = true;
}
const COOKIES = path.join(DATA, 'cookies.txt');
if (CLOUD && process.env.TONADA_COOKIES) {
  try { fs.writeFileSync(COOKIES, Buffer.from(process.env.TONADA_COOKIES, 'base64').toString('utf8'), { mode: 0o600 }); } catch {}
}
function ytArgs(extra) {
  const a = ['--no-warnings', '--encoding', 'utf-8'];
  if (CLOUD && fs.existsSync(COOKIES)) a.push('--cookies', COOKIES);
  if (engine.jsRuntimes) a.push('--js-runtimes', 'node');
  if (engine.ffmpegDir) a.push('--ffmpeg-location', engine.ffmpegDir);
  return a.concat(extra);
}
function ytError(err) {
  const lines = String(err || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const e = lines.reverse().find((l) => l.startsWith('ERROR:'));
  return (e ? e.replace(/^ERROR:\s*/, '') : lines[0] || 'Error desconocido').slice(0, 300);
}
const watchUrl = (id) => 'https://www.youtube.com/watch?v=' + id;

// ---------- búsqueda ----------
const meta = new Map(); // id -> { title, channel, duration }
function parseVideoId(q) {
  const m = /(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(q);
  return m && /^https?:\/\//i.test(q.trim()) ? m[1] : null;
}
function toResult(e) {
  if (!e || !ID_RE.test(e.id || '')) return null;
  const r = {
    id: e.id,
    title: String(e.title || 'Sin título'),
    channel: String(e.channel || e.uploader || ''),
    duration: Number.isFinite(e.duration) ? Math.round(e.duration) : null,
    live: e.live_status === 'is_live' || e.is_live === true,
  };
  meta.set(r.id, { title: r.title, channel: r.channel, duration: r.duration });
  return r;
}
const PL_RE = /^[A-Za-z0-9_-]{10,64}$/;
function parsePlaylistId(q) {
  if (!/^https?:\/\//i.test(q.trim()) || parseVideoId(q)) return null;
  const m = /[?&]list=([A-Za-z0-9_-]{10,64})(?![A-Za-z0-9_-])/.exec(q);
  return m ? m[1] : null;
}
function toPlaylist(e) {
  if (!e || !PL_RE.test(e.id || '') || /^https?:\/\/(?!www\.youtube\.com\/playlist)/.test(e.url || '')) return null;
  const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails.filter((t) => t && /^https:\/\/i\.ytimg\.com\//.test(t.url || '')) : [];
  return {
    id: e.id,
    title: String(e.title || 'Lista de reproducción'),
    channel: String(e.channel || e.uploader || ''),
    count: Number.isFinite(e.playlist_count) ? e.playlist_count : null,
    thumb: thumbs.length ? thumbs[thumbs.length - 1].url : null,
  };
}
async function ytJson(args, timeout = 60000) {
  const r = await run(YTDLP, ytArgs(['--dump-single-json', '--skip-download', ...args]), { timeout });
  if (r.code !== 0) throw new Error(ytError(r.err));
  try { return JSON.parse(r.out); } catch { throw new Error('Respuesta no válida del motor de búsqueda'); }
}
async function search(q) {
  const vid = parseVideoId(q);
  if (vid) return { results: [toResult(await ytJson(['--no-playlist', watchUrl(vid)]))].filter(Boolean), playlists: [] };
  const plId = parsePlaylistId(q);
  if (plId) return { results: [], playlists: [], open: plId };
  // Videos y listas se buscan a la vez, como hace YouTube; si una de las dos falla se muestra la otra.
  const [v, p] = await Promise.allSettled([
    ytJson(['--flat-playlist', 'ytsearch20:' + q]),
    // sp=EgIQAw%3D%3D es el filtro "Listas de reproducción" de la búsqueda de YouTube
    ytJson(['--flat-playlist', '--playlist-end', '8', 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q) + '&sp=EgIQAw%253D%253D']),
  ]);
  if (v.status === 'rejected' && p.status === 'rejected') throw v.reason;
  return {
    results: v.status === 'fulfilled' ? (v.value.entries || []).map(toResult).filter(Boolean) : [],
    playlists: p.status === 'fulfilled' ? (p.value.entries || []).map(toPlaylist).filter(Boolean) : [],
  };
}
const playlistCache = new Map(); // id -> { at, promise }
function playlistInfo(id) {
  const hit = playlistCache.get(id);
  if (hit && Date.now() - hit.at < 10 * 60000) return hit.promise;
  const promise = ytJson(['--flat-playlist', '--playlist-end', '200', 'https://www.youtube.com/playlist?list=' + id], 90000).then((d) => ({
    id,
    title: String(d.title || 'Lista de reproducción'),
    channel: String(d.channel || d.uploader || ''),
    count: Number.isFinite(d.playlist_count) ? d.playlist_count : null,
    items: (d.entries || []).map(toResult).filter((r) => r && !/^\[(private|deleted) video\]$/i.test(r.title)),
  }));
  promise.catch(() => playlistCache.delete(id));
  playlistCache.set(id, { at: Date.now(), promise });
  return promise;
}

// ---------- inicio: contenido por categoría ----------
const FEEDS = {
  'Música': 'música éxitos del momento',
  'Bachata': 'bachata éxitos',
  'Merengue': 'merengue éxitos',
  'Salsa': 'salsa éxitos',
  'Reguetón': 'reguetón éxitos',
  'Baladas': 'baladas románticas en español',
  'Rock': 'rock en español éxitos',
  'Instrumental': 'música instrumental relajante',
  'Lofi': 'lofi hip hop música para relajarse',
  'Música cristiana': 'música cristiana alabanza y adoración',
};
const MIX = ['Música', 'Bachata', 'Merengue', 'Salsa', 'Reguetón', 'Baladas', 'Música cristiana'];
const PLAYLIST_FILTER = '&sp=EgIQAw%253D%253D';
const feedCache = new Map(); // categoría -> { at, promise }
const keepVideo = (r) => r && !r.live && !(r.duration != null && r.duration < 60); // sin directos ni shorts
const playlistSearch = (q, n) => ytJson(['--flat-playlist', '--playlist-end', String(n),
  'https://www.youtube.com/results?search_query=' + encodeURIComponent(q) + PLAYLIST_FILTER]);
async function buildFeed(c) {
  if (c === 'Todo') {
    const settled = await Promise.allSettled([
      ...MIX.map((k) => ytJson(['--flat-playlist', 'ytsearch6:' + FEEDS[k]])),
      playlistSearch(FEEDS['Música'], 4),
    ]);
    const lists = settled.slice(0, MIX.length).map((s) => (s.status === 'fulfilled' ? (s.value.entries || []).map(toResult).filter(keepVideo) : []));
    const pls = settled[MIX.length].status === 'fulfilled' ? (settled[MIX.length].value.entries || []).map(toPlaylist).filter(Boolean) : [];
    const seen = new Set(), results = [];
    for (let i = 0; i < 6; i++) for (const l of lists) { const r = l[i]; if (r && !seen.has(r.id)) { seen.add(r.id); results.push(r); } }
    if (!results.length) throw settled.find((s) => s.status === 'rejected').reason;
    return { results, playlists: pls.slice(0, 3) };
  }
  const [v, p] = await Promise.allSettled([ytJson(['--flat-playlist', 'ytsearch24:' + FEEDS[c]]), playlistSearch(FEEDS[c], 4)]);
  if (v.status === 'rejected') throw v.reason;
  return {
    results: (v.value.entries || []).map(toResult).filter(keepVideo),
    playlists: p.status === 'fulfilled' ? (p.value.entries || []).map(toPlaylist).filter(Boolean).slice(0, 3) : [],
  };
}
function feed(c) {
  const hit = feedCache.get(c);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.promise;
  const promise = buildFeed(c);
  promise.catch(() => feedCache.delete(c));
  feedCache.set(c, { at: Date.now(), promise });
  return promise;
}

// ---------- reproducción en línea (proxy con soporte de Range) ----------
const streamCache = new Map(); // "id:kind" -> { at, promise }
function resolveStream(id, kind) {
  const key = id + ':' + kind;
  const hit = streamCache.get(key);
  if (hit && Date.now() - hit.at < 20 * 60000) return hit.promise;
  const fmt = kind === 'audio'
    ? 'bestaudio[ext=m4a][protocol^=http]/bestaudio[protocol^=http]/best[protocol^=http]'
    : 'best[ext=mp4][protocol^=http]/best[protocol^=http]';
  const promise = run(YTDLP, ytArgs(['--dump-json', '--no-playlist', '-f', fmt, watchUrl(id)]), { timeout: 60000 }).then((r) => {
    if (r.code !== 0) throw new Error(ytError(r.err));
    const info = JSON.parse(r.out);
    if (!info.url || !/^https?:/.test(info.url)) throw new Error('Formato no disponible para reproducir en línea');
    return { url: info.url, headers: info.http_headers || {} };
  });
  promise.catch(() => streamCache.delete(key));
  streamCache.set(key, { at: Date.now(), promise });
  return promise;
}
// En la nube YouTube rechaza (403) la lectura directa desde IPs de servidores, pero yt-dlp sí logra bajar el archivo:
// se prepara en una caché temporal y se sirve desde ahí (con Range, para poder adelantar y retroceder).
const CACHE = path.join(DATA, 'cache');
const cacheJobs = new Map(); // "id.kind" -> Promise<ruta>
const CACHE_MAX_BYTES = 1.5 * 1024 * 1024 * 1024, CACHE_MAX_AGE = 12 * 3600 * 1000;
function cacheFile(id, kind) {
  const re = new RegExp('^' + id.replace(/[-]/g, '\\-') + '\\.' + kind + '\\.[a-z0-9]+$');
  try { return fs.readdirSync(CACHE).find((f) => re.test(f) && !/\.(part|ytdl|temp)$/.test(f)) || null; } catch { return null; }
}
function sweepCache() {
  try {
    const files = fs.readdirSync(CACHE).map((f) => { const p = path.join(CACHE, f); const st = fs.statSync(p); return { p, t: st.mtimeMs, n: st.size }; }).sort((a, b) => a.t - b.t);
    let total = files.reduce((a, f) => a + f.n, 0);
    for (const f of files) {
      if (total > CACHE_MAX_BYTES || Date.now() - f.t > CACHE_MAX_AGE) { try { fs.unlinkSync(f.p); total -= f.n; } catch {} }
    }
  } catch {}
}
function cachedStream(id, kind) {
  fs.mkdirSync(CACHE, { recursive: true });
  const have = cacheFile(id, kind);
  if (have) { const p = path.join(CACHE, have); const now = new Date(); try { fs.utimesSync(p, now, now); } catch {} return Promise.resolve(p); }
  const key = id + '.' + kind;
  if (cacheJobs.has(key)) return cacheJobs.get(key);
  const fmt = kind === 'audio'
    ? ['-f', 'bestaudio[ext=m4a]/bestaudio/best']
    : (engine.ffmpeg ? ['-f', 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[height<=720]/b', '--merge-output-format', 'mp4'] : ['-f', 'b[height<=720][ext=mp4]/b[ext=mp4]/b']);
  const p = run(YTDLP, ytArgs(['--no-playlist', '--no-part', '-o', path.join(CACHE, id + '.' + kind + '.%(ext)s'), ...fmt, watchUrl(id)]), { timeout: 240000 })
    .then((r) => {
      const f = cacheFile(id, kind);
      if (r.code !== 0 || !f) throw new Error(ytError(r.err));
      sweepCache();
      return path.join(CACHE, f);
    });
  p.then(() => cacheJobs.delete(key), () => cacheJobs.delete(key));
  cacheJobs.set(key, p);
  return p;
}
function proxyStream(req, res, info, key, url = info.url, hops = 0) {
  const headers = { ...info.headers };
  if (req.headers.range) headers.Range = req.headers.range;
  const lib = url.startsWith('https:') ? https : http;
  const up = lib.get(url, { headers }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 5) {
      r.resume();
      return proxyStream(req, res, info, key, new URL(r.headers.location, url).href, hops + 1);
    }
    if (r.statusCode >= 400) {
      r.resume(); streamCache.delete(key);
      return json(res, 502, { error: 'El origen rechazó la reproducción (' + r.statusCode + ')' });
    }
    const out = { 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    for (const h of ['content-type', 'content-length', 'content-range']) if (r.headers[h]) out[h] = r.headers[h];
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'No se pudo conectar con el origen' }); else res.destroy(); });
  res.on('close', () => up.destroy());
}

// ---------- descargas ----------
const jobs = [];
let jobSeq = 1;
function cleanTitle(t) {
  const s = String(t || '').replace(/[<>:"/\\|?*%\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return s.slice(0, 100).trim();
}
function formatArgs(kind, quality) {
  if (kind === 'audio') {
    if (quality === 'mp3' && engine.ffmpeg) {
      return ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0', '--embed-metadata', '--embed-thumbnail'];
    }
    return ['-f', 'bestaudio[ext=m4a]/bestaudio/best'].concat(engine.ffmpeg ? ['--embed-metadata'] : []);
  }
  const h = [360, 480, 720, 1080].includes(Number(quality)) ? Number(quality) : 720;
  if (engine.ffmpeg) {
    return ['-f', `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]/b`, '--merge-output-format', 'mp4', '--embed-metadata'];
  }
  return ['-f', `b[ext=mp4][height<=${h}]/b[ext=mp4]/b`];
}
const JUNK_EXT = new Set(['.part', '.ytdl', '.jpg', '.jpeg', '.png', '.webp', '.tmp', '.temp']);
function findOutput(dir, base) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const hits = names.filter((n) => n.startsWith(base + '.') && !JUNK_EXT.has(path.extname(n).toLowerCase()) && !/\.f\d+\.\w+$/.test(n));
  if (!hits.length) return null;
  hits.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return hits[0];
}
function cleanupPartials(dir, base) {
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith(base + '.') && (/\.(part|ytdl)$/.test(n) || /\.part-Frag\d+/.test(n) || /\.f\d+\.\w+$/.test(n))) {
        fs.unlink(path.join(dir, n), () => {});
      }
    }
  } catch { /* nada que limpiar */ }
}
function saveThumb(id) {
  const dest = path.join(THUMBS, id + '.jpg');
  if (fs.existsSync(dest)) return;
  https.get(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, (r) => {
    if (r.statusCode !== 200) return r.resume();
    const tmp = dest + '.tmp';
    const w = fs.createWriteStream(tmp);
    r.pipe(w);
    w.on('finish', () => fs.rename(tmp, dest, () => {}));
    w.on('error', () => {});
  }).on('error', () => {});
}
function publicJob(j) {
  return { id: j.id, ytId: j.ytId, kind: j.kind, quality: j.quality, title: j.title, channel: j.channel,
    status: j.status, percent: j.percent, speed: j.speed, eta: j.eta, error: j.error, key: j.key };
}
function pump() {
  let active = jobs.filter((j) => j.status === 'running').length;
  for (const j of jobs) {
    if (active >= MAX_ACTIVE) break;
    if (j.status === 'queued') { startJob(j); active++; }
  }
  const finished = jobs.filter((j) => !['queued', 'running'].includes(j.status));
  while (finished.length > 30) jobs.splice(jobs.indexOf(finished.shift()), 1);
}
function startJob(j) {
  j.status = 'running';
  const dir = DIRS[j.kind];
  const args = ytArgs([
    '--no-playlist', '--newline', '--no-mtime',
    '--progress-template', 'download:TONADA|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
    ...formatArgs(j.kind, j.quality),
    '-o', path.join(dir, j.base + '.%(ext)s'),
    watchUrl(j.ytId),
  ].filter(Boolean));
  let errText = '', buf = '';
  let child;
  try {
    child = spawn(YTDLP, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
  } catch (e) { j.status = 'error'; j.error = String(e.message || e); return pump(); }
  j.child = child;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\r?\n|\r/); buf = lines.pop();
    for (const raw of lines) {
      const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
      if (!line.startsWith('TONADA|')) continue;
      const [, pct, speed, eta] = line.split('|');
      const p = parseFloat(pct);
      if (Number.isFinite(p)) j.percent = Math.max(0, Math.min(100, p));
      j.speed = /\d/.test(speed || '') ? speed.trim() : '';
      j.eta = /\d/.test(eta || '') ? eta.trim() : '';
    }
  });
  child.stderr.on('data', (d) => { errText = (errText + d).slice(-4000); });
  child.on('error', (e) => { errText += String(e.message || e); });
  child.on('close', (code) => {
    j.child = null;
    if (j.status === 'canceled') { cleanupPartials(dir, j.base); return pump(); }
    const file = code === 0 ? findOutput(dir, j.base) : null;
    if (!file) {
      j.status = 'error';
      j.error = code === 0 ? 'La descarga terminó pero no se encontró el archivo' : ytError(errText);
      cleanupPartials(dir, j.base);
      return pump();
    }
    let size = 0;
    try { size = fs.statSync(path.join(dir, file)).size; } catch { /* se queda en 0 */ }
    let it = library.find((x) => x.kind === j.kind && x.file === file);
    if (!it) {
      it = { key: crypto.randomBytes(8).toString('hex'), ytId: j.ytId, kind: j.kind, title: j.title, channel: j.channel,
        duration: j.duration, file, size, addedAt: Date.now() };
      library.unshift(it);
    } else { it.size = size; }
    saveLibrary();
    saveThumb(j.ytId);
    j.status = 'done'; j.percent = 100; j.key = it.key; j.speed = ''; j.eta = '';
    pump();
  });
}
function addJob({ id, kind, quality, title, channel, duration }) {
  const m = meta.get(id) || {};
  const t = cleanTitle(m.title || title) || id;
  const dup = jobs.find((j) => j.ytId === id && j.kind === kind && ['queued', 'running'].includes(j.status));
  if (dup) return dup;
  const j = {
    id: jobSeq++, ytId: id, kind, quality: kind === 'audio' ? (quality === 'mp3' ? 'mp3' : 'm4a') : (Number(quality) || 720),
    title: String(m.title || title || id).slice(0, 200), channel: String(m.channel || channel || '').slice(0, 120),
    duration: Number.isFinite(m.duration) ? m.duration : (Number.isFinite(duration) ? duration : null),
    base: `${t} [${id}]`, status: 'queued', percent: 0, speed: '', eta: '', error: null, key: null, child: null,
  };
  jobs.push(j);
  pump();
  return j;
}

// ---------- utilidades HTTP ----------
function json(res, code, obj, extra) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...extra });
  res.end(b);
}
function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Cuerpo demasiado grande')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('JSON no válido')); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.js': 'text/javascript; charset=utf-8' };
const PUBLIC_ASSETS = new Set(['/manifest.webmanifest', '/sw.js', '/icon.svg', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']);
function mediaType(it) {
  const ext = path.extname(it.file).toLowerCase();
  if (ext === '.webm') return it.kind === 'audio' ? 'audio/webm' : 'video/webm';
  return MIME[ext] || 'application/octet-stream';
}
function sendFile(req, res, file, type, downloadName, cache = 'private, max-age=3600') {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return json(res, 404, { error: 'No encontrado' });
    const size = st.size;
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
    if (downloadName) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
    let start = 0, end = size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2]) && size > 0) {
      if (m[1] === '') start = Math.max(0, size - Number(m[2]));
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      code = 206; headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = size > 0 ? end - start + 1 : 0;
    res.writeHead(code, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();
    const s = fs.createReadStream(file, { start, end });
    s.on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    s.pipe(res);
  });
}

// ---------- acceso: en el PC es libre; desde otros dispositivos pide PIN ----------
function lanIps() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
  }
  return ips;
}
// Direcciones para el teléfono: primero las del Wi-Fi/Ethernet real, al final las de adaptadores virtuales (WSL, VMware, VPN…).
const VIRTUAL_RE = /vethernet|virtualbox|vmware|vbox|hyper-v|wsl|docker|bluetooth|tailscale|zerotier|vpn|loopback/i;
function lanAddrs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) out.push({ name, url: `http://${n.address}:${PORT}`, virtual: VIRTUAL_RE.test(name) });
  }
  return out.sort((a, b) => Number(a.virtual) - Number(b.virtual));
}
const isLoopback = (req) => !CLOUD && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function hostAllowed(req) {
  if (CLOUD) return true; // detrás del proxy del servidor; la protección es la clave
  let h = String(req.headers.host || '').toLowerCase();
  h = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  const name = os.hostname().toLowerCase();
  return ['localhost', '127.0.0.1', '[::1]', name, name + '.local', ...lanIps()].includes(h);
}
const authToken = () => crypto.createHmac('sha256', cfg.secret).update(cfg.pin).digest('hex');
function hasCookie(req) {
  const m = /(?:^|;\s*)tonada=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return false;
  return crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(authToken()));
}
const attempts = new Map(); // ip -> { n, until }
let globalTries = { n: 0, until: 0 };
function clientIp(req) {
  if (CLOUD) { const f = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean); if (f.length) return f[f.length - 1]; }
  return req.socket.remoteAddress || '?';
}
function loginAllowed(ip) {
  if (CLOUD) { // tope global además del de cada IP, por si prueban desde muchas
    if (Date.now() > globalTries.until) globalTries = { n: 0, until: Date.now() + 10 * 60000 };
    if (++globalTries.n > 60) return false;
  }
  const a = attempts.get(ip);
  if (!a || Date.now() > a.until) { attempts.set(ip, { n: 1, until: Date.now() + 10 * 60000 }); return true; }
  a.n++;
  return a.n <= 8;
}
const LOGIN_HTML = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tonada</title><meta name="theme-color" content="#0f0f0f"><link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="apple-touch-icon" href="/icon-180.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Tonada"><style>body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;background:#101418;color:#eef2f5;font:16px system-ui,sans-serif}
form{width:min(320px,86vw);display:grid;gap:14px;text-align:center}h1{margin:0;font-size:28px}p{margin:0;color:#93a1ad;font-size:14px}
input{font:inherit;font-size:28px;letter-spacing:.3em;text-align:center;padding:12px;border-radius:12px;border:1px solid #27323c;background:#182028;color:inherit}
button{font:inherit;font-weight:600;padding:13px;border:0;border-radius:12px;background:#ff6b5e;color:#1a0d0b}#e{color:#ff9d94;min-height:1.2em}</style>
<form id="f"><h1>Tonada</h1><p>Escribe el PIN que aparece en la app del PC (botón del teléfono).</p>
<input id="p" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="PIN" autofocus><button>Entrar</button><p id="e" role="alert"></p></form>
<script>f.onsubmit=async(ev)=>{ev.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:p.value})});
if(r.ok)location.reload();else{const d=await r.json().catch(()=>({}));e.textContent=d.error||'PIN incorrecto';p.select();}};</script></html>`;

// ---------- rutas ----------
async function handle(req, res) {
  if (!hostAllowed(req)) return json(res, 403, { error: 'Host no permitido' });
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  const local = isLoopback(req);
  const method = req.method;
  if (p.startsWith('/api/')) await enginePromise; // los primeros segundos, mientras se detecta yt-dlp/ffmpeg
  const isWrite = method === 'POST' || method === 'DELETE';
  if (isWrite && !/^application\/json/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'Se esperaba JSON' });

  if (p === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    if (!loginAllowed(ip)) return json(res, 429, { error: 'Demasiados intentos. Espera unos minutos.' });
    const body = await readBody(req);
    const pin = String(body.pin || '');
    const ok = pin.length === cfg.pin.length && crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(cfg.pin));
    if (!ok) return json(res, 401, { error: 'PIN incorrecto' });
    attempts.delete(ip);
    return json(res, 200, { ok: true }, { 'Set-Cookie': `tonada=${authToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${CLOUD ? '; Secure' : ''}` });
  }
  // Archivos de la app que el teléfono pide sin sesión (instalación, íconos): no contienen nada privado.
  if ((method === 'GET' || method === 'HEAD') && PUBLIC_ASSETS.has(p)) {
    return sendFile(req, res, path.join(PUBLIC, p.slice(1)), MIME[path.extname(p)], null, p === '/sw.js' || p === '/manifest.webmanifest' ? 'no-cache' : 'private, max-age=86400');
  }
  if (!local && !hasCookie(req)) {
    if (method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(CLOUD ? LOGIN_HTML.replace('Escribe el PIN que aparece en la app del PC (botón del teléfono).', 'Escribe tu clave de acceso.').replace('inputmode="numeric" autocomplete="one-time-code" maxlength="6"', 'type="password" autocomplete="current-password" maxlength="64"').replace('letter-spacing:.3em', 'letter-spacing:.1em').replace('aria-label="PIN"', 'aria-label="Clave de acceso"').replace('<input id="p"', '<input type="text" name="username" value="tonada" autocomplete="username" tabindex="-1" aria-hidden="true" style="position:absolute;opacity:0;pointer-events:none;height:0;padding:0;border:0"><input name="password" id="p"') : LOGIN_HTML);
    }
    return json(res, 401, { error: 'Hace falta el PIN' });
  }

  if (method === 'GET' || method === 'HEAD') {
    if (p === '/' || p === '/index.html') return sendFile(req, res, path.join(PUBLIC, 'index.html'), MIME['.html'], null, 'no-cache');

    if (p === '/api/status') {
      if ((!engine.ytdlp || !engine.ffmpeg) && Date.now() - engine.checkedAt > 5000) await detectEngine();
      return json(res, 200, {
        ytdlp: engine.ytdlp, version: engine.version, ffmpeg: engine.ffmpeg, local,
        folder: local ? cfg.mediaDir : null, engineFile: local ? YTDLP : null,
        phone: local ? { pin: cfg.pin, urls: lanAddrs().map((a) => a.url), addrs: lanAddrs() } : null,
      });
    }
    if (p === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 300);
      if (!q) return json(res, 400, { error: 'Escribe algo para buscar' });
      if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
      try { return json(res, 200, await search(q)); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (p === '/api/feed') {
      const c = url.searchParams.get('c') || 'Todo';
      if (c !== 'Todo' && !Object.prototype.hasOwnProperty.call(FEEDS, c)) return json(res, 400, { error: 'Categoría no válida' });
      if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
      try { return json(res, 200, await feed(c)); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (p === '/api/playlist') {
      const id = url.searchParams.get('id') || '';
      if (!PL_RE.test(id)) return json(res, 400, { error: 'Lista no válida' });
      if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
      try { return json(res, 200, await playlistInfo(id)); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (p === '/api/library') return json(res, 200, { items: listLibrary().map(({ file, ...rest }) => ({ ...rest, ext: path.extname(file).slice(1) })) });
    if (p === '/api/jobs') return json(res, 200, { jobs: jobs.map(publicJob).reverse() });

    if (p === '/api/stream') {
      const id = url.searchParams.get('id') || '';
      const kind = url.searchParams.get('kind') === 'audio' ? 'audio' : 'video';
      if (!ID_RE.test(id)) return json(res, 400, { error: 'Identificador no válido' });
      if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
      if (CLOUD) {
        try {
          const f = await cachedStream(id, kind);
          if (res.destroyed) return;
          return sendFile(req, res, f, MIME[path.extname(f).toLowerCase()] || (kind === 'audio' ? 'audio/mp4' : 'video/mp4'), null, 'private, max-age=3600');
        } catch (e) { return json(res, 502, { error: e.message }); }
      }
      try {
        const info = await resolveStream(id, kind);
        if (res.destroyed) return;
        return proxyStream(req, res, info, id + ':' + kind);
      } catch (e) { return json(res, 502, { error: e.message }); }
    }
    let m = /^\/thumb\/([A-Za-z0-9_-]{11})$/.exec(p);
    if (m) {
      const f = path.join(THUMBS, m[1] + '.jpg');
      if (fs.existsSync(f)) return sendFile(req, res, f, MIME['.jpg'], null, 'private, max-age=604800');
      res.writeHead(302, { Location: `https://i.ytimg.com/vi/${m[1]}/mqdefault.jpg`, 'Cache-Control': 'private, max-age=3600' });
      return res.end();
    }
    m = /^\/media\/([a-f0-9]{16})$/.exec(p);
    if (m) {
      const it = library.find((x) => x.key === m[1]);
      if (!it) return json(res, 404, { error: 'No encontrado' });
      // Al guardar en el teléfono el archivo lleva solo el título (sin el " [código de YouTube]" que usa Tonada por dentro).
      const friendly = it.file.replace(/ \[[A-Za-z0-9_-]{11}\](\.[^.]+)$/, '$1');
      return sendFile(req, res, itemPath(it), mediaType(it), url.searchParams.get('dl') ? friendly : null);
    }
    return json(res, 404, { error: 'No encontrado' });
  }

  if (method === 'POST' && p === '/api/download') {
    const body = await readBody(req);
    if (!ID_RE.test(body.id || '')) return json(res, 400, { error: 'Identificador no válido' });
    if (!['audio', 'video'].includes(body.kind)) return json(res, 400, { error: 'Tipo no válido' });
    if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
    return json(res, 200, { job: publicJob(addJob(body)) });
  }
  if (method === 'POST' && p === '/api/quit') {
    if (!local) return json(res, 403, { error: 'Solo se puede cerrar desde el PC donde corre Tonada' });
    json(res, 200, { ok: true });
    setTimeout(shutdown, 200);
    return;
  }
  if (method === 'POST' && p === '/api/reveal') {
    if (!local || !WIN) return json(res, 403, { error: 'Solo disponible en el PC donde corre Tonada' });
    const body = await readBody(req);
    let target = cfg.mediaDir, select = false;
    if (body.key) {
      const it = library.find((x) => x.key === body.key);
      if (!it) return json(res, 404, { error: 'No encontrado' });
      target = itemPath(it); select = true;
    }
    const child = spawn('explorer.exe', [select ? `/select,"${target}"` : `"${target}"`],
      { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return json(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/download-many') {
    const body = await readBody(req, 65536);
    if (!['audio', 'video'].includes(body.kind)) return json(res, 400, { error: 'Tipo no válido' });
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) return json(res, 400, { error: 'Lista de descargas no válida' });
    if (!engine.ytdlp) return json(res, 503, { error: 'Falta el motor de descargas (yt-dlp)' });
    let added = 0; const ids = [];
    for (const it of body.items) {
      if (!it || !ID_RE.test(it.id || '')) continue;
      ids.push(addJob({ id: it.id, kind: body.kind, quality: body.quality, title: it.title, channel: it.channel, duration: it.duration }).id);
      added++;
    }
    return json(res, 200, { added, ids });
  }
  if (method === 'POST' && p === '/api/jobs/cancel-all') {
    let n = 0;
    for (const j of jobs) {
      if (j.status === 'queued') { j.status = 'canceled'; n++; }
      else if (j.status === 'running') { j.status = 'canceled'; killTree(j.child); n++; }
    }
    pump();
    return json(res, 200, { canceled: n });
  }
  let m = /^\/api\/jobs\/(\d+)\/cancel$/.exec(p);
  if (method === 'POST' && m) {
    const j = jobs.find((x) => x.id === Number(m[1]));
    if (!j) return json(res, 404, { error: 'No encontrado' });
    if (j.status === 'queued') j.status = 'canceled';
    else if (j.status === 'running') { j.status = 'canceled'; killTree(j.child); }
    pump();
    return json(res, 200, { ok: true });
  }
  m = /^\/api\/library\/([a-f0-9]{16})$/.exec(p);
  if (method === 'DELETE' && m) {
    const it = library.find((x) => x.key === m[1]);
    if (!it) return json(res, 404, { error: 'No encontrado' });
    try { fs.unlinkSync(itemPath(it)); } catch (e) { if (e.code !== 'ENOENT') return json(res, 500, { error: 'No se pudo borrar el archivo (¿está en uso?)' }); }
    library = library.filter((x) => x !== it);
    saveLibrary();
    if (!library.some((x) => x.ytId === it.ytId)) fs.unlink(path.join(THUMBS, it.ytId + '.jpg'), () => {});
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'No encontrado' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.destroy();
  });
});
function appBrowser() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const rel = ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe'];
  for (const r of rel) for (const root of roots) { const f = path.join(root, r); if (fs.existsSync(f)) return f; }
  return null;
}
function openBrowser(u) {
  if (process.argv.includes('--no-open') || !WIN) return;
  const exe = process.argv.includes('--app') ? appBrowser() : null;
  if (exe) {
    // Ventana propia, sin barra de direcciones, con su propio perfil para que no se mezcle con tu navegador.
    spawn(exe, ['--app=' + u, '--user-data-dir=' + path.join(DATA, 'app-profile'), '--window-size=1100,820',
      '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' }).unref();
  } else spawn('cmd', ['/c', 'start', '', u], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Tonada ya está abierta en http://localhost:${PORT}`);
    openBrowser(`http://localhost:${PORT}`);
    setTimeout(() => process.exit(0), 500);
  } else { console.error(e); process.exit(1); }
});
function shutdown() {
  for (const j of jobs) if (j.status === 'running') { j.status = 'canceled'; killTree(j.child); }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// YouTube cambia seguido: en la nube se actualiza yt-dlp en cada arranque (si falla, se sigue con el que hay).
const enginePromise = (async () => {
  if (CLOUD && fs.existsSync(YTDLP)) await run(YTDLP, ['-U'], { timeout: 90000 });
  await detectEngine();
})();
{
  server.listen(PORT, CLOUD ? '::' : '0.0.0.0', async () => {
    openBrowser(`http://localhost:${PORT}`);
    await enginePromise;
    console.log('');
    console.log('  Tonada está lista.');
    console.log(CLOUD ? `  Modo nube, puerto ${PORT}` : `  En este PC:      http://localhost:${PORT}`);
    if (!CLOUD) for (const a of lanAddrs()) console.log(`  En el teléfono:  ${a.url}   (PIN ${cfg.pin})${a.virtual ? '  [adaptador virtual]' : ''}`);
    console.log(`  Tu música:       ${cfg.mediaDir}`);
    if (!engine.ytdlp) console.log(`  AVISO: falta el motor de descargas. Coloca yt-dlp en: ${YTDLP}`);
    else console.log(`  Motor:           yt-dlp ${engine.version}${engine.ffmpeg ? ' + ffmpeg' : ' (sin ffmpeg: solo M4A y video estándar)'}`);
    if (!CLOUD) console.log('  Para salir, usa el botón de apagado de la app o cierra esta ventana.');
    console.log('');
  });
}
