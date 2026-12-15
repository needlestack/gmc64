// tools/archive-preview.mjs
//
// Preview community.html (which shows the archive) locally with data that isn't in this repo. Serves the repo
// root, with a staging folder mounted at /disks/archive/ (where the page reads
// manifest.json, disks and posters, as it will in production). Nothing is copied.
//
// Usage:
//   node tools/archive-preview.mjs --site <staging>/site [--port 8064]
//        → serves until stopped; open http://127.0.0.1:8064/community.html
//   node tools/archive-preview.mjs --site <staging>/site --shots <dir> [--game <id>]
//        → captures list, filtered, detail and play views to <dir>, checks the detail
//          page's Play and Open-in-gmc64 links load their program, then exits.
//          Prints page errors; exits 1 if any check fails.
//   node tools/archive-preview.mjs --live --shots <dir>
//        → the same checks against the deployed archive at https://archive.gmc64.com/
//          (the private gmc64-archive repo), with this checkout's page. The page reads
//          the local mount only on 127.0.0.1/localhost, so the browser is pointed at
//          the server under another name, gmc64.test: that exercises the real
//          cross-origin path, the archive's _headers included.
//   Both check modes also fail when a disk the archive reads from this repo (the demo
//   disk) has changed here since the archive was built: rebuild the archive.

import { readFileSync, statSync, mkdirSync } from 'fs';
import { dirname, join, resolve, extname, normalize } from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { createServer } from 'http';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MOUNT = '/disks/archive/';
const LIVE_ARCHIVE = 'https://archive.gmc64.com/';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css',
               '.json': 'application/json', '.d64': 'application/octet-stream', '.png': 'image/png', '.svg': 'image/svg+xml',
               '.woff2': 'font/woff2' };

function args(argv) {
    // Default game: Mr. Monster sits mid-disk on Fabian's 11A, so it shows the reordering.
    const o = { port: 8064, game: 'fabian-mrmon' };
    for (let i = 0; i < argv.length; i += 2) {
        const [k, v] = [argv[i], argv[i + 1]];
        if (k === '--live') { o.live = true; i--; continue; }   // a flag: no value to skip
        if (k === '--site') o.site = resolve(v);
        else if (k === '--port') o.port = Number(v);
        else if (k === '--shots') o.shots = resolve(v);
        else if (k === '--game') o.game = v;
        else throw new Error(`unknown argument ${k}`);
    }
    if (!o.site === !o.live) throw new Error('need --site <dir> or --live (one of them)');
    if (o.live && !o.shots) throw new Error('--live is for the checks: add --shots <dir>');
    return o;
}

function serve(site, port) {
    return new Promise(ready => {
        const server = createServer((req, res) => {
            const p = decodeURIComponent(req.url.split('?')[0]);
            if (!site && p.startsWith(MOUNT)) { res.writeHead(404); return res.end(); }   // --live
            const [base, rel] = p.startsWith(MOUNT) ? [site, p.slice(MOUNT.length)] : [ROOT, p];
            const fsPath = normalize(join(base, rel));
            if (!fsPath.startsWith(base)) { res.writeHead(403); return res.end(); }
            try {
                if (statSync(fsPath).isDirectory()) { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'Content-Type': MIME[extname(fsPath).toLowerCase()] || 'application/octet-stream' });
                res.end(readFileSync(fsPath));
            } catch { res.writeHead(404); res.end(); }
        });
        server.listen(port, '127.0.0.1', () => ready({ port: server.address().port, close: () => new Promise(r => server.close(r)) }));
    });
}

async function shots(o, port) {
    const { default: puppeteer } = await import('puppeteer');
    mkdirSync(o.shots, { recursive: true });
    // --live: a name the page doesn't treat as local, resolved to this server by Chrome.
    const base = `http://${o.live ? 'gmc64.test' : '127.0.0.1'}:${port}`;
    // protocolTimeout: Puppeteer's default (180 s) cancels any single wait longer than that,
    // and the audio check waits out whole songs (the demo disk's runs 180 s).
    const browser = await puppeteer.launch({ headless: true, protocolTimeout: 600000,
        args: o.live ? ['--host-resolver-rules=MAP gmc64.test 127.0.0.1'] : [] });
    const problems = [];
    const page = await browser.newPage();
    page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
    // ERR_ABORTED is the browser dropping a request because the check moved on to the next
    // page (a lazy poster still loading): with --live's network latency that happens; it
    // isn't a failure. Real failures (DNS, refused, CORS) carry other error texts.
    page.on('requestfailed', r => {
        if (r.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(`requestfailed: ${r.url()} (${r.failure()?.errorText})`);
    });
    page.on('response', r => { if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`); });
    const shot = async (name, url, full = true) => {
        await page.setViewport({ width: 1280, height: 900 });
        await page.goto(base + url, { waitUntil: 'networkidle0' });
        await page.screenshot({ path: join(o.shots, name), fullPage: full });
        console.log(`shot ${name}  ${url}`);
    };
    // The archive hosts its own copy of any disk it reads from this repo ("source": {gmc64,
    // sha256}, built by the archive's build_site_data.py): a changed file here leaves that
    // copy, its posters and its counts behind until the archive is rebuilt.
    const manifest = o.live ? await (await fetch(LIVE_ARCHIVE + 'manifest.json')).json()
                            : JSON.parse(readFileSync(join(o.site, 'manifest.json'), 'utf8'));
    for (const d of manifest.disks.filter(d => d.source?.gmc64)) {
        const here = createHash('sha256').update(readFileSync(join(ROOT, d.source.gmc64))).digest('hex');
        if (here !== d.source.sha256) problems.push(`${d.id}: ${d.source.gmc64} has changed since the archive was built; rebuild it`);
        else console.log(`${d.id}: built from this repo's current ${d.source.gmc64}`);
    }
    try {
        await shot('1-list.png', '/community.html');
        // Viewport-only: in the full-page shot, posters below the fold are still lazy
        // (black boxes), so this is the one that shows what a visitor first sees.
        await shot('1a-list-top.png', '/community.html', false);
        await shot('1b-list-community.png', '/community.html?q=gmc64', false);
        // A card flipping on hover: rest the mouse on the first card for two pictures' worth.
        await page.hover('.disk-card');
        await new Promise(r => setTimeout(r, 2000));
        await (await page.$('.disk-card')).screenshot({ path: join(o.shots, '1c-card-hover.png') });
        console.log('shot 1c-card-hover.png');
        await shot('2-filtered.png', '/community.html?author=fabian&cat=Game&genre=shooter', false);
        await shot('3-search.png', '/community.html?q=dinosaur', false);
        // An old per-game link: opens the game's disk with that game first.
        await shot('4-detail.png', `/community.html?game=${o.game}`);
        await page.screenshot({ path: join(o.shots, '4a-detail-top.png') });   // what a visitor first sees
        if ((await page.$eval('.program.selected', p => p.id).catch(() => null)) !== `p-${o.game}`)
            problems.push(`?game=${o.game}: ${o.game} isn't the selected program`);
        // ...and it must be drawn first: order:-1 puts it there, whatever its place on the disk.
        const topId = await page.$$eval('.program', ps => ps.map(p => [p.id, p.getBoundingClientRect().top, p.getBoundingClientRect().left])
            .sort((a, b) => a[1] - b[1] || a[2] - b[2])[0][0]);
        if (topId !== `p-${o.game}`) problems.push(`?game=${o.game}: drawn first is ${topId}`);
        await shot('5-detail-activision.png', '/community.html?disk=gamemaker-s1');
        await shot('5b-detail-community.png', '/community.html?disk=gmc64-intro');
        // Each sound and song on the disk page: press play, and its button must go back to
        // ▶ by itself when it ends (it used to stay on ■ forever). Sounds get 60 s (a sound
        // with many slow repeats could need more); songs get their own length plus 20 s.
        for (const name of await page.$$eval('.audio-tile .name', ns => ns.map(n => n.textContent))) {
            const t0 = Date.now();
            await page.evaluate(n => [...document.querySelectorAll('.audio-tile')]
                .find(t => t.querySelector('.name').textContent === n).querySelector('button').click(), name);
            // gmMusic knows its own end time: wait that long (plus slack), so a long song
            // isn't mistaken for a stuck one.
            const songLeft = await page.evaluate(() => playing && playing.player instanceof gmMusic
                ? playing.player.stopTime - playing.player.audioCtx.currentTime : null);
            if (songLeft !== null) console.log(`audio ${name}: gmMusic expects ${songLeft.toFixed(1)} s`);
            const limit = Math.max(60, (songLeft || 0) + 20);
            const ended = await page.waitForFunction(n => [...document.querySelectorAll('.audio-tile')]
                .find(t => t.querySelector('.name').textContent === n).querySelector('button').getAttribute('aria-pressed') === 'false',
                { timeout: limit * 1000, polling: 100 }, name).then(() => true, () => false);
            if (ended) console.log(`audio ${name}: ended by itself after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
            else problems.push(`audio ${name}: still playing after ${limit.toFixed(0)} s ` + JSON.stringify(await page.evaluate(() => playing && {
                isPlaying: playing.player.isPlaying, ctxTime: playing.player.audioCtx?.currentTime, stopTime: playing.player.stopTime,
                ctxState: playing.player.audioCtx?.state })));
        }
        // hasTouch: so (hover: none) matches, as on a phone, and the cards show their dots.
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        await page.goto(base + '/community.html?author=tom', { waitUntil: 'networkidle0' });
        await page.screenshot({ path: join(o.shots, '6-phone.png') });
        console.log('shot 6-phone.png');
        // A card up close, with its dots (no hover on a phone); tap the third dot first.
        const phoneCard = await page.$('.disk-card');
        if (!phoneCard) throw new Error('phone: no disk card on the page (is the archive data there?)');
        await phoneCard.evaluate(c => c.scrollIntoView());
        const dots = await phoneCard.$$('.dots button');
        if (dots.length < 2) problems.push(`phone: first card has ${dots.length} dots`);
        else await dots[Math.min(2, dots.length - 1)].tap();
        if (!(await page.evaluate(() => location.search.includes('author=tom') && !location.search.includes('disk='))))
            problems.push('phone: tapping a dot opened the disk instead of flipping the picture');
        await phoneCard.screenshot({ path: join(o.shots, '6b-phone-card.png') });
        console.log(`shot 6b-phone-card.png (${dots.length} dots)`);

        // Follow the detail page's own links, so what's checked is what visitors click.
        await page.setViewport({ width: 1280, height: 900 });
        await page.goto(`${base}/community.html?game=${o.game}`, { waitUntil: 'networkidle0' });
        // The selected program's Play / Open, and the disk's Download.
        const links = await page.$$eval('.program.selected .actions a, .disk-head a.btn', as => as.map(a => ({ text: a.textContent, href: a.href })));
        // Every playable program's picture plays it: same link as its Play button.
        const mismatched = await page.$$eval('.program', ps => ps.filter(p => {
            const play = p.querySelector('.actions a.primary');
            const pic = p.querySelector(':scope > a');
            return play ? pic?.href !== play.href : Boolean(pic);
        }).map(p => p.id));
        if (mismatched.length) problems.push(`picture link isn't Play for: ${mismatched.join(', ')}`);
        for (const l of links.filter(l => l.text !== 'Download disk')) {
            await page.goto(l.href, { waitUntil: 'domcontentloaded' });
            if (l.text === 'Play') {
                await page.waitForFunction(() => window.__posterReady !== undefined || document.getElementById('playButton')?.disabled, { timeout: 30000 });
                const refused = await page.evaluate(() => document.getElementById('playButton')?.disabled ? document.getElementById('playButton').textContent : null);
                if (refused) problems.push(`Play refused: ${refused}`);
                else await page.evaluate(() => window.__posterReady);
            } else {
                await new Promise(r => setTimeout(r, 2500));   // editor init + URL load
            }
            await page.screenshot({ path: join(o.shots, `7-${l.text.replace(/\W+/g, '-').toLowerCase()}.png`) });
            console.log(`followed ${l.text}: ${l.href}`);
        }
        const dl = links.find(l => l.text === 'Download disk');
        if (dl) {
            const r = await fetch(dl.href);
            const n = (await r.arrayBuffer()).byteLength;
            if (!r.ok || n !== 174848) problems.push(`Download disk: HTTP ${r.status}, ${n} bytes`);
            else console.log(`download ok: ${n} bytes`);
            // From another domain the link's download attribute is ignored: only the
            // server's Content-Disposition makes the browser save the file.
            if (new URL(dl.href).origin !== new URL(base).origin && !/attachment/i.test(r.headers.get('content-disposition') || ''))
                problems.push(`Download disk: ${dl.href} isn't sent as an attachment (archive _headers)`);
        }
    } finally {
        await browser.close();
    }
    for (const p of problems) console.log('PROBLEM', p);
    return problems.length === 0;
}

const o = args(process.argv.slice(2));
const srv = await serve(o.site, o.shots ? 0 : o.port);
if (o.shots) {
    const ok = await shots(o, srv.port);
    await srv.close();
    process.exit(ok ? 0 : 1);
} else {
    console.log(`archive preview: http://127.0.0.1:${srv.port}/community.html  (Ctrl-C to stop)`);
}
