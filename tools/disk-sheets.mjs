// tools/disk-sheets.mjs
//
// Contact sheets for a disk's listing card: one PNG of its scenes and one of its sprites,
// drawn with gmc64's own gmScene / SpriteGroup (via node-bootstrap), at the same 800×668
// (6:5) size as the program posters, so the card's picture can flip between posters and
// sheets without changing shape. The disk page draws these live; the listing can't
// afford to load every disk, hence pictures made ahead of time.
//
// Usage (CLI):
//   node tools/disk-sheets.mjs <disk.d64> <out-prefix>
//     writes <out-prefix>.scenes.png and/or <out-prefix>.sprites.png (only for kinds the
//     disk has) and prints what it wrote.
//   node tools/disk-sheets.mjs --originals <dir>
//     every disk in <dir>/disks.json (archive-build-original-disks.mjs output) into
//     <dir>/sheets/<id>.scenes.png / .sprites.png
//
// As a module: renderSheets(d64Bytes) -> { scenes: Buffer|null, sprites: Buffer|null,
//   counts: { scenes, sprites } }.

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, resolve } from 'path';
import { deflateSync } from 'zlib';
import { fileURLToPath } from 'url';
import { bootstrap } from './node-bootstrap.mjs';

const W = 800, H = 668;   // the posters' size: 320×200 shown at 6:5
// C64 pixels are taller than wide at gmc64's 6:5: a source pixel is 4/3 as tall as wide
// relative to square output pixels (320/200 ÷ 6/5).
const PIXEL_ASPECT = (320 / 200) / (6 / 5);
const SHEET_BG = [26, 26, 46];   // --ink from the site palette: the gutters between cells

// --- Minimal PNG writer (RGBA, no filtering): Node has zlib but no image library. ---
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
function encodePNG(rgba, w, h) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;   // 8-bit RGBA
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
        raw[y * (w * 4 + 1)] = 0;   // filter: none
        Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
    }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Nearest-neighbour copy of a w×h RGBA image into the sheet at (dx, dy), scaled to dw×dh.
// Transparent source pixels are skipped (sprites); `bg` fills the box first if given.
function blit(sheet, src, w, h, dx, dy, dw, dh, bg) {
    for (let y = 0; y < dh; y++) {
        const sy = Math.min(h - 1, Math.floor(y * h / dh));
        for (let x = 0; x < dw; x++) {
            const o = ((dy + y) * W + dx + x) * 4;
            if (bg) { sheet[o] = bg[0]; sheet[o + 1] = bg[1]; sheet[o + 2] = bg[2]; sheet[o + 3] = 255; }
            const sx = Math.min(w - 1, Math.floor(x * w / dw));
            const i = (sy * w + sx) * 4;
            if (src[i + 3]) { sheet[o] = src[i]; sheet[o + 1] = src[i + 1]; sheet[o + 2] = src[i + 2]; sheet[o + 3] = 255; }
        }
    }
}
function blankSheet() {
    const s = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < s.length; i += 4) { s[i] = SHEET_BG[0]; s[i + 1] = SHEET_BG[1]; s[i + 2] = SHEET_BG[2]; s[i + 3] = 255; }
    return s;
}

// Columns for n cells in a 6:5 sheet: roughly square cells, as few columns as fit.
const columnsFor = (n) => Math.max(1, Math.ceil(Math.sqrt(n * W / H)));

function sceneSheet(scenes) {
    // Up to 4 scenes, 2×2 (one fills the sheet); more wouldn't be legible at card size.
    const list = scenes.slice(0, 4);
    const cols = list.length === 1 ? 1 : 2, rows = Math.ceil(list.length / cols);
    const gap = list.length === 1 ? 0 : 4;
    const cw = Math.floor((W - gap * (cols - 1)) / cols), ch = Math.floor((H - gap * (rows - 1)) / rows);
    const sheet = blankSheet();
    list.forEach((rgba, i) => blit(sheet, rgba, 320, 200, (i % cols) * (cw + gap), Math.floor(i / cols) * (ch + gap), cw, ch));
    return sheet;
}

// Frame 0 of a sprite, cropped to its pixels. GM (12,50) is buffer (0,0); drawing at an
// offset and cropping avoids re-deriving SpriteGroup's part layout (as disk.html does).
function spriteImage(sp) {
    const bw = 320, bh = 200, buf = new Uint8ClampedArray(bw * bh * 4);
    sp.blitToBuffer(buf, bw, bh, 12 + 60, 50 + 60, 0);
    let x0 = bw, y0 = bh, x1 = -1, y1 = -1;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (buf[(y * bw + x) * 4 + 3]) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    if (x1 < 0) return null;   // nothing in frame 0
    const w = x1 - x0 + 1, h = y1 - y0 + 1, out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(buf.subarray(((y + y0) * bw + x0) * 4, ((y + y0) * bw + x0 + w) * 4), y * w * 4);
    return { rgba: out, w, h };
}

function spriteSheet(sprites) {
    // At most 48 (8×6); past that the cells get too small to read.
    const list = sprites.slice(0, 48);
    const cols = Math.min(8, columnsFor(list.length)), rows = Math.ceil(list.length / cols);
    const gap = 4;
    const cw = Math.floor((W - gap * (cols - 1)) / cols), ch = Math.floor((H - gap * (rows - 1)) / rows);
    const sheet = blankSheet();
    list.forEach(({ img, bg }, i) => {
        const x = (i % cols) * (cw + gap), y = Math.floor(i / cols) * (ch + gap);
        // The cell in the sprite's background colour, the sprite centred at the largest
        // whole-number scale that fits (pixel aspect applied to its height).
        const fill = new Uint8ClampedArray([bg[0], bg[1], bg[2], 255]);
        blit(sheet, fill, 1, 1, x, y, cw, ch);
        if (!img) return;
        const s = Math.max(1, Math.floor(Math.min((cw * 0.85) / img.w, (ch * 0.85) / (img.h * PIXEL_ASPECT))));
        const dw = img.w * s, dh = Math.round(img.h * s * PIXEL_ASPECT);
        const fw = Math.min(dw, cw), fh = Math.min(dh, ch);
        blit(sheet, img.rgba, img.w, img.h, x + Math.floor((cw - fw) / 2), y + Math.floor((ch - fh) / 2), fw, fh);
    });
    return sheet;
}

export async function renderSheets(d64Bytes) {
    const { D64 } = await bootstrap();
    const { gmScene, SpriteGroup, c64Palette } = globalThis;
    const disk = new D64(D64.normalizeImage(d64Bytes) || d64Bytes);
    const scenes = [], sprites = [];
    for (const f of disk.getDirectory()) {
        const ext = (/\/([A-Z]{3})\s*$/i.exec(f.fileName) || [])[1]?.toUpperCase();
        if (ext !== 'PIC' && ext !== 'SPR') continue;
        let bytes;
        try { bytes = disk.readFile(f.fileName); } catch { continue; }
        if (!bytes) continue;
        try {
            if (ext === 'PIC') {
                const rgba = new Uint8ClampedArray(320 * 200 * 4);
                new gmScene(bytes).blitToBuffer(rgba, 320, 200);
                scenes.push(rgba);
            } else {
                const sp = new SpriteGroup(bytes);
                sprites.push({ img: spriteImage(sp), bg: c64Palette[sp.getColor(0)] });
            }
        } catch { /* unreadable file: left off the sheet, as the disk page shows it */ }
    }
    return {
        scenes: scenes.length ? encodePNG(sceneSheet(scenes), W, H) : null,
        sprites: sprites.length ? encodePNG(spriteSheet(sprites), W, H) : null,
        counts: { scenes: scenes.length, sprites: sprites.length },
    };
}

async function cli(argv) {
    if (argv[0] === '--originals') {
        const dir = resolve(argv[1]);
        const disks = JSON.parse(readFileSync(join(dir, 'disks.json'), 'utf8'));
        mkdirSync(join(dir, 'sheets'), { recursive: true });
        for (const d of Object.values(disks)) {
            const r = await renderSheets(new Uint8Array(readFileSync(join(dir, d.file))));
            if (r.scenes) writeFileSync(join(dir, 'sheets', `${d.id}.scenes.png`), r.scenes);
            if (r.sprites) writeFileSync(join(dir, 'sheets', `${d.id}.sprites.png`), r.sprites);
            console.log(`${d.id.padEnd(22)} scenes ${String(r.counts.scenes).padStart(3)}  sprites ${String(r.counts.sprites).padStart(3)}`);
        }
        return;
    }
    const [disk, prefix] = argv;
    if (!disk || !prefix) throw new Error('usage: disk-sheets.mjs <disk.d64> <out-prefix> | --originals <dir>');
    const r = await renderSheets(new Uint8Array(readFileSync(resolve(disk))));
    if (r.scenes) { writeFileSync(`${prefix}.scenes.png`, r.scenes); console.log(`wrote ${prefix}.scenes.png (${r.counts.scenes} scenes)`); }
    if (r.sprites) { writeFileSync(`${prefix}.sprites.png`, r.sprites); console.log(`wrote ${prefix}.sprites.png (${r.counts.sprites} sprites)`); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) cli(process.argv.slice(2)).catch(e => { console.error(e); process.exit(1); });
