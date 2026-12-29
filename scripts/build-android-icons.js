// The Android launcher icon, made from the approved WB icon (public/icon-512.png). Nothing is drawn or recoloured here: the picture is
// only made smaller, so that all of it stays inside the area that no launcher shape cuts off (a circle of 66dp in a layer of 108dp).
//   node scripts/build-android-icons.js
const fs = require('fs');
const path = require('path');
const sharp = require('../wa/node_modules/sharp');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'public', 'icon-512.png');
const ON_DARK = path.join(ROOT, 'public', 'icon-maskable-512.png'); // the approved icon on its approved background
const OUT = path.join(ROOT, 'mobile', 'src-tauri', 'icons', 'android');
const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };
const VISIBLE = 24; // alpha: fainter pixels are the soft edge of the shadow

/** The visible part of the picture and the distance of its farthest visible pixel from the middle of that part. */
async function measure(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const seen = [];
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (data[(y * info.width + x) * 4 + 3] >= VISIBLE) seen.push([x, y]);
  if (!seen.length || seen.length === info.width * info.height) throw new Error(`${path.basename(file)} has no transparent background`);
  let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
  for (const [x, y] of seen) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const cx = (x0 + x1 + 1) / 2; const cy = (y0 + y1 + 1) / 2;
  const radius = Math.sqrt(seen.reduce((m, [x, y]) => Math.max(m, (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2), 0));
  return { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, radius };
}

async function main() {
  const m = await measure(SOURCE);
  const art = await sharp(SOURCE).extract({ left: m.left, top: m.top, width: m.width, height: m.height }).png().toBuffer();
  const [r, g, b] = await sharp(ON_DARK).removeAlpha().extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
  for (const [name, k] of Object.entries(DENSITIES)) {
    const dir = path.join(OUT, `mipmap-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const layer = 108 * k; const scale = (32 * k) / m.radius; // 32dp, one less than the safe 33dp
    const picture = await sharp(art).resize(Math.round(m.width * scale), Math.round(m.height * scale)).toBuffer();
    await sharp({ create: { width: layer, height: layer, channels: 4, background: CLEAR } }).composite([{ input: picture, gravity: 'centre' }]).png().toFile(path.join(dir, 'ic_launcher_foreground.png'));
    const size = 48 * k; // Android 7: no layers
    await sharp(SOURCE).resize(size, size).png().toFile(path.join(dir, 'ic_launcher.png'));
    const circle = Buffer.from(`<svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}"/></svg>`);
    await sharp(ON_DARK).resize(size, size).ensureAlpha().composite([{ input: circle, blend: 'dest-in' }]).png().toFile(path.join(dir, 'ic_launcher_round.png'));
  }
  const color = `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  fs.mkdirSync(path.join(OUT, 'values'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'values', 'ic_launcher_background.xml'), `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">${color}</color>\n</resources>\n`);
  console.log(`Android icons written. Background ${color}, source radius ${m.radius.toFixed(1)}px.`);
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
module.exports = { measure };
