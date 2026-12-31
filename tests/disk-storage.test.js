/**
 * Disk storage: what gets written to localStorage, and what happens when it's full.
 *
 * Saved disks live in localStorage, which browsers cap at ~5MB per site; a disk
 * is ~233KB once base64-encoded, so ~20 fit.
 *
 *   1. play.html stores nothing. Playing a game (by URL or by dropping a disk)
 *      opens the disk in memory. Before, every played disk was saved, and after
 *      ~20 games every new one failed to load ("invalid disk").
 *
 *   2. A full pool fails loudly and cleanly. addToPool throws PoolFullError and
 *      leaves no orphaned data; the editors open the disk in memory anyway and
 *      say it won't be kept. Before, a drop failed silently and the popup kept
 *      showing the PREVIOUS disk's files.
 *
 *   3. Autosave always has room. Disks can fill storage only up to a reserve kept for
 *      the editors' unsaved work. If a save fails anyway, a warning says so.
 *
 * Each test runs in its own browser context (fresh localStorage), because
 * filling storage would otherwise leak into every other test.
 */

import { describe, test, expect, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DISK = readFileSync(join(PROJECT_ROOT, 'tests', 'disks', 'gmc64-test.d64'));

// A second disk distinct from every other by hash (so pool dedupe can't
// short-circuit the write), with the same directory as the test disk.
function variantDisk() {
    const b = new Uint8Array(TEST_DISK);
    b[b.length - 1] ^= 0xFF;   // last byte of the last sector: unused by the fixture's files
    return b;
}

let browser;
afterAll(async () => { if (browser) await browser.close(); });

async function openFresh(htmlPath) {
    if (!browser) browser = await puppeteer.launch({ headless: true });
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.goto(`file://${join(PROJECT_ROOT, htmlPath)}`, { waitUntil: 'domcontentloaded', timeout: 10000 });
    await new Promise(r => setTimeout(r, 400));   // let the page's init (mount, autoload) finish
    return { page, close: () => ctx.close() };
}

async function storageState(page) {
    return page.evaluate(() => ({
        pool: GMDisk.getPool().length,
        dataKeys: Object.keys(localStorage).filter(k => k.startsWith(GMDisk.POOL_DATA_PREFIX)).length,
    }));
}

// Fill localStorage until it refuses more: big chunks first, then small ones, so
// that afterwards no disk-sized write can fit.
async function fillStorage(page) {
    await page.evaluate(() => {
        let i = 0;
        for (const size of [256 * 1024, 16 * 1024, 1024]) {
            const s = 'x'.repeat(size);
            try { for (;;) localStorage.setItem(`__fill_${i++}`, s); } catch (e) { /* full at this size */ }
        }
    });
}

async function drop(page, bytes, name) {
    await page.evaluate((arr, n) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(arr)], n));
        window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, Array.from(bytes), name);
    await new Promise(r => setTimeout(r, 600));
}

describe('play.html stores nothing', () => {
    test('a disk loaded by URL plays from memory', async () => {
        const { page, close } = await openFresh('play.html?disk=demo');
        await new Promise(r => setTimeout(r, 600));
        const s = await page.evaluate(() => ({
            hasDisk: !!disk.disk, poolId: disk.currentDiskId,
            files: disk.disk ? disk.disk.getDirectory().length : 0,
        }));
        const st = await storageState(page);
        await close();
        expect(s.hasDisk).toBe(true);
        expect(s.files).toBeGreaterThan(0);
        expect(s.poolId).toBeNull();
        expect(st).toEqual({ pool: 0, dataKeys: 0 });
    }, 20000);

    test('a dropped disk plays from memory', async () => {
        const { page, close } = await openFresh('play.html');
        await drop(page, TEST_DISK, 'dropped.d64');
        const s = await page.evaluate(() => ({ name: disk.diskFileName, poolId: disk.currentDiskId }));
        const st = await storageState(page);
        await close();
        expect(s.name).toBe('dropped.d64');
        expect(s.poolId).toBeNull();
        expect(st).toEqual({ pool: 0, dataKeys: 0 });
    }, 20000);
});

describe('a full pool fails cleanly and says so', () => {
    test('addToPool throws PoolFullError and leaves nothing behind', async () => {
        const { page, close } = await openFresh('program-editor.html');
        const before = await storageState(page);
        await fillStorage(page);
        const result = await page.evaluate(async (arr) => {
            try { await GMDisk.addToPool(new Uint8Array(arr), 'full.d64'); return 'added'; }
            catch (e) { return e.name; }
        }, Array.from(variantDisk()));
        const after = await storageState(page);
        await close();
        expect(result).toBe('PoolFullError');
        expect(after).toEqual(before);
    }, 20000);

    test('dropping a disk into an editor opens THAT disk and explains', async () => {
        const { page, close } = await openFresh('program-editor.html');
        const before = await storageState(page);
        await fillStorage(page);
        await drop(page, variantDisk(), 'too-many.d64');
        const s = await page.evaluate(() => ({
            name: gmDisk.diskFileName,
            poolId: gmDisk.currentDiskId,
            message: document.querySelector('.gm-disk-info-message')?.textContent || '',
        }));
        const after = await storageState(page);
        await close();
        expect(s.name).toBe('too-many.d64');      // not the previously selected disk
        expect(s.poolId).toBeNull();               // in memory only
        expect(s.message).toContain('Saved disks are full');
        expect(s.message).toContain('too-many.d64');
        expect(after).toEqual(before);
    }, 20000);

    test('loading a disk by URL in an editor opens it and reports why it won\'t be kept', async () => {
        const { page, close } = await openFresh('program-editor.html');
        await fillStorage(page);
        const s = await page.evaluate(async (arr) => {
            // A blob: URL is fetchable from a file:// page, unlike a sibling file.
            const url = URL.createObjectURL(new Blob([new Uint8Array(arr)]));
            const messages = [];
            const d = new GMDisk('storage-test');
            const ok = await GMTools.loadDiskFromUrl({ diskUrl: url, disk: d, showMessage: m => messages.push(m) });
            return { ok, poolId: d.currentDiskId, files: d.disk.getDirectory().length, messages };
        }, Array.from(variantDisk()));
        await close();
        expect(s.ok).toBe(true);
        expect(s.poolId).toBeNull();
        expect(s.files).toBeGreaterThan(0);
        expect(s.messages.join(' ')).toContain('Saved disks are full');
    }, 20000);
});

describe('autosave always has room', () => {
    // Each editor's own debounced saver, so the test goes through what an edit triggers
    const EDITORS = [
        ['program-editor.html', 'program-editor', '_scheduleSessionSave'],
        ['sprite-maker.html', 'sprite-maker', 'saveSpriteSession'],
        ['scene-maker.html', 'scene-maker', 'saveSceneSession'],
        ['sound-maker.html', 'sound-maker', 'saveSoundSession'],
        ['music-maker.html', 'music-maker', 'saveSongSession'],
    ];
    const warningText = (page) => page.evaluate(() => {
        const el = document.querySelector('.gm-autosave-warning');
        return el && !el.hidden ? el.textContent : null;
    });
    // Something for every editor to save: they only autosave once there's an item open
    const openItem = (page) => page.evaluate(() => {
        if (typeof currentSong !== 'undefined') currentSong ||= gmMusic.createBlank();
        if (typeof currentSound !== 'undefined') currentSound ||= gmSound.createBlank();
        if (typeof currentScene !== 'undefined') currentScene ||= gmScene.createBlank(0, 1, 2, 3);
        if (typeof currentProgramData !== 'undefined') currentProgramData ||= { instructions: [], mediaStore: [null] };
    });

    test('disks stop being added while the whole reserve still fits', async () => {
        const { page, close } = await openFresh('program-editor.html');
        const r = await page.evaluate(async (arr) => {
            localStorage.clear();
            const bytes = new Uint8Array(arr);
            let added = 0, error = null;
            while (!error && added < 200) {
                bytes[bytes.length - 1] = added;   // a different disk each time
                try { await GMDisk.addToPool(bytes, `d${added}.d64`); added++; }
                catch (e) { error = e.name; }
            }
            const dataKeys = Object.keys(localStorage).filter(k => k.startsWith(GMDisk.POOL_DATA_PREFIX)).length;
            const S = GMTools.session;
            const stored = S.save('reserve-test', 'x'.repeat(S.RESERVE - 100));
            return { added, error, pool: GMDisk.getPool().length, dataKeys, stored,
                     filler: localStorage.getItem('gm_autosave_room_check') };
        }, Array.from(TEST_DISK));
        await close();
        expect(r.error).toBe('PoolFullError');
        expect(r.added).toBeGreaterThan(5);
        expect(r.pool).toBe(r.added);        // the refused disk left nothing behind
        expect(r.dataKeys).toBe(r.added);
        expect(r.stored).toBe(true);
        expect(r.filler).toBeNull();
    }, 60000);

    for (const [htmlPath, name, saver] of EDITORS) {
        test(`${name}: a failed autosave warns, and ejecting a disk saves the work`, async () => {
            const { page, close } = await openFresh(htmlPath);
            await openItem(page);
            const key = 'gm_session_' + name;
            const save = () => page.evaluate((fn) => (0, eval)(fn)(), saver).then(() => new Promise(r => setTimeout(r, 700)));
            await save();
            const before = await warningText(page);

            // Storage already full, as it can be from before there was a reserve
            await page.evaluate((k) => localStorage.removeItem(k), key);
            await fillStorage(page);
            await page.evaluate(() => {
                for (let i = 0; ; i++) try { localStorage.setItem('__last_' + i, 'x'); } catch (e) { return; }
            });
            await save();
            const failed = await warningText(page);

            await page.evaluate(() => GMDisk.removeFromPool(GMDisk.getPool()[0].id));
            const after = await warningText(page);
            const stored = await page.evaluate((k) => !!localStorage.getItem(k), key);
            await close();
            expect(before).toBeNull();
            expect(failed).toContain('browser storage is full');
            expect(after).toBeNull();
            expect(stored).toBe(true);
        }, 20000);
    }
});

describe('program autosave', () => {
    // GMC64I, half edited: SAUCER's main line deleted, but not the lines for its other parts.
    const openHalfEdited = (page) => page.evaluate((arr) => {
        gmDisk.openInMemory(new Uint8Array(arr), 'test.d64');
        loadProgramData('GMC64I/PRG', gmDisk.loadFile('GMC64I/PRG'));
        const lines = currentProgramData.instructions;
        lines.splice(lines.findIndex(i => i.instructionName === 'sprite 1 is saucer'), 1);
        lines.unshift({ label: 0, arg1: 0, opcode: 0x3B, arg2: 0, instructionName: 'print hello',
                        printBytes: encodeString('hello', 20) });
        selectedLineIndex = 7;
    }, Array.from(TEST_DISK));
    const state = (page) => page.evaluate(() => ({
        name: document.getElementById('programName').textContent.trim(),
        selectedLineIndex,
        lines: currentProgramData.instructions.map(i => [i.label, i.arg1, i.opcode, i.arg2, i.instructionName, Array.from(i.printBytes || [])]),
        // only what the program uses is kept
        media: [...new Set(currentProgramData.instructions.filter(i => [0x27, 0x40, 0x60].includes(i.opcode)).map(i => i.arg2))]
            .map(n => currentProgramData.mediaStore[n])
            .map(m => m && [m.name, m.type, m.sprite?.partIndex, ...['record', 'soundFileData', 'songFileData'].map(k => Array.from(m[k] || []))]),
    }));

    test('a half-edited program comes back exactly after a reload', async () => {
        const { page, close } = await openFresh('program-editor.html');
        await openHalfEdited(page);
        const want = await state(page);
        const size = await page.evaluate(() => {
            saveCurrentProgramState();
            return localStorage.getItem('gm_session_program-editor').length;
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof currentProgramData !== 'undefined' && currentProgramData);
        const got = await state(page);
        await close();
        expect(got).toEqual(want);
        expect(size).toBeLessThan(30000);   // 97K in the old format
    }, 20000);

    test('an autosave in the old format is restored, then replaced', async () => {
        const { page, close } = await openFresh('program-editor.html');
        await openHalfEdited(page);
        const want = await state(page);
        const wantIndices = [...new Set(want.lines.filter(l => [0x27, 0x40, 0x60].includes(l[2])).map(l => l[3]))];
        await page.evaluate(() => {
            const bytes = (b) => b && Array.from(b);
            const loaded = parseProgramData(gmDisk.loadFile('GMC64I/PRG'));
            const lost = currentProgramData.instructions.find(i => i.instructionName === 'sprite 3 is -sauce').arg2;
            localStorage.removeItem('gm_session_program-editor');
            localStorage.setItem('gm_savedProgram', '{"fileName":"X","fileData":[]}');
            localStorage.setItem('gm_editedProgram', JSON.stringify({
                programName: 'gmc64i', selectedLineIndex,
                instructions: currentProgramData.instructions.map(i => ({ label: i.label, arg1: i.arg1, opcode: i.opcode, arg2: i.arg2,
                    instructionName: [0x2B, 0x3B].includes(i.opcode) ? i.instructionName : undefined, printBytes: i.printBytes })),
                // A multi-part sprite was one joined block in part 1's entry, behind 5 bytes, and
                // empty entries for the rest. One of -SAUCE's records is left out, as when its
                // line was missing from the program.
                mediaStore: currentProgramData.mediaStore.map((m, i) => m && { name: m.name, type: m.type,
                    quadIndex: m.sprite?.partIndex ?? 0,
                    spriteFileData: m.sprite?.partIndex === 0 ? [0, 0, 0, 0, 0, ...partsOfSprite(loaded, i)
                        .filter(n => n !== lost).flatMap(n => Array.from(loaded.mediaStore[n].record))] : null,
                    soundFileData: bytes(m.soundFileData), songFileData: bytes(m.songFileData) }),
            }));
            // Stop the debounced save of this page from writing the new format meanwhile
            GMTools.session.save = () => true;
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof currentProgramData !== 'undefined' && currentProgramData);
        const got = await state(page);
        const keys = await page.evaluate(() => Object.keys(localStorage).filter(k => /Program$|session_program/.test(k)));
        await close();
        // The line for the lost part says so, and nothing else changed
        const line = want.lines.find(l => l[4] === 'sprite 3 is -sauce');
        want.media = want.media.filter((_, i) => i !== wantIndices.indexOf(line[3]));
        want.lines = want.lines.map(l => l[3] === line[3] && l[2] === 0x27 ? [l[0], l[1], l[2], 0, 'sprite 3 is [      ]', l[5]] : l);
        got.media = got.media.filter(Boolean);   // index 0, "none chosen", has no entry
        expect(got).toEqual(want);
        expect(keys).toEqual(['gm_session_program-editor']);
    }, 20000);
});
