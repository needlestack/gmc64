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
