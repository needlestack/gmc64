// tools/archive-smoke.mjs
//
// Smoke-test every entry of an archive catalog (the GKGM archive's games.json) in
// play.html, headless: load the program, simulate it for --poster-seconds to render
// the poster frame, and record what went wrong. Produces a poster per entry plus a
// contact sheet, because "no errors" is not "plays correctly" — that part is judged
// by eye.
//
// Usage:
//   node tools/archive-smoke.mjs --catalog <games.json> --staging <dir> --out <dir>
//        [--only id1,id2] [--poster-seconds 8] [--clean <staging>/clean] [--scale 2]
//
//   --clean plays each entry from its clean disk (archive-build-disks.mjs output,
//   which must sit inside <staging>) instead of from its original source disk.
//
//   --originals <staging>/originals plays every program on every hosted disk copy
//   (archive-build-original-disks.mjs output, inside <staging>), catalogued or not.
//   Entry ids are "<disk id>.<program>" (program: its name before the slash, lowercased;
//   "untitled" for a blank one), and posters land at posters/<that id>.png.
//
//   <staging>/disks/index.json maps "<archive>::<disk>" to a .d64 path under <staging>
//   (written by the archive repo's tools/stage_disks.py). The staging dir is served at
//   /__archive/ next to the repo root, so play.html loads those disks by URL exactly
//   as it would in production, without copying anything into this repo.
//
// Output (<out>/):
//   posters/<id>.png   canvas capture after the poster simulation
//   smoke.json         per entry: status, errors, colour count, timings
//   contact.html       all posters with titles and status, for review
//   contact.png        the same, as one image
//
// Status values:
//   ok        poster rendered, no page errors, frame has more than one colour
//   blank     rendered without errors but the frame is a single colour
//   errors    rendered, but the page threw or logged errors (see "errors")
//   failed    play.html refused the program (its play-button error text is recorded)
//   timeout   no poster within the time limit
//   skipped   no file play.html can open (standalone-only entries: convert first)

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { dirname, join, resolve, relative, extname, normalize } from 'path';
import { programEntryId } from './disk-ids.mjs';
import { fileURLToPath } from 'url';
import { createServer } from 'http';
import puppeteer from 'puppeteer';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MOUNT = '/__archive/';
// Poster simulation is capped at 10s by play.html; allow generous headroom on top of it
// for disk fetch and parse before calling an entry hung.
const TIMEOUT_MS = 40000;

function parseArgs(argv) {
    const o = { posterSeconds: 8, scale: 1 };
    for (let i = 0; i < argv.length; i += 2) {
        const [k, v] = [argv[i], argv[i + 1]];
        if (k === '--catalog') o.catalog = resolve(v);
        else if (k === '--staging') o.staging = resolve(v);
        else if (k === '--out') o.out = resolve(v);
        else if (k === '--only') o.only = new Set(v.split(','));
        else if (k === '--poster-seconds') o.posterSeconds = parseFloat(v);
        else if (k === '--clean') o.clean = resolve(v);
        else if (k === '--originals') o.originals = resolve(v);
        else if (k === '--scale') o.scale = Number(v);
        else throw new Error(`unknown argument ${k}`);
    }
    if (!o.catalog || !o.staging || !o.out) throw new Error('need --catalog, --staging and --out');
    if (o.clean && !o.clean.startsWith(o.staging + '/')) throw new Error('--clean must be inside --staging (it is served from there)');
    if (o.originals && !o.originals.startsWith(o.staging + '/')) throw new Error('--originals must be inside --staging (it is served from there)');
    return o;
}

const MIME = {
    '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
    '.css': 'text/css', '.json': 'application/json', '.d64': 'application/octet-stream',
    '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

// Static server: the repo root, plus the staging dir mounted at MOUNT. Both roots are
// checked after normalisation so a crafted path can't escape them.
function startServer(staging) {
    return new Promise(ready => {
        const server = createServer((req, res) => {
            const urlPath = decodeURIComponent(req.url.split('?')[0]);
            const [base, rel] = urlPath.startsWith(MOUNT) ? [staging, urlPath.slice(MOUNT.length)] : [ROOT, urlPath];
            const fsPath = normalize(join(base, rel));
            if (!fsPath.startsWith(base)) { res.writeHead(403); return res.end(); }
            try {
                const st = statSync(fsPath);
                if (st.isDirectory()) { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'Content-Type': MIME[extname(fsPath).toLowerCase()] || 'application/octet-stream' });
                res.end(readFileSync(fsPath));
            } catch { res.writeHead(404); res.end(); }
        });
        server.listen(0, '127.0.0.1', () => ready({ port: server.address().port, close: () => new Promise(r => server.close(r)) }));
    });
}

async function testEntry(browser, port, entry, diskPath, file, opts) {
    // A fresh browser context per entry = a first-time visitor: empty localStorage, so
    // one entry's disk pool can't affect the next (and a quota failure shows up as a
    // gmc64 bug, not as test cross-talk).
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('requestfailed', r => errors.push(`requestfailed: ${r.url()}`));
    const t0 = Date.now();
    const r = { id: entry.id, title: entry.title, file, disk: diskPath, errors };
    try {
        // --scale 2 renders posters at 800×668 for the site (the community page's posters);
        // keep the default 1 when comparing frameHash between runs.
        await page.setViewport({ width: 640, height: 400, deviceScaleFactor: opts.scale });
        const params = new URLSearchParams({
            disk: MOUNT + diskPath, file,
            poster_seconds: String(opts.posterSeconds), nocredit: '1',
        });
        await page.goto(`http://127.0.0.1:${port}/play.html?${params}`, { waitUntil: 'domcontentloaded' });
        // Either the program was accepted (proceedWithProgram sets __posterReady) or
        // play.html refused it (showPlayButtonError disables the button with a reason).
        await page.waitForFunction(
            () => window.__posterReady !== undefined || document.getElementById('playButton')?.disabled,
            { timeout: TIMEOUT_MS });
        const refused = await page.evaluate(() => {
            const b = document.getElementById('playButton');
            return b && b.disabled ? b.textContent : null;
        });
        if (refused) return { ...r, status: 'failed', reason: refused, ms: Date.now() - t0 };

        await Promise.race([
            page.evaluate(() => window.__posterReady),
            new Promise((_, rej) => setTimeout(() => rej(new Error('poster timeout')), TIMEOUT_MS)),
        ]);
        await page.evaluate(() => document.getElementById('playOverlay')?.classList.remove('active'));
        const canvas = await page.$('#gameCanvas');
        await canvas.screenshot({ path: join(opts.out, 'posters', `${entry.id}.png`) });
        // Count distinct colours by copying the game canvas into a 2D canvas; a frame of
        // one colour means nothing was drawn (or the program waits for input first).
        // frameHash (FNV-1a over every pixel) lets two runs be compared: the same game
        // from its original disk and from its clean disk should render the same frame.
        const { colours, frameHash } = await page.evaluate(() => {
            const src = document.getElementById('gameCanvas');
            const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
            const ctx = c.getContext('2d'); ctx.drawImage(src, 0, 0);
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            const seen = new Set();
            let h = 0x811c9dc5;
            for (let i = 0; i < d.length; i += 4) {
                const px = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
                if (i % 28 === 0) seen.add(px);
                h = Math.imul(h ^ px, 0x01000193) >>> 0;
            }
            return { colours: seen.size, frameHash: h.toString(16) };
        });
        const status = errors.length ? 'errors' : colours <= 1 ? 'blank' : 'ok';
        return { ...r, status, colours, frameHash, ms: Date.now() - t0 };
    } catch (e) {
        return { ...r, status: /timeout/i.test(e.message) ? 'timeout' : 'failed', reason: e.message, ms: Date.now() - t0 };
    } finally {
        await ctx.close();
    }
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function contactSheet(results, catalog) {
    const authors = catalog.authors;
    const byId = Object.fromEntries(catalog.games.map(g => [g.id, g]));
    const colour = { ok: '#2a7', blank: '#c90', errors: '#d50', failed: '#c22', timeout: '#c22', skipped: '#888' };
    const cards = results.map(r => {
        const g = byId[r.id];
        const img = ['ok', 'blank', 'errors'].includes(r.status)
            ? `<img src="posters/${esc(r.id)}.png">` : `<div class="none">${esc(r.reason || r.status)}</div>`;
        return `<div class="card">${img}<div class="t">${esc(g.title)}</div>
<div class="m">${esc(authors[g.author]?.name || '')} · ${esc(g.category || '')} · <code>${esc(r.file || '')}</code></div>
<div class="s" style="color:${colour[r.status]}">${esc(r.status)}${r.errors?.length ? ' — ' + esc(r.errors[0]).slice(0, 120) : ''}</div></div>`;
    }).join('\n');
    const counts = results.reduce((a, r) => (a[r.status] = (a[r.status] || 0) + 1, a), {});
    return `<!doctype html><meta charset="utf-8"><title>GKGM archive smoke test</title>
<style>body{font:13px system-ui;background:#ddd;margin:16px}.grid{display:grid;grid-template-columns:repeat(6,1fr);gap:10px}
.card{background:#f4f4f4;border:1px solid #bbb;padding:6px}.card img,.none{width:100%;aspect-ratio:8/5;image-rendering:pixelated;background:#000;display:block}
.none{color:#f66;display:flex;align-items:center;justify-content:center;text-align:center;font-size:12px}
.t{font-weight:700;margin-top:4px}.m{color:#555;font-size:11px}.s{font-size:11px;margin-top:2px}code{font-size:10px}</style>
<h1>GKGM archive smoke test</h1><p>${Object.entries(counts).map(([k, v]) => `${esc(k)}: ${v}`).join(' · ')}</p>
<div class="grid">${cards}</div>`;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const catalog = JSON.parse(readFileSync(opts.catalog, 'utf8'));
    const index = JSON.parse(readFileSync(join(opts.staging, 'disks', 'index.json'), 'utf8'));
    const cleanManifest = opts.clean ? JSON.parse(readFileSync(join(opts.clean, 'manifest.json'), 'utf8')) : null;
    mkdirSync(join(opts.out, 'posters'), { recursive: true });
    if (opts.originals) {
        // Every program on every hosted disk becomes an entry; the catalog isn't consulted.
        const disks = JSON.parse(readFileSync(join(opts.originals, 'disks.json'), 'utf8'));
        catalog.games = [];
        for (const d of Object.values(disks)) for (const file of d.programs) {
            catalog.games.push({ id: programEntryId(d.id, file), title: `${d.id}: ${file.trim()}`,
                                 _disk: relative(opts.staging, join(opts.originals, d.file)), _file: file });
        }
    }

    const srv = await startServer(opts.staging);
    const browser = await puppeteer.launch({ headless: true });
    const results = [];
    try {
        for (const g of catalog.games) {
            if (opts.only && !opts.only.has(g.id)) continue;
            if (g._disk) {
                const r = await testEntry(browser, srv.port, g, g._disk, g._file, opts);
                results.push(r);
                console.log(`${r.status.padEnd(7)} ${g.id}${r.reason ? '  — ' + r.reason : ''}${r.errors?.length ? '  — ' + r.errors[0] : ''}`);
                continue;
            }
            if (cleanManifest) {
                // Clean-disk mode: play each entry from the disk archive-build-disks.mjs made.
                const m = cleanManifest[g.id];
                if (!m || m.error) {
                    results.push({ id: g.id, title: g.title, status: 'skipped', reason: `no clean disk: ${m?.error || 'not built'}` });
                    continue;
                }
                const r = await testEntry(browser, srv.port, g, relative(opts.staging, join(opts.clean, m.disk)), m.file, opts);
                results.push(r);
                console.log(`${r.status.padEnd(7)} ${g.id}${r.reason ? '  — ' + r.reason : ''}${r.errors?.length ? '  — ' + r.errors[0] : ''}`);
                continue;
            }
            if (!g.play || g.play.kind !== 'editor') {
                results.push({ id: g.id, title: g.title, status: 'skipped',
                               reason: g.play ? `${g.play.kind} file: convert to editor format first` : 'no openable file' });
                continue;
            }
            const key = `${g.play.archive}::${g.play.disk ?? ''}`;
            if (!index[key]) throw new Error(`${g.id}: disk ${key} not staged`);
            // The catalog keeps the exact on-disk name in "entry" and the name gmc64 lists it
            // under in "gmc64_name" (no leading spaces); play.html resolves the latter.
            const r = await testEntry(browser, srv.port, g, index[key].path, g.play.gmc64_name ?? g.play.entry, opts);
            results.push(r);
            console.log(`${r.status.padEnd(7)} ${g.id}${r.reason ? '  — ' + r.reason : ''}${r.errors?.length ? '  — ' + r.errors[0] : ''}`);
        }
        writeFileSync(join(opts.out, 'smoke.json'), JSON.stringify(results, null, 1));
        writeFileSync(join(opts.out, 'contact.html'), contactSheet(results, catalog));
        const page = await browser.newPage();
        await page.setViewport({ width: 1600, height: 900 });
        await page.goto(`http://127.0.0.1:${srv.port}${MOUNT}${join(opts.out, 'contact.html').slice(opts.staging.length + 1)}`);
        await page.screenshot({ path: join(opts.out, 'contact.png'), fullPage: true });
    } finally {
        await browser.close();
        await srv.close();
    }
    const counts = results.reduce((a, r) => (a[r.status] = (a[r.status] || 0) + 1, a), {});
    console.log(Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(', '));
}

main().catch(e => { console.error(e); process.exit(1); });
