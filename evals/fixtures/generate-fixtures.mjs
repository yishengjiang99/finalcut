#!/usr/bin/env node
// Deterministic eval fixtures. Commit this generator; the encoded media stays in
// evals/fixtures/cache/ (gitignored). Re-run writes the cache when the version changes.
//
// clip3 is 24s 1280x720:
//   0–8s        440 Hz tone + SMPTE bars
//   8–14.014s   silence AND black
//   14–24s      880 Hz tone + SMPTE bars shifted 40° in hue
// The two tones differ so a correct join has one audio/scene cut near 8s, and the
// second half is not a copy of the first. Hue keeps the second half "bars" while
// giving scene detection a real cut.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectSilence, drawtextFilter, ffmpeg, ffprobe, findFont, luminanceMask, readFrame } from '../media.mjs';

export const FIXTURE_VERSION = 4;
export const SILENCE = Object.freeze({ start: 8, end: 14.014 });
export const TITLE = Object.freeze({
  text: 'KEEP TITLE',
  x: 36,
  y: 40,
  fontsize: 48,
  color: 'white',
});
export const TITLE_OUTSIDE = Object.freeze({ x: 420, y: 180, w: 180, h: 140 });
export const TITLE_FRAME = Object.freeze({ width: 640, height: 360, seconds: 2 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(HERE, 'cache');

function bboxFromMask(frame, threshold) {
  const { width, height, rgb } = frame;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const L = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
      if (L < threshold) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const pad = 4;
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  return {
    x,
    y,
    w: Math.min(width - x, maxX - minX + 1 + pad * 2),
    h: Math.min(height - y, maxY - minY + 1 + pad * 2),
  };
}

async function writeClip3(file) {
  const filter = [
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '[3:a][4:a][5:a]concat=n=3:v=0:a=1[a]',
  ].join(';');
  await ffmpeg([
    '-y',
    '-f', 'lavfi', '-i', 'smptebars=size=1280x720:rate=25:duration=8',
    '-f', 'lavfi', '-i', 'color=c=black:size=1280x720:rate=25:duration=6.014',
    '-f', 'lavfi', '-i', 'smptebars=size=1280x720:rate=25:duration=10,hue=h=40',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000:duration=6.014',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=10',
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-t', '24',
    file,
  ]);
}

async function writeSolid(file, lavfi) {
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', lavfi,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-shortest',
    file,
  ]);
}

async function writeStill(file) {
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=0x3366cc:size=1280x720:duration=0.04:rate=25',
    '-frames:v', '1',
    file,
  ]);
}

async function writePhoto(file, color) {
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=1280x720:duration=0.04:rate=25`,
    '-frames:v', '1',
    file,
  ]);
}

// The batch-4 text photo: red words baked into a still on a dark blue ground,
// for the recolor_text task (change the colour of text already in a photo).
// The glyph bbox is measured from the rendered file by ink-colour distance
// (the background is dark, so a luminance mask cannot separate glyphs from it).
export const TEXT_PHOTO = Object.freeze({
  text: 'HELLO WORLD',
  x: 90,
  y: 300,
  fontsize: 110,
  color: '0xd43a2a',
  colorHex: '#d43a2a',
  colorName: 'red',
  ink: Object.freeze({ r: 0xd4, g: 0x3a, b: 0x2a }),
  background: '0x2b4a73',
  width: 1280,
  height: 720,
});

async function writeTextPhoto(file, font) {
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', `color=c=${TEXT_PHOTO.background}:size=${TEXT_PHOTO.width}x${TEXT_PHOTO.height}:duration=0.04:rate=25`,
    '-vf', drawtextFilter(TEXT_PHOTO, font),
    '-frames:v', '1',
    file,
  ]);
}

function bboxFromInk(frame, ink, maxDistance = 60) {
  const { width, height, rgb } = frame;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const d = Math.hypot(rgb[i] - ink.r, rgb[i + 1] - ink.g, rgb[i + 2] - ink.b);
      if (d >= maxDistance) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const pad = 4;
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  return {
    x,
    y,
    w: Math.min(width - x, maxX - minX + 1 + pad * 2),
    h: Math.min(height - y, maxY - minY + 1 + pad * 2),
  };
}

// The batch-3 photo set: three stills whose mean colours are far apart, so a
// collage/slideshow artifact can be graded by counting distinct frame colours.
export const PHOTOS = Object.freeze([
  { key: 'photoA', id: 'photoA', label: 'Photo A', color: '0xd43a2a' },
  { key: 'photoB', id: 'photoB', label: 'Photo B', color: '0x2a9d4f' },
  { key: 'photoC', id: 'photoC', label: 'Photo C', color: '0xe6a817' },
]);

async function measureTitleBbox(source, font) {
  const painted = source.replace(/\.mp4$/, '.title-probe.mp4');
  await ffmpeg([
    '-y', '-i', source, '-vf', drawtextFilter(TITLE, font),
    '-frames:v', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an',
    painted,
  ]);
  const frame = await readFrame(painted, 0);
  const bbox = bboxFromMask(frame, 180);
  if (!bbox) throw new Error('title probe produced no bright glyphs');
  // Touch the mask helper so a font that draws nothing still fails above.
  if (!luminanceMask(frame, bbox, 180).some(bit => bit)) throw new Error('title bbox mask is empty');
  return bbox;
}

export async function ensureFixtures({ dir = CACHE_DIR, font = findFont() } = {}) {
  if (!font) throw new Error(`no font found; set EVAL_FONT (looked in ${FONT_CANDIDATES.join(', ')})`);
  await mkdir(dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  try {
    const existing = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (existing.version === FIXTURE_VERSION && existing.font === font) return existing;
  } catch { /* regenerate */ }

  const clip3 = path.join(dir, 'clip3.mp4');
  const clipA = path.join(dir, 'clipA.mp4');
  const clipB = path.join(dir, 'clipB.mp4');
  const titled = path.join(dir, 'titled-source.mp4');
  const still = path.join(dir, 'still.png');
  const textphoto = path.join(dir, 'textphoto.png');
  const photoFiles = {};
  for (const photo of PHOTOS) {
    photoFiles[photo.key] = path.join(dir, `${photo.key}.png`);
    await writePhoto(photoFiles[photo.key], photo.color);
  }
  await writeClip3(clip3);
  await writeStill(still);
  await writeTextPhoto(textphoto, font);
  const textBbox = bboxFromInk(await readFrame(textphoto, 0), TEXT_PHOTO.ink);
  if (!textBbox) throw new Error('text photo probe produced no glyphs near the ink colour');
  await writeSolid(clipA, 'smptebars=size=640x360:rate=10:duration=2');
  await writeSolid(clipB, 'color=c=0x00aa44:size=640x360:rate=10:duration=2');
  await writeSolid(titled, `color=c=0x1a4cff:size=${TITLE_FRAME.width}x${TITLE_FRAME.height}:rate=10:duration=${TITLE_FRAME.seconds}`);
  const bbox = await measureTitleBbox(titled, font);
  const probed = await ffprobe(clip3);
  const silence = await detectSilence(clip3, { noiseDb: -35, minSec: 2 });
  const manifest = {
    version: FIXTURE_VERSION,
    font,
    clip3: {
      file: clip3,
      duration: probed.duration,
      width: probed.width,
      height: probed.height,
      silenceStored: SILENCE,
      silenceMeasured: silence,
      headHz: 440,
      tailHz: 880,
    },
    still: { file: still, id: 'clipS', label: 'Still photo', still: true, width: 1280, height: 720 },
    textphoto: {
      file: textphoto,
      id: 'clipX',
      label: 'Photo with text',
      still: true,
      width: TEXT_PHOTO.width,
      height: TEXT_PHOTO.height,
      text: {
        string: TEXT_PHOTO.text,
        colorHex: TEXT_PHOTO.colorHex,
        colorName: TEXT_PHOTO.colorName,
        bbox: textBbox,
      },
    },
    ...Object.fromEntries(PHOTOS.map(photo => [photo.key, {
      file: photoFiles[photo.key], id: photo.id, label: photo.label, still: true, width: 1280, height: 720, color: photo.color,
    }])),
    clipA: { file: clipA, id: 'clipA', label: 'First clip', width: 640, height: 360 },
    clipB: { file: clipB, id: 'clipB', label: 'Second clip', width: 640, height: 360 },
    titled: {
      file: titled,
      id: 'clipT',
      label: 'Titled clip',
      overlay: TITLE,
      outside: TITLE_OUTSIDE,
      bbox,
      effect: { effect: 'color_filter', params: { filter: 'sepia', intensity: 1 } },
    },
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const manifest = await ensureFixtures();
  const summary = {
    clip3: {
      duration: manifest.clip3.duration,
      silenceMeasured: manifest.clip3.silenceMeasured,
    },
    titledBbox: manifest.titled.bbox,
    font: manifest.font,
  };
  console.log(JSON.stringify(summary, null, 2));
}
