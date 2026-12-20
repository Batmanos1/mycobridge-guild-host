'use strict';

// ---- images ----
// Each picture's ref carries the addresses of its small preview, its large copy and (when it can be found without
// fetching anything) its animated GIF, so mods 1.0.5+ download pictures straight from Discord and the GIF sites and
// the bot handles no picture bytes. The mod can be set to ask the bot instead (or falls back to it when a download
// fails), and the bot is still needed for KLIPY GIFs that must be converted (WebP or video to GIF).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { parseUrl, onSite, readCapped, shared, sweep } = require('./util');

const IMAGE_MAX_BYTES = 160000;
// The full-size viewer's copy (up to 960x640); its base64 stays well under the mod's 2.6 MB message limit.
const LARGE_IMAGE_MAX_BYTES = 1500000;
const IMAGE_CACHE_MS = 10 * 60 * 1000;
const imageHostOk = (host) => host === 'cdn.discordapp.com' || host.endsWith('.discordapp.net');
// message id -> { channel, urls, anims }: the pictures of recent messages, so the mod asks by number, never by URL.
const imageUrls = new Map();
const imageCache = new Map();
// Pictures kept in memory, in bytes (a large copy can be 1.5 MB, so a count alone isn't enough).
const IMAGE_CACHE_BYTES = 6 * 1024 * 1024;

// The first bytes of every GIF file.
const isGif = (data) => data.length > 6 && data.toString('latin1', 0, 4) === 'GIF8';

// Largest picture the mod is given. A tiny GIF can claim a huge canvas or frame in its header, and mods 1.0.2 to
// 1.0.8 make room for that size before checking it (enough to crash the game), so such GIFs are never passed on.
const MAX_SIDE = 4096;
const MAX_PIXELS = MAX_SIDE * MAX_SIDE;
const sizeOk = (w, h) => w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS;

// Whether a GIF's canvas and every frame in it are a safe size. Reads only the GIF's block headers, never pixels.
function gifSizeOk(buf) {
  if (!isGif(buf) || buf.length < 13) return false;
  if (!sizeOk(buf.readUInt16LE(6), buf.readUInt16LE(8))) return false;
  let p = 13;
  if (buf[10] & 0x80) p += 3 << ((buf[10] & 7) + 1);
  const skipBlocks = () => {
    while (p < buf.length && buf[p] !== 0) p += buf[p] + 1;
    p += 1;
  };
  while (p < buf.length) {
    const block = buf[p];
    if (block === 0x3b) break;
    if (block === 0x21) {
      p += 2;
      skipBlocks();
    } else if (block === 0x2c) {
      if (p + 10 > buf.length) break;
      if (!sizeOk(buf.readUInt16LE(p + 5), buf.readUInt16LE(p + 7))) return false;
      const packed = buf[p + 9];
      p += 10;
      if (packed & 0x80) p += 3 << ((packed & 7) + 1);
      p += 1;
      skipBlocks();
    } else {
      break; // damaged: the mod stops reading here too
    }
  }
  return true;
}

// large = the bigger copy the mod's full-size viewer asks for.
function previewUrl(raw, large = false) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !imageHostOk(u.hostname)) return '';
    if (u.hostname === 'cdn.discordapp.com') u.hostname = 'media.discordapp.net';
    u.searchParams.set('format', 'png');
    u.searchParams.set('width', large ? '960' : '240');
    u.searchParams.set('height', large ? '640' : '160');
    return u.href;
  } catch {
    return '';
  }
}

async function fetchImage(url, hostOk = imageHostOk, max = IMAGE_MAX_BYTES) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!hostOk(new URL(res.url).hostname)) throw new Error('unexpected host');
  if (!/^image\/(png|jpeg|gif)/.test(res.headers.get('content-type') || '')) throw new Error('unsupported type');
  return readCapped(res, max);
}

// Remembers a message's pictures (at most 400 messages are kept, the oldest go first).
function rememberImages(msgId, entry) {
  imageUrls.set(msgId, entry);
  if (imageUrls.size > 400) imageUrls.delete(imageUrls.keys().next().value);
}

const knownImages = (msgId) => imageUrls.get(msgId);

async function imageBytes(raw, large = false) {
  const cacheKey = large ? `large:${raw}` : raw;
  const hit = imageCache.get(cacheKey);
  if (hit && Date.now() - hit.at < IMAGE_CACHE_MS) return hit.bytes;
  const preview = previewUrl(raw, large);
  if (!preview) throw new Error('image host not allowed');
  return shared(`img:${cacheKey}`, async () => {
    let bytes;
    try {
      bytes = await fetchImage(preview, imageHostOk, large ? LARGE_IMAGE_MAX_BYTES : IMAGE_MAX_BYTES);
    } catch {
      // Too big or not resizable: the normal small copy.
      bytes = large ? await imageBytes(raw) : await fetchImage(raw);
    }
    if (isGif(bytes) && !gifSizeOk(bytes)) throw new Error('GIF too big');
    imageCache.set(cacheKey, { at: Date.now(), bytes });
    trimCache(imageCache, 40, IMAGE_CACHE_BYTES);
    return bytes;
  });
}

// ---- animated GIFs ----
// The preview above is always a still PNG. When the mod asks for animation (its animateGifs setting), the real GIF
// is sent instead, if there is one and it is small enough; otherwise the still preview is used as before.
// GIF sites (Tenor, Giphy, KLIPY) only give Discord a video and a still picture, so the GIF's own address is worked
// out from the video's address, or read from the site's page. Only these sites are ever contacted.
const ANIMATED_MAX_BYTES = 1800000;
const GIF_SITES = ['tenor.com', 'giphy.com', 'klipy.com'];
const gifSiteOk = (host) => GIF_SITES.some((site) => onSite(host, site));
const gifHostOk = (host) => imageHostOk(host) || gifSiteOk(host);
const animCache = new Map();
const ANIM_CACHE_BYTES = 8 * 1024 * 1024;

// Drops the oldest entries until at most maxCount are left and their bytes add up to at most maxBytes.
function trimCache(map, maxCount, maxBytes) {
  let total = 0;
  for (const v of map.values()) total += v.bytes?.length ?? 0;
  while (map.size > 1 && (map.size > maxCount || total > maxBytes)) {
    const [oldest, v] = map.entries().next().value;
    total -= v.bytes?.length ?? 0;
    map.delete(oldest);
  }
}

// How a picture could be animated: { url } for a GIF Discord holds itself, or { video, page } for a GIF site's link.
function gifSource(img, embed) {
  if (embed?.data?.type === 'gifv') {
    return { video: embed.video?.url || '', page: embed.url || '', still: embed.thumbnail?.url || '' };
  }
  if (!img) return null;
  const gif = String(img.contentType || '').startsWith('image/gif') || /\.gif$/i.test(parseUrl(img.url)?.pathname || '');
  if (!gif) return null;
  // Discord's own copy: the attachment itself, or for a linked .gif its media proxy (which serves the original file).
  const direct = parseUrl(img.url);
  const url = direct && imageHostOk(direct.hostname) ? direct.href : img.proxyURL;
  const checked = parseUrl(url);
  return checked && imageHostOk(checked.hostname) ? { url: checked.href } : null;
}

// The GIF a gif-site page links to (its og:image / twitter:image tags), read from at most 600 KB of the page.
async function gifFromPage(page) {
  const u = parseUrl(page);
  if (!u || !gifSiteOk(u.hostname)) return '';
  const res = await fetch(u.href, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Sporax-MycoBridge; +https://discord.com)' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok || !gifSiteOk(new URL(res.url).hostname)) return '';
  const html = (await readCapped(res, 600000)).toString('utf8');
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (!/(property|name)=["'](og:image|twitter:image)(:url)?["']/i.test(tag)) continue;
    const content = (tag.match(/content=["']([^"']+)["']/i) || [])[1];
    const gif = parseUrl(String(content || '').replace(/&amp;/g, '&'));
    if (gif && gifSiteOk(gif.hostname) && /\.gif$/i.test(gif.pathname)) return gif.href;
  }
  return '';
}

// The GIF addresses that can be worked out without fetching anything: Discord's own GIF, or Tenor's and Giphy's
// GIF next to their video. Sent to the mod, which tries them itself. KLIPY needs the bot (see findAnimated).
function directGifs(source) {
  if (!source) return [];
  if (source.url) return [source.url];
  const out = [];
  const video = parseUrl(source.video);
  if (video && onSite(video.hostname, 'tenor.com')) {
    // Tenor: .../<id>AAAPo/<name>.mp4 is the video; AAAAM is a small GIF of it and AAAAC the full one.
    const m = video.pathname.match(/^\/([A-Za-z0-9_-]+?)AAAPo\/([^/]+)\.mp4$/);
    if (m) out.push(`https://media.tenor.com/${m[1]}AAAAM/${m[2]}.gif`, `https://media.tenor.com/${m[1]}AAAAC/${m[2]}.gif`);
  }
  if (video && onSite(video.hostname, 'giphy.com')) {
    // Giphy: .../giphy.mp4 sits next to 200w.gif (small) and giphy.gif (full).
    const base = `${video.origin}${video.pathname.replace(/\/[^/]+$/, '')}`;
    out.push(`${base}/200w.gif`, `${base}/giphy.gif`);
  }
  return out;
}

async function gifCandidates(source) {
  const out = directGifs(source);
  if (!out.length && source.page) {
    const gif = await gifFromPage(source.page).catch(() => '');
    if (gif) out.push(gif);
  }
  return out;
}

// KLIPY (Discord's GIF picker) gives Discord an animated WebP as the GIF's picture. The mod plays GIFs only, so that
// WebP is turned into a small GIF here. Needs the optional "sharp" package; without it the still picture is shown.
let sharp = null;
try {
  sharp = require('sharp');
} catch {
  console.log('[images] "sharp" is not installed: KLIPY GIFs will show as still pictures (npm install sharp)');
}

async function webpAsGif(still) {
  const u = parseUrl(still);
  if (!sharp || !u || !gifSiteOk(u.hostname) || !/\.webp$/i.test(u.pathname)) return null;
  const res = await fetch(u.href, { signal: AbortSignal.timeout(8000) });
  if (!res.ok || !gifSiteOk(new URL(res.url).hostname)) return null;
  if (!/^image\/webp/.test(res.headers.get('content-type') || '')) return null;
  const webp = await readCapped(res, 4 * ANIMATED_MAX_BYTES);
  const load = () => sharp(webp, { animated: true, limitInputPixels: 4096 * 4096 });
  // Some KLIPY GIFs only have a still WebP: that is no animation, so let the video be tried instead.
  const meta = await load().metadata();
  if (!(meta.pages > 1)) return null;
  for (const width of [240, 160]) {
    const gif = await load()
      .resize({ width, height: Math.round(width * 2 / 3), fit: 'inside', withoutEnlargement: true })
      .gif()
      .toBuffer();
    if (gif.length <= ANIMATED_MAX_BYTES) return gif;
  }
  return null;
}

// Other KLIPY GIFs only exist as a video (an .mp4 next to a still picture). With the optional "ffmpeg-static"
// package the video's first few seconds are turned into a small GIF here. Without it, KLIPY's own short preview GIF
// (a few frames) is used.
let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
  // In the desktop app the code is packed in app.asar, but programs can't run from inside it: ffmpeg is kept
  // unpacked next to it (app.asar.unpacked), and is run from there.
  if (ffmpegPath) ffmpegPath = ffmpegPath.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
} catch {
  console.log('[images] "ffmpeg-static" is not installed: some KLIPY GIFs will only show a short preview (npm install ffmpeg-static)');
}
const VIDEO_MAX_BYTES = 12 * 1024 * 1024;
let videoJobs = 0;

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.stdout.on('data', (d) => {
      size += d.length;
      if (size > 4 * ANIMATED_MAX_BYTES) proc.kill('SIGKILL');
      else chunks.push(d);
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error('ffmpeg failed'));
    });
  });
}

// A KLIPY video's own address, also when Discord gives it through its media proxy (.../external/<key>/https/static.klipy.com/...).
function klipyVideo(raw) {
  let u = parseUrl(raw);
  if (u && u.hostname.endsWith('.discordapp.net')) {
    const m = u.pathname.match(/^\/external\/[^/]+\/https\/(.+)$/);
    u = m ? parseUrl(`https://${m[1]}`) : null;
  }
  return u && onSite(u.hostname, 'klipy.com') && /\.mp4$/i.test(u.pathname) ? u : null;
}

async function videoAsGif(video) {
  const u = klipyVideo(video);
  if (!ffmpegPath || !u) return null;
  if (videoJobs >= 2) return null; // at most two conversions at once; the preview GIF is used meanwhile
  videoJobs += 1;
  const file = path.join(os.tmpdir(), `sporax-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`);
  try {
    const res = await fetch(u.href, { signal: AbortSignal.timeout(10000) });
    if (!res.ok || !gifSiteOk(new URL(res.url).hostname)) return null;
    fs.writeFileSync(file, await readCapped(res, VIDEO_MAX_BYTES));
    for (const [width, fps] of [[240, 12], [200, 10], [160, 8]]) {
      const gif = await runFfmpeg([
        '-loglevel', 'error', '-t', '6', '-i', file,
        '-vf', `fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`,
        '-loop', '0', '-f', 'gif', 'pipe:1',
      ], 20000);
      if (gif.length > 6 && gif.length <= ANIMATED_MAX_BYTES) return gif;
    }
    return null;
  } finally {
    videoJobs -= 1;
    fs.rm(file, { force: true }, () => {});
  }
}

// KLIPY keeps a short preview GIF (a few frames) next to the video.
async function klipyPreviewGif(video) {
  const u = klipyVideo(video);
  if (!u) return null;
  const data = await fetchImage(u.href.replace(/\.mp4(\?.*)?$/i, '.gif'), gifSiteOk, ANIMATED_MAX_BYTES);
  return isGif(data) ? data : null;
}

// Tries every way to get the animated GIF, in order: the GIF itself, KLIPY's WebP, its video, its short preview.
async function findAnimated(source) {
  for (const url of await gifCandidates(source)) {
    try {
      const data = await fetchImage(url, gifHostOk, ANIMATED_MAX_BYTES);
      if (isGif(data)) return data;
    } catch {
      // too large or missing: try the next one
    }
  }
  let found = null;
  if (source.still) found = await webpAsGif(source.still).catch(() => null);
  if (!found && source.video) found = await videoAsGif(source.video).catch(() => null);
  if (!found && source.video) found = await klipyPreviewGif(source.video).catch(() => null);
  return found;
}

async function animatedBytes(source) {
  const key = JSON.stringify(source);
  const hit = animCache.get(key);
  if (hit && Date.now() - hit.at < IMAGE_CACHE_MS) {
    if (!hit.bytes) throw new Error('no animated version');
    return hit.bytes;
  }
  const bytes = await shared(`anim:${key}`, async () => {
    let found = await findAnimated(source);
    if (found && !gifSizeOk(found)) found = null;
    // Failures are remembered too, so a GIF that can't be had isn't looked up again on every scroll.
    animCache.set(key, { at: Date.now(), bytes: found });
    // At most 20 GIFs, and at most 8 MB of them, are kept; the oldest go first.
    trimCache(animCache, 20, ANIM_CACHE_BYTES);
    return found;
  });
  if (!bytes) throw new Error('no animated version');
  return bytes;
}

// Drops cached pictures too old to be used again.
function sweepImages(now) {
  sweep(imageCache, now, IMAGE_CACHE_MS);
  sweep(animCache, now, IMAGE_CACHE_MS);
}

module.exports = {
  previewUrl, gifSource, directGifs, gifSizeOk, sizeOk, rememberImages, knownImages, imageBytes, animatedBytes, sweepImages,
};
