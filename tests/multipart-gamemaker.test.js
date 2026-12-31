/**
 * Multi-part sprites, checked against real GameMaker.
 *
 * golden/multipart-gamemaker.json holds 110 short instruction sequences and what GameMaker 1.0
 * did with each, read from the C64's sprite registers in an emulator. They cover the awkward
 * cases: missing parts, parts without a main, one part swapped out and given back, clears,
 * colours, animation, reading positions back. The sprites are test art made for this.
 *
 * Unlike the other golden files this one can't be regenerated from gmc64, and must not be:
 * it says what gmc64 should do, not what it does.
 *
 * KNOWN_DIFFERENT lists the sequences gmc64 doesn't get right yet. Each is checked to still
 * differ, so fixing one fails the test until its name is taken off the list.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'fs';
import { bootstrap, MockScreen } from '../tools/node-bootstrap.mjs';

const gm = await bootstrap({ withRuntime: true });
globalThis.c64Screen = { WIDTH: 320, HEIGHT: 200 };

const golden = JSON.parse(readFileSync(new URL('./golden/multipart-gamemaker.json', import.meta.url)));

const KNOWN_DIFFERENT = new Set([
    'A1 main only',
    'A2 main + part 2 only',
    'A3 main + parts 3,4 (2 deleted)',
    'A4 parts only, main deleted',
    'A5 part alone in slot 1',
    'A6 parts before main',
    'A7 parts in wrong order',
    'A8 same part twice',
    'A9 part far away',
    'A10 parts after another main',
    'A11 other family part',
    'B3 clear part 2 and restore',
    'B4 clear main',
    'B5 clear main then all again',
    'B6 replace main by single',
    'B7 replace by duo',
    'B8 replace by duo, main line only',
    'B11 wrong part then right',
    'B13 main copy into part slot',
    'B14 big, back from single',
    'B15 shorter main then stale parts placed',
    'C2 read positions',
    'D5 clear main while moving',
    'D6 replace main while moving',
    'D7 single replaced while moving',
    'D8 part slot had own movement first',
    'E14 clear then assign',
    'F4 colour then re-issue main',
    'F6 colour single then swap',
    'F8 under main',
    'F9 under part',
    'F10 under main before parts',
    'F11 under, override, restore',
    'G2 other sprite on part 4',
    'H1 speed told to linked part, then override',
    'H5 override moves, then restored, then override again',
    'H8 main coloured, swapped, back',
    'H9 parts frozen: read and place',
    'H10 frozen parts keep animating?',
    'H11 frozen parts: colour main',
    'H12 frozen parts: clear main',
    'H13 frozen part re-linked by blank first',
    'H14 main re-issued only',
    'H15 parts only, slot 1 moving/animating/coloured',
    'H16 parts only, clear 1',
    'H17 parts only, clear 2',
    'H18 parts only then single main',
    'H19 main, single over it, then parts',
    'H20 same main in two slots, share one part line',
    'H25 clear keeps speed',
    'H26 clear position values',
    'H27 clear part values',
    'H28 swap main big->duo keeps speed/anim',
    'H29 under on main then override etc',
    'H33 part 4 before parts 2,3; late parts while moving',
    'H34 late part joins mid-animation',
    'H35 shared: slot 1 sprite changes',
    'H37 duo cleared, stale parts of big',
]);

// === The test sprites, as a program would hold them ===
// `index` maps the names used in the sequences ("big" = whole sprite's main, "big2" = its part 2)
// to mediaStore indices; `imageNames` maps a frame's 63 pixel bytes to "big2.1" (part 2, frame 1).
const mediaStore = [null];
const index = {};
const imageNames = new Map([[Array(63).fill(0).join(), 'empty']]);
for (const [name, b64] of Object.entries(golden.sprites)) {
    const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
    const sprite = new gm.gmSprite(bytes);
    const mainIndex = mediaStore.length;
    sprite.sprite.forEach((part, p) => {
        index[p ? name + (p + 1) : name] = mediaStore.length;
        mediaStore.push(p === 0
            ? { name: name.padEnd(6), type: 'sprite', sprite, spriteFileData: bytes, quadIndex: 0 }
            : { name: '-' + name.slice(0, 5), type: 'sprite', sprite: null, spriteFileData: null, quadIndex: p, parentMediaIndex: mainIndex });
        part.imageData.forEach((data, f) => {
            const key = Array.from(data.slice(0, 63)).join();
            if (!imageNames.has(key)) imageNames.set(key, `${name}${p + 1}.${f + 1}`);
        });
    });
}

// What each of the 8 hardware sprites shows, in the recording's terms: null, or
// { img, x (GM x doubled, wraps at 512), y, col, mc, xx, yy, under }.
function hardwareSprites(vm) {
    const out = Array(8).fill(null);
    // Highest slot first, so where two sprites claim one slot the lower-numbered one is
    // reported, as it would be drawn on top. `also` marks the clash: a C64 can't do that.
    for (let i = 7; i >= 0; i--) {
        const slot = vm.sprites[i];
        const sprite = slot.spriteInstance;
        if (!slot.visible || !sprite) continue;
        sprite.sprite.forEach((part, p) => {
            if (slot.skipQuads?.has(p) || i + p > 7) return;
            const data = part.imageData[slot.animFrame % part.imageData.length];
            const img = imageNames.get(Array.from(data.slice(0, 63)).join());
            if (img === 'empty') return;
            const main = sprite.sprite[0];
            out[i + p] = {
                img,
                x: Math.round((slot.x + (p ? part.xPosition : 0)) * 2) & 511,
                y: Math.round(slot.y + (p ? part.yPosition : 0)) & 255,
                col: sprite.getColor(1),
                mc: +!!main.isMultiColor, xx: +!!main.xDouble, yy: +!!main.yDouble,
                under: slot.overUnder,
                also: out[i + p] !== null,
            };
        });
    }
    return out;
}

// === Playing a sequence ===
const VALUE_VAR = 22, RESULT_VAR = 18;    // which program variables is arbitrary
const SET_OPCODES = { x: 0x20, y: 0x22, dir: 0x24, speed: 0x26, anim: 0x2A, color: 0x30 };
const REFRESHES_PER_SECOND = 59.94;

function play(steps) {
    const vm = new gm.gmVM(new MockScreen(), {});
    const blank = { label: 0, arg1: 0, arg2: 0, opcode: 0, instructionName: '' };
    vm.loadProgram(gm.buildAST({ instructions: [blank], mediaStore, labelMap: {}, dataTables: [] }), null);
    vm.mediaStore = mediaStore;
    vm.running = true;

    let evenRefresh = false;
    const refresh = (count) => {
        for (let i = 0; i < count; i++) {
            vm.updateSpritePositions();
            evenRefresh = !evenRefresh;
            vm.advanceSpriteAnimations(evenRefresh);
        }
    };
    const exec = (opcode, arg1, arg2) => vm.executeInstruction({ opcode, arg1, arg2, label: 0 });

    const seen = {};
    for (const [command, value, repeat] of steps) {
        if (command === 'wait') { refresh(Math.round(value * REFRESHES_PER_SECOND)); continue; }
        if (command === 'snap') { refresh(7); seen[value] = hardwareSprites(vm); continue; }   // 7: the recorder's own delay
        if (command === 'shot') continue;   // a screenshot in the recording run

        const reading = command === 'get';
        if (!reading && value !== undefined) vm.setVar(VALUE_VAR, value);
        const [who, what, arg] = (reading ? value : command).split(' ');
        const slot = who[1] - 1;
        const report = (result) => { seen['get ' + value + (repeat ? ' #' + repeat : '')] = result; };

        if (what === 'is') exec(0x27, slot, index[arg]);
        else if (what === 'clear') exec(0x67, 0, slot);
        else if (what in SET_OPCODES) exec(SET_OPCODES[what], slot, VALUE_VAR);
        else if (what === 'always' || what === 'once') exec(0x65, slot, what === 'once' ? 1 : 0);
        else if (what === 'over' || what === 'under') exec(0x59, slot, what === 'under' ? 1 : 0);
        else if (what === 'getx' || what === 'gety') {
            exec(what === 'getx' ? 0x2C : 0x2D, RESULT_VAR, slot);
            report(vm.getVar(RESULT_VAR));
        } else if (what === 'hit') report(+vm.checkSpriteHitAnyone(slot));
        else if (who === 'shared2' || who === 'shared3') exec(0x32, who === 'shared2' ? 1 : 2, VALUE_VAR);
        else throw new Error('unknown command: ' + command + ' ' + value);

        refresh(2);   // the driver's loop takes just over one refresh per instruction
    }
    return seen;
}

// === Comparing ===
// The test art gives each part its own colour 1, which GameMaker shows and gmc64 doesn't.
// No real sprite does that (0 of the 402 multi-part sprites on known disks), so a part's own
// colour counts as equal to its main's.
const NATIVE_COLOR = { big1: 2, big2: 5, big3: 6, big4: 7, duo1: 8, duo2: 13 };
const MAIN_COLOR = { big: 2, duo: 8 };
const colorOf = (s) => {
    const part = s.img.split('.')[0];
    return NATIVE_COLOR[part] === s.col ? MAIN_COLOR[part.slice(0, 3)] : s.col;
};
const distance = (a, b, mask) => Math.min((a - b) & mask, (b - a) & mask);   // on a wrapping axis

// GameMaker was sampled by the clock, so where sprites move or animate a snapshot can be a
// few refreshes off; those sequences get position slack (screen pixels).
const MOVING = /^[DE]|^(H1|H2|H4|H5|H9|H10|H15|H23|H24|H28|H33|H34|H38)\b/;

function differences({ name, gamemaker }, seen) {
    const slackX = MOVING.test(name) ? 24 : 1, slackY = MOVING.test(name) ? 18 : 1;
    const out = [];
    for (const [label, want] of Object.entries(gamemaker)) {
        const got = seen[label];
        if (typeof want === 'number') {
            if (want !== got) out.push(`${label}: GameMaker ${want}, gmc64 ${got}`);
            continue;
        }
        want.forEach((w, s) => {
            const g = got[s];
            if (!w && !g) return;
            const where = `${label}, sprite ${s + 1}`;
            if (!w || !g) { out.push(`${where}: GameMaker ${w?.img ?? 'nothing'}, gmc64 ${g?.img ?? 'nothing'}`); return; }
            const wrong = [];
            if (w.img !== g.img) wrong.push('img');
            if (distance(w.x, g.x, 511) > slackX) wrong.push('x');
            if (distance(w.y, g.y, 255) > slackY) wrong.push('y');
            if (colorOf(w) !== colorOf(g)) wrong.push('col');
            wrong.push(...['mc', 'xx', 'yy', 'under'].filter(k => w[k] !== g[k]));
            for (const k of wrong) out.push(`${where} ${k}: GameMaker ${w[k]}, gmc64 ${g[k]}`);
            if (g.also) out.push(`${where}: gmc64 shows two sprites in one slot`);
        });
    }
    return out;
}

describe('multi-part sprites behave as in GameMaker', () => {
    test('every KNOWN_DIFFERENT name is a recorded sequence', () => {
        const names = new Set(golden.scenarios.map(s => s.name));
        expect([...KNOWN_DIFFERENT].filter(n => !names.has(n))).toEqual([]);
    });

    for (const scenario of golden.scenarios) {
        const known = KNOWN_DIFFERENT.has(scenario.name);
        test(scenario.name + (known ? ' (known to differ)' : ''), () => {
            const diffs = differences(scenario, play(scenario.steps));
            if (known) expect(diffs, 'now matches GameMaker: take it off KNOWN_DIFFERENT').not.toEqual([]);
            else expect(diffs).toEqual([]);
        });
    }
});
