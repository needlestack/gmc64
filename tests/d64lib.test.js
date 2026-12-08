/**
 * d64lib tests using golden file comparison.
 *
 * Verifies d64lib behavior against snapshots of tests/disks/gmc64-test.d64,
 * the fixture disk containing the GMC64I intro demo and the ALIENS game
 * plus their assets — all original content.
 *
 * Regenerate goldens with: npm run generate-golden
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

await import('../js/d64lib.js');
const { D64 } = globalThis;

const GOLDEN_DIR = join(__dirname, 'golden');
const DISKS_DIR = join(__dirname, 'disks');
const TEST_DISK = join(DISKS_DIR, 'gmc64-test.d64');
const BLANK_DISK = join(DISKS_DIR, 'BlankDisk.d64');

function loadGolden(filename) {
    return readFileSync(join(GOLDEN_DIR, filename));
}
function loadGoldenText(filename) {
    return readFileSync(join(GOLDEN_DIR, filename), 'utf-8');
}
function loadGoldenJSON(filename) {
    return JSON.parse(readFileSync(join(GOLDEN_DIR, filename), 'utf-8'));
}

describe('d64lib - gmc64-test.d64 (read paths)', () => {
    let disk;

    beforeAll(() => {
        disk = new D64(new Uint8Array(readFileSync(TEST_DISK)));
    });

    test('getDiskName returns expected name', () => {
        expect(disk.getDiskName()).toBe(loadGoldenText('testdisk-diskname.txt'));
    });

    test('getDirectory returns expected entries', () => {
        expect(disk.getDirectory()).toEqual(loadGoldenJSON('testdisk-directory.json'));
    });

    test('getFreeBlocks returns expected count', () => {
        const expected = parseInt(loadGoldenText('testdisk-freeblocks.txt'), 10);
        expect(disk.getFreeBlocks()).toBe(expected);
    });

    // One byte-exact read of each file type covers the chained-sector
    // path for short and long files plus the internal-space handling
    // for short-name files like STARS /PIC.
    test('readFile GMC64I/PRG returns expected data (large program)', () => {
        expect(Buffer.from(disk.readFile('GMC64I/PRG')))
            .toEqual(loadGolden('testdisk-file-GMC64I-PRG.bin'));
    });

    test('readFile ALIENS/PRG returns expected data', () => {
        expect(Buffer.from(disk.readFile('ALIENS/PRG')))
            .toEqual(loadGolden('testdisk-file-ALIENS-PRG.bin'));
    });

    test('readFile PLAYER/SPR returns expected data (sprite)', () => {
        expect(Buffer.from(disk.readFile('PLAYER/SPR')))
            .toEqual(loadGolden('testdisk-file-PLAYER-SPR.bin'));
    });

    test('readFile MINUTE/SNG returns expected data (song)', () => {
        expect(Buffer.from(disk.readFile('MINUTE/SNG')))
            .toEqual(loadGolden('testdisk-file-MINUTE-SNG.bin'));
    });

    test('readFile ENGINE/SND returns expected data (sound)', () => {
        expect(Buffer.from(disk.readFile('ENGINE/SND')))
            .toEqual(loadGolden('testdisk-file-ENGINE-SND.bin'));
    });

    test('readFile "STARS /PIC" returns expected data (short name with trailing space)', () => {
        // Significant trailing space — the disk filename is the 6-char-
        // padded GM convention. This test pins that readFile handles
        // internal whitespace correctly.
        expect(Buffer.from(disk.readFile('STARS /PIC')))
            .toEqual(loadGolden('testdisk-file-STARS_-PIC.bin'));
    });
});

describe('d64lib - write operations', () => {
    let diskData;

    beforeAll(() => {
        // Start from the test disk for write tests so we have enough free
        // blocks but don't mutate any test fixture committed alongside.
        diskData = new Uint8Array(readFileSync(TEST_DISK));
    });

    test('writeFile round-trip: write then find in directory then read back', () => {
        const disk = new D64(new Uint8Array(diskData));
        const originalFreeBlocks = disk.getFreeBlocks();
        const originalDirCount = disk.getDirectory().length;

        // 512 bytes = 3 sectors (254 bytes per sector)
        const testData = new Uint8Array(512);
        for (let i = 0; i < testData.length; i++) testData[i] = i & 0xFF;

        disk.writeFile('TESTFL/PRG', testData);

        const entry = disk.getDirectory().find(e => e.fileName === 'TESTFL/PRG');
        expect(entry).toBeDefined();
        expect(entry.fileSize).toBe(Math.ceil(512 / 254)); // 3 blocks

        expect(disk.getDirectory().length).toBe(originalDirCount + 1);
        expect(disk.getFreeBlocks()).toBe(originalFreeBlocks - entry.fileSize);

        const readBack = disk.readFile('TESTFL/PRG');
        expect(Buffer.from(readBack)).toEqual(Buffer.from(testData));
    });

    test('writeFile with multi-sector file spans correctly', () => {
        const disk = new D64(new Uint8Array(diskData));
        // ~2KB = 8 sectors. The test disk has plenty of free blocks.
        const testData = new Uint8Array(2000);
        for (let i = 0; i < testData.length; i++) testData[i] = (i * 7) & 0xFF;

        disk.writeFile('BIGFIL/PRG', testData);

        const entry = disk.getDirectory().find(e => e.fileName === 'BIGFIL/PRG');
        expect(entry).toBeDefined();

        const readBack = disk.readFile('BIGFIL/PRG');
        expect(readBack.length).toBe(testData.length);
        expect(Buffer.from(readBack)).toEqual(Buffer.from(testData));
    });

    test('deleteFile removes file from directory and frees blocks', () => {
        const disk = new D64(new Uint8Array(diskData));

        // Delete one of the test-disk's known files.
        const targetFile = 'PLAYER/SPR';
        const dirBefore = disk.getDirectory();
        const entryBefore = dirBefore.find(e => e.fileName === targetFile);
        expect(entryBefore).toBeDefined();

        const freeBlocksBefore = disk.getFreeBlocks();
        const blocksToFree = entryBefore.fileSize;

        disk.deleteFile(targetFile);

        const dirAfter = disk.getDirectory();
        expect(dirAfter.find(e => e.fileName === targetFile)).toBeUndefined();
        expect(dirAfter.length).toBe(dirBefore.length - 1);
        expect(disk.getFreeBlocks()).toBe(freeBlocksBefore + blocksToFree);
    });

    test('write then delete then write reuses space', () => {
        const disk = new D64(new Uint8Array(diskData));
        const initialFreeBlocks = disk.getFreeBlocks();

        const testData = new Uint8Array(254); // 1 block
        testData.fill(0xAA);
        disk.writeFile('TEMP  /PRG', testData);
        expect(disk.getFreeBlocks()).toBe(initialFreeBlocks - 1);

        disk.deleteFile('TEMP  /PRG');
        expect(disk.getFreeBlocks()).toBe(initialFreeBlocks);

        const testData2 = new Uint8Array(254);
        testData2.fill(0xBB);
        disk.writeFile('TEMP2 /PRG', testData2);
        expect(disk.getFreeBlocks()).toBe(initialFreeBlocks - 1);

        const entry = disk.getDirectory().find(e => e.fileName === 'TEMP2 /PRG');
        expect(entry).toBeDefined();
        expect(entry.fileSize).toBe(1);

        expect(Buffer.from(disk.readFile('TEMP2 /PRG'))).toEqual(Buffer.from(testData2));
    });
});

describe('d64lib - filenames keep their real spaces', () => {
    // A 1541 name ends at the first $A0 pad byte; every byte before it counts,
    // real spaces included. Trimming used to turn " Y O U/PRG" (Fabian Del
    // Priore's disk 6B) into "Y O U/PRG", which renamed it on the next save.
    const base = new Uint8Array(readFileSync(TEST_DISK));
    const data = new Uint8Array([1, 2, 3, 4]);

    function rawNameOf(disk, name) {
        // Directory entries are 32 bytes on track 18 from sector 1; name at +5..+20.
        let t = 18, s = 1;
        while (t) {
            const o = disk.getTrackSectorOffset(t, s);
            for (let i = 0; i < 8; i++) {
                const e = o + i * 32;
                if (disk.data[e + 2] && D64.petsciiToString(disk.data.subarray(e + 5, e + 21)) === name) {
                    return disk.data.slice(e + 5, e + 21);
                }
            }
            [t, s] = [disk.data[o], disk.data[o + 1]];
        }
        return null;
    }

    test('a leading space survives decoding', () => {
        const raw = new Uint8Array(16).fill(0xA0);
        raw.set([0x20, 0x59, 0x20, 0x4F], 0);   // " Y O"
        expect(D64.petsciiToString(raw)).toBe(' Y O');
    });

    test('a name ends at the first $A0, padding excluded', () => {
        const raw = new Uint8Array(16).fill(0xA0);
        raw.set([0x41, 0x42], 0);
        expect(D64.petsciiToString(raw)).toBe('AB');
        expect(D64.petsciiToString(new Uint8Array(16).fill(0xA0))).toBe('');
    });

    test('write, list, read and re-save keep the leading space byte-for-byte', () => {
        const disk = new D64(new Uint8Array(base));
        disk.writeFile(' Y O U/PRG', data);
        expect(disk.getDirectory().map(e => e.fileName)).toContain(' Y O U/PRG');
        const before = rawNameOf(disk, ' Y O U/PRG');
        expect(before[0]).toBe(0x20);

        // Lookups stay lenient: with or without the leading space.
        expect(Array.from(disk.readFile(' Y O U/PRG'))).toEqual([1, 2, 3, 4]);
        expect(Array.from(disk.readFile('Y O U/PRG'))).toEqual([1, 2, 3, 4]);

        // Re-save under the name the directory reports: the bytes must not change.
        const listed = disk.getDirectory().find(e => e.fileName.trim() === 'Y O U/PRG').fileName;
        disk.deleteFile(listed);
        disk.writeFile(listed, data);
        expect(Array.from(rawNameOf(disk, ' Y O U/PRG'))).toEqual(Array.from(before));
    });
});

describe('d64lib - normalizeImage (error-info images)', () => {
    // Transfer tools often append one read-result byte per sector (683 for 35
    // tracks, 768 for 40). gmc64 keeps only the sector data.
    const disk = new Uint8Array(readFileSync(TEST_DISK));

    test('plain 35- and 40-track images pass through unchanged', () => {
        expect(D64.normalizeImage(disk)).toBe(disk);
        const forty = new Uint8Array(196608);
        expect(D64.normalizeImage(forty)).toBe(forty);
    });

    test('error-info tail is stripped, leaving identical sector data', () => {
        for (const [extra, base] of [[683, disk], [768, new Uint8Array(196608).fill(7)]]) {
            const withErrors = new Uint8Array(base.length + extra);
            withErrors.set(base);
            withErrors.fill(5, base.length);   // 5 = data block checksum error
            const out = D64.normalizeImage(withErrors);
            expect(out.length).toBe(base.length);
            expect(Buffer.from(out).equals(Buffer.from(base))).toBe(true);
            // idempotent: normalising the result changes nothing
            expect(D64.normalizeImage(out)).toBe(out);
        }
    });

    test('an error-info image reads the same directory as its plain image', () => {
        const withErrors = new Uint8Array(disk.length + 683);
        withErrors.set(disk);
        withErrors.fill(1, disk.length);       // 1 = sector read OK
        const a = new D64(disk).getDirectory().map(e => e.fileName);
        const b = new D64(D64.normalizeImage(withErrors)).getDirectory().map(e => e.fileName);
        expect(b).toEqual(a);
    });

    test('non-standard sizes are rejected', () => {
        for (const n of [0, 174847, 174849, 175530, 196607, 197377]) {
            expect(D64.normalizeImage(new Uint8Array(n))).toBeNull();
        }
    });
});
