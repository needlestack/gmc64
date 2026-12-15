// tools/archive-build-original-disks.mjs
//
// Build the hosted copy of every original archive disk: the disk is the site's unit (one
// page per disk), so each copy keeps the original's GameMaker files, in the original
// directory order, under the original disk name and ID. What it leaves out, and why:
//
//   - Standalones (191-block memory images with GameMaker's runtime inside) are never
//     copied. Each is converted the way the program editor loads one (standaloneToPRG +
//     standaloneToScenes, then programToFiles, as tools/archive-build-disks.mjs does) and
//     the program and its assets take the standalone's place in the directory.
//   - Anything that isn't a GameMaker file (BASIC, loaders, fast-loaders, GameMaker's own
//     system files, other people's commercial software) is left off. Every omission is
//     recorded, so the disk page can still list it in the original directory.
//
// The copy is a fresh image (D64.createEmpty), not the original with files deleted: a
// scratched file's sectors still hold its bytes, and the originals carry leftovers of
// earlier files (standalones included) in their free space.
//
// Usage:
//   node tools/archive-build-original-disks.mjs --staging <dir> --out <dir>
//   Source disks: <staging>/disks/index.json, written by the archive repo's
//   tools/stage_disks.py: Bagnall's disks and the contributed ones.
//
// Output (<out>/):
//   <id>.d64     the hosted copy
//   disks.json   per source disk: id, file, sha256, disk name/ID, the original directory
//                with each entry's fate (included / converted / omitted + reason), the
//                programs on the copy, and any media a program can't find on the copy
//                that it could find on the original (should be none).

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, resolve, basename } from 'path';
import { createHash } from 'crypto';
import { bootstrap } from './node-bootstrap.mjs';

function parseArgs(argv) {
    const o = {};
    for (let i = 0; i < argv.length; i += 2) {
        const [k, v] = [argv[i], argv[i + 1]];
        if (k === '--staging') o.staging = resolve(v);
        else if (k === '--out') o.out = resolve(v);
        else throw new Error(`unknown argument ${k}`);
    }
    if (!o.staging || !o.out) throw new Error('need --staging and --out');
    return o;
}

// Page id for a disk: its file name, prefixed with the archive's when the file name says
// nothing by itself ("DISK05A.D64" in delpriore.rar -> delpriore-disk05a; zelda.d64 -> zelda).
const slug = (s) => s.toLowerCase().replace(/\.(d64|zip|rar)$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function diskPageId(archive, disk) {
    const a = slug(basename(archive)), d = disk ? slug(basename(disk)) : a;
    return /^disk/.test(d) ? `${a}-${d}` : d;
}

const GM_EXTS = new Set(['PRG', 'SPR', 'SND', 'SNG', 'PIC']);
const gmExt = (name) => {
    const m = /\/([A-Z]{3})\s*$/i.exec(name);
    return m && GM_EXTS.has(m[1].toUpperCase()) ? m[1].toUpperCase() : null;
};
// A standalone starts with its load address, $0302 (the self-launch vector): the same
// sniff gmTools.initFromUrl uses.
const isStandalone = (b) => b && b.length >= 2 && b[0] === 0x02 && b[1] === 0x03;
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const { D64, parseProgramData } = await bootstrap();
    const { standaloneToPRG, standaloneToScenes, programToFiles } = globalThis;
    const index = JSON.parse(readFileSync(join(opts.staging, 'disks', 'index.json'), 'utf8'));
    mkdirSync(opts.out, { recursive: true });

    // Programs whose media can't be found, as names, given a way to read files.
    const missingMedia = (prg, read) => {
        globalThis.loadFileByName = (n) => { try { return read(n); } catch { return null; } };
        try { return (parseProgramData(prg).missingScenes || []).map(m => m.name.trim()); }
        catch (e) { return [`(unparseable: ${e.message})`]; }
    };

    const out = {};
    const ids = new Set();
    let problems = 0;
    for (const [key, src] of Object.entries(index)) {
        const [archive, disk] = key.split('::');
        // A contributed disk names its own id (catalog/contributed.json, via stage_disks.py);
        // the reconstructed archives' ids come from their file names.
        const id = src.id || diskPageId(archive, disk);
        if (ids.has(id)) throw new Error(`two disks would be ${id}`);
        ids.add(id);

        const raw = new Uint8Array(readFileSync(join(opts.staging, src.path)));
        const orig = new D64(D64.normalizeImage(raw) || raw);
        const bam = D64._getTrackSectorOffset(D64.DIR_TRACK, 0);
        const diskName = orig.getDiskName();
        const diskId = String.fromCharCode(orig.data[bam + 162], orig.data[bam + 163]);
        const copy = D64.createEmpty(diskName, diskId);
        const written = new Map();   // name (trimmed, upper) -> bytes
        const directory = [];
        const notes = [];
        const key6 = (n) => n.trim().toUpperCase();
        // The disk's own GameMaker files win every name: a converted standalone earlier in
        // the directory must not take a name from one later on (Paul's BRUINS standalone
        // sits before his editable BRUINS/PRG).
        const own = new Map();
        for (const f of orig.getDirectory()) {
            if (!gmExt(f.fileName) || !f.fileSize || own.has(key6(f.fileName))) continue;
            try { const b = orig.readFile(f.fileName); if (b) own.set(key6(f.fileName), b); } catch { /* damaged */ }
        }

        const write = (name, bytes) => {
            const k = name.trim().toUpperCase();
            if (written.has(k)) {
                if (sameBytes(written.get(k), bytes)) return 'duplicate (identical)';
                return 'name taken by a different file';
            }
            copy.writeFile(name, bytes, D64.FILE_TYPE_PRG);
            written.set(k, bytes);
            return null;
        };

        for (const f of orig.getDirectory()) {
            const entry = { name: f.fileName, blocks: f.fileSize, type: f.fileType };
            directory.push(entry);
            let bytes = null;
            try { bytes = f.fileSize ? orig.readFile(f.fileName) : null; } catch { /* damaged chain */ }
            if (!f.fileSize) { entry.status = 'omitted'; entry.reason = 'empty entry'; continue; }
            if (!bytes) { entry.status = 'omitted'; entry.reason = 'unreadable (damaged on the original)'; continue; }

            if (gmExt(f.fileName)) {
                const clash = write(f.fileName, bytes);
                entry.status = clash ? 'omitted' : 'included';
                if (clash) { entry.reason = clash; if (clash !== 'duplicate (identical)') notes.push(`${f.fileName}: ${clash}`); }
            } else if (isStandalone(bytes)) {
                try {
                    const scenes = standaloneToScenes(bytes);
                    const prg = standaloneToPRG(bytes);
                    globalThis.loadFileByName = (n) => scenes[n] || null;
                    // GameMaker names are six characters; a standalone's name can be longer.
                    const name = f.fileName.trim().toUpperCase().slice(0, 6);
                    const { files, skipped } = programToFiles(parseProgramData(prg), name, prg);
                    const progFile = files.find(cf => cf.kind === 'program');
                    if (own.has(key6(progFile.fileName))) {
                        // A built copy of a program that's on the disk in editable form.
                        entry.status = 'omitted';
                        entry.reason = `built copy of ${progFile.fileName.trim()}, which is on this disk`;
                        continue;
                    }
                    entry.status = 'converted';
                    entry.became = [];
                    entry.uses_disk_version = [];
                    for (const cf of files) {
                        const k = key6(cf.fileName);
                        if (own.has(k)) {
                            // The disk has its own file by this name; the program will load that one.
                            if (!sameBytes(own.get(k), cf.data)) entry.uses_disk_version.push(cf.fileName);
                            continue;
                        }
                        const clash = write(cf.fileName, cf.data);
                        if (!clash || clash === 'duplicate (identical)') entry.became.push(cf.fileName);
                        else notes.push(`${f.fileName} -> ${cf.fileName}: ${clash}`);
                    }
                    if (entry.uses_disk_version.length) notes.push(`${f.fileName.trim()} uses this disk's ${entry.uses_disk_version.map(n => n.trim()).join(', ')} (differs from the one built in)`);
                    else delete entry.uses_disk_version;
                    if (skipped.length) notes.push(`${f.fileName}: conversion skipped ${skipped.map(s => s.fileName.trim()).join(', ')}`);
                } catch (e) {
                    entry.status = 'omitted';
                    entry.reason = `standalone that didn't convert (${e.message})`;
                    notes.push(`${f.fileName}: ${entry.reason}`);
                }
            } else {
                entry.status = 'omitted';
                entry.reason = 'not a GameMaker file';
            }
        }

        // Every program on the copy should find everything it found on the original.
        const programs = copy.getDirectory().filter(f => gmExt(f.fileName) === 'PRG').map(f => f.fileName);
        const lost = {};
        for (const p of programs) {
            const prg = copy.readFile(p);
            const onCopy = missingMedia(prg, (n) => copy.readFile(n));
            const wasOrig = orig.getDirectory().some(f => f.fileName === p)
                ? missingMedia(prg, (n) => orig.readFile(n)) : onCopy;   // converted: nothing to compare with
            const newly = onCopy.filter(n => !wasOrig.includes(n));
            if (newly.length) lost[p] = newly;
        }
        if (Object.keys(lost).length) { notes.push(`media lost: ${JSON.stringify(lost)}`); problems++; }

        const bytes = copy.getData();
        writeFileSync(join(opts.out, `${id}.d64`), bytes);
        out[key] = {
            id, file: `${id}.d64`, sha256: createHash('sha256').update(bytes).digest('hex'),
            disk_name: diskName, disk_id: diskId,
            // The original's own hash (stage_disks.py's), beside the copy's: a disk read from
            // the gmc64 repo can then be checked against that repo's current file.
            source: { archive, disk: disk || null, sha256: src.sha256 },
            programs, directory, media_lost: lost, free_blocks: copy.getFreeBlocks(),
        };
        const c = (s) => directory.filter(e => e.status === s).length;
        console.log(`${id.padEnd(22)} ${String(c('included')).padStart(3)} kept  ${String(c('converted')).padStart(2)} converted  ${String(c('omitted')).padStart(3)} left off  ${String(programs.length).padStart(2)} programs${notes.length ? '  — ' + notes.join('; ') : ''}`);
    }
    writeFileSync(join(opts.out, 'disks.json'), JSON.stringify(out, null, 1));
    console.log(`${Object.keys(out).length} disks; ${problems} with lost media`);
    if (problems) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
