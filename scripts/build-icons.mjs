// Builds every raster app icon from the two drawings (spec §2):
//   brand/icon.svg          the full icon (skewed box with depth and a serif E), 1024 viewBox
//   web/public/favicon.svg  the 32-grid simplification for 16 and 24 px (box and E, no skew)
// Outputs (committed): web/public/icon-192.png, icon-512.png, icon-maskable-512.png, apple-touch-icon.png (180),
// desktop/build/icon.png (1024), icon.icns, icon.ico.
// Deterministic: the same SVGs give the same bytes, so re-running leaves git clean.
//
//   npm run icons                        write the outputs
//   npm run icons -- --preview <dir>     also write the renders (16..1024 and the favicon) to <dir>
//
// resvg draws every pixel at its final size. png2icons only encodes: its own scaling from one master
// aliases badly below 64 px, so each .icns chunk and .ico entry is taken from a png2icons run whose
// input already has that entry's size (png2icons copies a same-size input without resampling).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import png2icons from 'png2icons';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const write = (p, bytes) => {
  const url = new URL(p, root);
  mkdirSync(new URL('./', url), { recursive: true });
  writeFileSync(url, bytes);
  console.log(`wrote ${p} (${bytes.length} bytes)`);
};

const ICON = read('brand/icon.svg');
const FAVICON = read('web/public/favicon.svg');

/** Rasterize an SVG to a square PNG; no system fonts, since both drawings are paths only. */
function render(svg, size, background) {
  const r = new Resvg(svg, { fitTo: { mode: 'width', value: size }, background, font: { loadSystemFonts: false } });
  return Buffer.from(r.render().asPng());
}

// Below 32 px the skewed drawing turns to mush, so those sizes use the favicon drawing.
const SMALL = new Set([16, 24]);
const renders = new Map();
/** The render for a given pixel size, cached. */
function at(size) {
  if (!renders.has(size)) renders.set(size, render(SMALL.has(size) ? FAVICON : ICON, size));
  return renders.get(size);
}

// ---------- .icns: 'icns' + u32 BE total length, then chunks of OSType + u32 BE length (header included) + data.

/** Pixel size of each chunk type png2icons writes. */
const ICNS_SIZE = { ic12: 64, ic07: 128, ic13: 256, ic08: 256, ic14: 512, ic09: 512, ic10: 1024, ic11: 32, il32: 32, l8mk: 32, is32: 16, s8mk: 16 };

function icnsChunks(icns) {
  const out = [];
  for (let o = 8; o < icns.length; o += icns.readUInt32BE(o + 4)) out.push(icns.subarray(o, o + icns.readUInt32BE(o + 4)));
  return out;
}

function buildIcns() {
  const bySize = new Map();
  const runAt = (size) => {
    if (!bySize.has(size)) {
      png2icons.clearCache();
      const icns = png2icons.createICNS(at(size), png2icons.BICUBIC2, 0);
      if (!icns) throw new Error(`png2icons.createICNS failed at ${size}`);
      bySize.set(size, new Map(icnsChunks(icns).map((c) => [c.subarray(0, 4).toString('latin1'), c])));
    }
    return bySize.get(size);
  };
  const order = [...runAt(1024).keys()];
  const chunks = order.map((type) => {
    const size = ICNS_SIZE[type];
    if (!size) throw new Error(`unknown icns chunk ${type}`);
    return runAt(size).get(type);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  const body = Buffer.concat(chunks);
  head.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}

// ---------- .ico: ICONDIR (6 bytes) + one 16-byte ICONDIRENTRY per image (u32 LE size at 8, offset at 12) + images.

function icoEntries(ico) {
  const out = [];
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const e = 6 + i * 16;
    const size = ico[e] || 256; // a width byte of 0 means 256
    const off = ico.readUInt32LE(e + 12);
    out.push({ size, header: Buffer.from(ico.subarray(e, e + 16)), data: ico.subarray(off, off + ico.readUInt32LE(e + 8)) });
  }
  return out;
}

function buildIco() {
  const runAt = (size) => {
    png2icons.clearCache();
    // PNG entries throughout (valid on Windows Vista and later); 0 colors = lossless.
    const ico = png2icons.createICO(at(size), png2icons.BICUBIC2, 0, true);
    if (!ico) throw new Error(`png2icons.createICO failed at ${size}`);
    return icoEntries(ico);
  };
  const master = runAt(256);
  const entries = master.map(({ size, header }) => ({ header, data: runAt(size).find((e) => e.size === size).data }));
  let offset = 6 + entries.length * 16;
  for (const en of entries) {
    en.header.writeUInt32LE(en.data.length, 8);
    en.header.writeUInt32LE(offset, 12);
    offset += en.data.length;
  }
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(1, 2); // type 1 = icon
  dir.writeUInt16LE(entries.length, 4);
  return Buffer.concat([dir, ...entries.map((en) => en.header), ...entries.map((en) => en.data)]);
}

write('web/public/icon-192.png', at(192));
write('web/public/icon-512.png', at(512));
// Maskable icon for the web app manifest: the drawing at 80 % (the maskable safe zone) on the light
// page colour, read from theme.css so the script holds no colour of its own.
const LIGHT_BG = /:root\s*\{[\s\S]*?--bg:\s*(#[0-9a-f]{6})\s*;/i.exec(read('web/src/theme.css'))?.[1];
if (!LIGHT_BG) throw new Error('light --bg not found in web/src/theme.css');
const inner = ICON.replace(/^<svg[^>]*>/, '<svg x="102.4" y="102.4" width="819.2" height="819.2" viewBox="0 0 1024 1024">');
write('web/public/icon-maskable-512.png', render(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" fill="${LIGHT_BG}"/>${inner}</svg>`, 512));
// iOS fills transparent pixels with black, so the touch icon gets an opaque white ground.
write('web/public/apple-touch-icon.png', render(ICON, 180, '#ffffff'));
write('desktop/build/icon.png', at(1024));
write('desktop/build/icon.icns', buildIcns());
write('desktop/build/icon.ico', buildIco());

const flag = process.argv.indexOf('--preview');
if (flag !== -1) {
  const dir = process.argv[flag + 1];
  if (!dir) throw new Error('--preview needs a directory');
  mkdirSync(dir, { recursive: true });
  for (const s of [32, 64, 128, 256, 512, 1024]) writeFileSync(`${dir}/icon-${s}.png`, at(s));
  writeFileSync(`${dir}/icon-16.png`, render(ICON, 16));
  for (const s of [16, 24, 32, 512]) writeFileSync(`${dir}/favicon-${s}.png`, render(FAVICON, s));
  console.log(`previews in ${dir}`);
}
