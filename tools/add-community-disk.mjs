// tools/add-community-disk.mjs
//
// Add a .d64 to disks/community/ as one disk entry (the page's unit is the disk): a
// poster for every program on it, contact sheets of its scenes and sprites for the
// listing card, and a manifest entry. Posters come from play.html + Puppeteer, so they
// look exactly as visitors will see them.
//
// Usage:
//   node tools/add-community-disk.mjs <disk.d64> \
//       --title "Alice's Games" \
//       --credit "Alice" \
//       [--description "Brief blurb"] \
//       [--program "SPACE /PRG=Space Blaster"]   (repeatable: a title for a program;
//                                                 untitled ones show their file name)
//       [--year 2026]
//       [--poster-seconds 8]     (default 8; capped at 10 by play.html)
//       [--slug alices-games]    (default: slugified title)
//
// Output:
//   disks/community/<slug>.d64
//   disks/community/<slug>.<program>.png     one per program
//   disks/community/<slug>.scenes.png / .sprites.png   (only for kinds the disk has)
//   disks/community/manifest.json            (entry appended; edit it to add a
//                                             category, genre or description per program)

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, statSync } from 'fs';
import { dirname, join, resolve, basename, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
import { createServer } from 'http';
import puppeteer from 'puppeteer';
import { bootstrap } from './node-bootstrap.mjs';
import { renderSheets } from './disk-sheets.mjs';
import { programEntryId } from './disk-ids.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
const ROOT       = resolve(__dirname, '..');
const COMMUNITY  = join(ROOT, 'disks/community');
const MANIFEST   = join(COMMUNITY, 'manifest.json');

function usage(msg) {
    if (msg) console.error('error:', msg);
    console.error(readFileSync(__filename, 'utf8')
        .split('\n')
        .filter(l => l.startsWith('//'))
        .slice(0, 30).join('\n'));
    process.exit(1);
}

function parseArgs(argv) {
    const opts = { posterSeconds: 8 };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) { rest.push(a); continue; }
        const key = a.slice(2);
        const val = argv[++i];
        if (val === undefined) usage(`missing value for --${key}`);
        switch (key) {
            case 'title':          opts.title = val; break;
            case 'credit':         opts.credit = val; break;
            case 'description':    opts.description = val; break;
            case 'program': {
                const eq = val.indexOf('=');
                if (eq < 1) usage(`--program wants "FILE/PRG=Title", got "${val}"`);
                (opts.programs ||= []).push([val.slice(0, eq), val.slice(eq + 1)]);
                break;
            }
            case 'year':           opts.year = Number(val); break;
            case 'poster-seconds': opts.posterSeconds = parseFloat(val); break;
            case 'slug':           opts.slug = val; break;
            default: usage(`unknown option --${key}`);
        }
    }
    if (rest.length !== 1) usage('exactly one positional argument (the .d64 path) is required');
    opts.disk = rest[0];
    if (!opts.title)  usage('--title is required');
    if (!opts.credit) usage('--credit is required');
    if (!existsSync(opts.disk)) usage(`disk not found: ${opts.disk}`);
    return opts;
}

// URL-friendly slug — lowercase, alphanumerics + dashes only, no leading
// or trailing dashes. Used as the on-disk basename for both the .d64
// and the poster PNG.
function slugify(s) {
    return s.toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

// The disk's directory, sorted into what the page shows.
async function readDisk(diskPath) {
    const gm = await bootstrap();
    const disk = new gm.D64(new Uint8Array(readFileSync(diskPath)));
    const names = disk.getDirectory().map(e => e.fileName);
    const ext = (n) => (/\/([A-Z]{3})\s*$/i.exec(n) || [])[1]?.toUpperCase();
    const count = (e) => names.filter(n => ext(n) === e).length;
    return {
        prgs: names.filter(n => ext(n) === 'PRG'),
        counts: { programs: count('PRG'), scenes: count('PIC'), sprites: count('SPR'), sounds: count('SND'), songs: count('SNG') },
    };
}

// Minimal static file server rooted at the repo. play.html can't
// `fetch()` sibling files when the page itself is loaded from file://
// (Chrome CORS-blocks cross-origin fetches on the `null` origin), so
// serve everything from a real http:// origin instead. Uses ephemeral
// ports so multiple invocations don't collide.
const MIME = {
    '.html': 'text/html',
    '.js':   'application/javascript',
    '.mjs':  'application/javascript',
    '.css':  'text/css',
    '.json': 'application/json',
    '.d64':  'application/octet-stream',
    '.png':  'image/png',
    '.svg':  'image/svg+xml',
    '.woff2':'font/woff2',
};
function startStaticServer(rootDir) {
    return new Promise((resolveReady) => {
        const server = createServer((req, res) => {
            const urlPath = decodeURIComponent(req.url.split('?')[0]);
            const fsPath = normalize(join(rootDir, urlPath));
            if (!fsPath.startsWith(rootDir)) { res.writeHead(403); return res.end(); }
            try {
                const st = statSync(fsPath);
                if (st.isDirectory()) { res.writeHead(404); return res.end(); }
                const mime = MIME[extname(fsPath).toLowerCase()] || 'application/octet-stream';
                res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size });
                res.end(readFileSync(fsPath));
            } catch (e) {
                res.writeHead(404); res.end();
            }
        });
        server.listen(0, '127.0.0.1', () => resolveReady({
            port: server.address().port,
            close: () => new Promise(r => server.close(r))
        }));
    });
}

async function capturePoster({ diskAbsPath, fileName, posterSeconds, outPath }) {
    const srv = await startStaticServer(ROOT);
    const browser = await puppeteer.launch({ headless: true });
    try {
        const page = await browser.newPage();
        page.on('pageerror', err => console.warn('play.html error:', err.message));
        // 2x device scale — poster looks crisp on high-DPI displays without
        // needing a separately-sized capture step.
        await page.setViewport({ width: 640, height: 400, deviceScaleFactor: 2 });

        // Path relative to the repo root — the static server treats ROOT
        // as its docroot, so the same URL will also work in production.
        const diskUrlPath = '/' + diskAbsPath.substring(ROOT.length).replace(/^\/+/, '');
        const params = new URLSearchParams({
            disk: diskUrlPath,
            file: fileName,
            poster_seconds: String(posterSeconds),
            nocredit: '1'
        });
        const url = `http://127.0.0.1:${srv.port}/play.html?${params}`;
        await page.goto(url, { waitUntil: 'domcontentloaded' });

        // proceedWithProgram runs generatePoster() and stores the promise
        // on window.__posterReady. Wait for it to appear, then await it.
        await page.waitForFunction(() => window.__posterReady !== undefined, { timeout: 15000 });
        await page.evaluate(() => window.__posterReady);

        // Hide the play button overlay so the screenshot is just the game
        // frame — otherwise the "▶" would sit in the middle of every poster.
        await page.evaluate(() => {
            const o = document.getElementById('playOverlay');
            if (o) o.classList.remove('active');
        });

        const canvas = await page.$('#gameCanvas');
        if (!canvas) throw new Error('play.html has no #gameCanvas');
        await canvas.screenshot({ path: outPath });
    } finally {
        await browser.close();
        await srv.close();
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!existsSync(COMMUNITY)) mkdirSync(COMMUNITY, { recursive: true });

    const slug = opts.slug || slugify(opts.title);
    if (!slug) usage('slug came out empty — pass --slug explicitly');
    const diskOut = join(COMMUNITY, `${slug}.d64`);
    // Refuse to clobber an existing entry — submitter should bump the slug instead.
    if (existsSync(diskOut)) usage(`already exists: ${diskOut} (pass a different --slug)`);
    const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : { disks: [] };
    if (manifest.disks.some(d => d.id === slug)) usage(`manifest already has disk "${slug}"`);

    const { prgs, counts } = await readDisk(opts.disk);
    const titles = new Map((opts.programs || []).map(([f, t]) => [f.trim().toUpperCase(), t]));
    for (const f of titles.keys()) if (!prgs.some(p => p.trim().toUpperCase() === f)) usage(`--program "${f}" not on disk. Programs: ${prgs.join(', ')}`);
    console.log(`disk: ${slug}\ntitle: ${opts.title}\ncredit: ${opts.credit}\nprograms: ${prgs.join(', ') || '(none)'}`);

    copyFileSync(opts.disk, diskOut);
    console.log(`copied ${basename(opts.disk)} → ${diskOut}`);

    // Program ids: "<disk>.<name>", the archive's rule (tools/disk-ids.mjs).
    const programs = [];
    for (const file of prgs) {
        const id = programEntryId(slug, file);
        const poster = `${id}.png`;
        console.log(`rendering poster for ${file.trim()} (poster_seconds=${opts.posterSeconds})…`);
        await capturePoster({ diskAbsPath: diskOut, fileName: file, posterSeconds: opts.posterSeconds, outPath: join(COMMUNITY, poster) });
        const title = titles.get(file.trim().toUpperCase());
        programs.push({ file, id, title: title || file.split('/')[0].trim() || '(untitled)', ...(title ? {} : { from_filename: true }), poster });
    }

    const sheets = {};
    const r = await renderSheets(new Uint8Array(readFileSync(diskOut)));
    for (const kind of ['scenes', 'sprites']) if (r[kind]) {
        sheets[kind] = `${slug}.${kind}.png`;
        writeFileSync(join(COMMUNITY, sheets[kind]), r[kind]);
    }

    manifest.disks.push({
        collection: 'community',
        id: slug,
        title: opts.title,
        credit: opts.credit,
        ...(opts.year ? { year: opts.year } : {}),
        description: opts.description || '',
        disk: `${slug}.d64`,
        added: new Date().toISOString().slice(0, 10),
        sheets, counts, programs,
    });
    writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`updated ${MANIFEST}`);
}

main().catch(e => { console.error(e); process.exit(1); });
