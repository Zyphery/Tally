/*
Image comparison: the A, B and A-B pictures behind the compare_images tool.

Invariants / Rules:
  - Only images are read, only local ones: no URLs, no network shares. A path is
    allowed only inside the chat's folder (or the folders it was given), the same
    reach Claude's own Read tool has. A chat without a folder can only compare
    pictures the user attached to it ("attached:NAME").
  - Both pictures are brought to one working size (at most MAX_WIDTH wide); if
    their shapes differ, B is stretched to A and the result says so.
  - The difference picture is |A - B| per color channel, brightened by an
    automatic gain (shown to the reader) so small changes are visible. Black means identical.
  - Claude gets the difference picture and the numbers; the window gets small
    copies of A, B and the difference for the transcript card.

Dependencies / Integration:
  main.js passes Electron's nativeImage and the data folders in; phases.js
  offers the tool, main.js turns the result into a transcript item.
*/

const fs = require('node:fs');
const path = require('node:path');

const MAX_WIDTH = 1024;     // working size, keeps Claude's copy to about 1.4k tokens
const CARD_WIDTH = 560;     // copies kept in the chat file
const MAX_BYTES = 25 * 1024 * 1024;
const DIFFERS = 8;          // a pixel counts as different above this channel difference (of 255)
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

function inside(parent, child) {
  const relative = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function safeName(name) { return String(name).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'image'; }

// Keeps the pictures of a message so a later compare_images can use them.
// Returns { NAME: stored file name } for the chat to remember.
function keepAttachments(dir, chatId, files, known = {}) {
  const folder = path.join(dir, chatId);
  const kept = { ...known };
  for (const file of files) {
    if (file.kind !== 'image' || typeof file.data !== 'string') continue;
    fs.mkdirSync(folder, { recursive: true });
    const stored = Date.now().toString(36) + '-' + safeName(file.name);
    fs.writeFileSync(path.join(folder, stored), Buffer.from(file.data, 'base64'));
    kept[file.name] = stored; // the latest picture with a name wins
  }
  return kept;
}

// ref -> { bytes, name } or { error }.
function loadSource({ dir, chat, ref }) {
  ref = String(ref || '').trim();
  if (!ref || ref.length > 500) return { error: 'Give a file path or attached:NAME.' };
  const attached = /^attached:(.+)$/i.exec(ref);
  if (attached) {
    const stored = chat.attached?.[attached[1].trim()];
    if (!stored) return { error: `No attached picture named "${attached[1].trim()}". Names are in the [Image: NAME] labels. Known: ${Object.keys(chat.attached || {}).join(', ') || 'none'}.` };
    try { return { bytes: fs.readFileSync(path.join(dir, chat.id, stored)), name: attached[1].trim() }; }
    catch { return { error: `The attached picture "${attached[1].trim()}" is no longer stored. Ask the user to attach it again.` }; }
  }
  if (/^(https?|data|blob|ftp|file):/i.test(ref) || /^(\\\\|\/\/)/.test(ref)) return { error: 'Only local picture files can be compared (no URLs or network shares).' };
  if (!EXTENSIONS.has(path.extname(ref).toLowerCase())) return { error: 'Not a picture file (use PNG, JPEG, GIF, WebP or BMP).' };
  if (!chat.folder) return { error: 'This chat has no folder, so only attached pictures can be compared (attached:NAME).' };
  const file = path.resolve(chat.folder, ref);
  if (![chat.folder, ...(chat.allow?.folders || [])].some((root) => inside(root, file))) return { error: 'That path is outside this chat\'s folder.' };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { error: 'Not a file: ' + ref };
    if (stat.size > MAX_BYTES) return { error: 'Too large to compare: ' + ref };
    return { bytes: fs.readFileSync(file), name: path.basename(file) };
  } catch { return { error: 'Not found: ' + ref }; }
}

function decode(nativeImage, bytes, name) {
  const image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  if (!width || !height) throw new Error(name + ' could not be read as a picture.');
  return image;
}

// Pure pixel work on two BGRA buffers of the same size.
function diffPixels(a, b, width, height) {
  const out = Buffer.alloc(width * height * 4);
  let max = 0, sum = 0, count = 0, minX = width, minY = height, maxX = -1, maxY = -1;
  const level = new Uint8Array(width * height);
  for (let at = 0, pixel = 0; pixel < width * height; pixel++, at += 4) {
    const d = Math.max(Math.abs(a[at] - b[at]), Math.abs(a[at + 1] - b[at + 1]), Math.abs(a[at + 2] - b[at + 2]));
    level[pixel] = d;
    sum += d;
    if (d > max) max = d;
    if (d > DIFFERS) {
      count++;
      const x = pixel % width, y = (pixel - x) / width;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  const gain = max > 0 ? Math.min(16, Math.max(1, Math.floor(255 / max))) : 1;
  for (let at = 0; at < out.length; at += 4) {
    out[at] = Math.min(255, Math.abs(a[at] - b[at]) * gain);
    out[at + 1] = Math.min(255, Math.abs(a[at + 1] - b[at + 1]) * gain);
    out[at + 2] = Math.min(255, Math.abs(a[at + 2] - b[at + 2]) * gain);
    out[at + 3] = 255;
  }
  return { out, max, gain, mean: sum / (width * height), different: count / (width * height), box: count ? { x0: minX, y0: minY, x1: maxX, y1: maxY } : null };
}

function dataUrl(mime, buffer) { return 'data:' + mime + ';base64,' + buffer.toString('base64'); }

// a, b: { bytes, name }. Returns { text, diffPng (base64), card } for the tool and the transcript.
function compareImages(nativeImage, a, b) {
  let first = decode(nativeImage, a.bytes, a.name);
  let second = decode(nativeImage, b.bytes, b.name);
  const sizeA = first.getSize(), sizeB = second.getSize();
  const width = Math.min(sizeA.width, MAX_WIDTH);
  const height = Math.max(1, Math.round(sizeA.height * width / sizeA.width));
  if (sizeA.width !== width) first = first.resize({ width, height, quality: 'good' });
  if (sizeB.width !== width || sizeB.height !== height) second = second.resize({ width, height, quality: 'good' });
  const stretched = Math.abs(sizeB.width / sizeB.height - sizeA.width / sizeA.height) > 0.01;
  const pixels = diffPixels(first.toBitmap(), second.toBitmap(), width, height);
  const diff = nativeImage.createFromBitmap(pixels.out, { width, height });

  const percent = pixels.different * 100;
  const where = pixels.box ? `The differences lie within x ${pixels.box.x0}-${pixels.box.x1}, y ${pixels.box.y0}-${pixels.box.y1} (of ${width}x${height}).` : '';
  const lines = [
    `Compared A (${a.name}, ${sizeA.width}x${sizeA.height}) with B (${b.name}, ${sizeB.width}x${sizeB.height}), at ${width}x${height}.`,
    pixels.max === 0 ? 'The pictures are identical (no pixel differs).'
      : `${percent < 0.01 ? 'Under 0.01' : percent.toFixed(percent < 10 ? 2 : 1)}% of pixels differ clearly (more than ${DIFFERS}/255 in a color channel); largest difference ${pixels.max}/255, average ${pixels.mean.toFixed(2)}/255. ${where}`,
    stretched ? 'The two pictures have different proportions, so B was stretched to fit A: differences may come from the shape, not the content.' : sizeA.width !== sizeB.width || sizeA.height !== sizeB.height ? 'The sizes differ, so B was scaled to A before comparing.' : '',
    'The attached picture is A - B as |difference| per color channel' + (pixels.gain > 1 ? `, brightened x${pixels.gain}` : '') + '; black means no change.',
  ].filter(Boolean);

  const cardHeight = Math.max(1, Math.round(height * Math.min(1, CARD_WIDTH / width)));
  const small = (image) => (width > CARD_WIDTH ? image.resize({ width: CARD_WIDTH, height: cardHeight, quality: 'good' }) : image);
  return {
    text: lines.join('\n'),
    diffPng: diff.toPNG().toString('base64'),
    card: {
      a: { name: a.name, src: dataUrl('image/jpeg', small(first).toJPEG(78)), size: sizeA },
      b: { name: b.name, src: dataUrl('image/jpeg', small(second).toJPEG(78)), size: sizeB },
      diff: { src: dataUrl('image/png', small(diff).toPNG()) },
      summary: lines[1], note: lines[2] && !lines[2].startsWith('The attached') ? lines[2] : '', gain: pixels.gain,
    },
  };
}

if (typeof module !== 'undefined') module.exports = { keepAttachments, loadSource, compareImages, diffPixels, inside };
