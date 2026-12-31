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
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'fs';
import { bootstrap, MockScreen } from '../tools/node-bootstrap.mjs';

const gm = await bootstrap({ withRuntime: true });
globalThis.c64Screen = { WIDTH: 320, HEIGHT: 200 };

const golden = JSON.parse(readFileSync(new URL('./golden/multipart-gamemaker.json', import.meta.url)));

// === The test sprites, as a program would hold them ===
// `index` maps the names used in the sequences ("big" = whole sprite's main, "big2" = its part 2)
// to mediaStore indices; `imageNames` maps a frame's 63 pixel bytes to "big2.1" (part 2, frame 1).
const mediaStore = [null];
const index = {};
const imageNames = new Map([[Array(63).fill(0).join(), 'empty']]);
for (const [name, b64] of Object.entries(golden.sprites)) {
    const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
    const group = new gm.SpriteGroup(bytes);
    let at = 5;   // past the signature
    group.parts.forEach((part, p) => {
        index[p ? name + (p + 1) : name] = mediaStore.length;
        // Cut from the file rather than group.records(), which gives every part the main's
        // colours. GameMaker's parts always agree on them; this test art gives each its own.
        mediaStore.push(gm.spriteAsset(bytes.slice(at, at += part.recordSize)));
        part.imageData.forEach((data, f) => {
            const key = Array.from(data.slice(0, 63)).join();
            if (!imageNames.has(key)) imageNames.set(key, `${name}${p + 1}.${f + 1}`);
        });
    });
}

// What each of the 8 hardware sprites shows, in the recording's terms: null, or
// { img, x (GM x doubled, wraps at 512), y, col, mc, xx, yy, under }.
function hardwareSprites(vm) {
    return vm.sprites.map((slot, i) => {
        if (!slot.asset) return null;
        const { sprite } = slot.asset;
        const data = sprite.imageData[vm.spriteFrame(i)];
        const img = imageNames.get(Array.from(data.slice(0, 63)).join());
        if (img === 'empty') return null;
        const { x, y } = vm.spritePosition(i);
        return {
            img,
            x: Math.round(x * 2) & 511,
            y: Math.round(y) & 255,
            col: vm.spriteColors(i)[1],
            mc: +sprite.header.isMultiColor, xx: +sprite.header.xDouble, yy: +sprite.header.yDouble,
            under: slot.overUnder,
        };
    });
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
const distance = (a, b, mask) => Math.min((a - b) & mask, (b - a) & mask);   // on a wrapping axis

// GameMaker was sampled by the clock, so where sprites move or animate a snapshot can be a
// few refreshes off; those sequences get position slack (in screen pixels).
const MOVING = /^[DE]|^(H1|H2|H4|H5|H9|H10|H15|H23|H24|H25|H28|H33|H34|H38)\b/;

function differences({ name, gamemaker }, seen) {
    const slackX = MOVING.test(name) ? 24 : 1, slackY = MOVING.test(name) ? 18 : 1;
    const out = [];
    for (const [label, want] of Object.entries(gamemaker)) {
        const got = seen[label];
        if (typeof want === 'number') {
            const slack = label.includes('getx') ? slackX / 2 : slackY;   // read back in fat pixels
            if (MOVING.test(name) ? distance(want, got, 255) > slack : want !== got) out.push(`${label}: GameMaker ${want}, gmc64 ${got}`);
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
            if (w.col !== g.col) wrong.push('col');
            wrong.push(...['mc', 'xx', 'yy', 'under'].filter(k => w[k] !== g[k]));
            for (const k of wrong) out.push(`${where} ${k}: GameMaker ${w[k]}, gmc64 ${g[k]}`);
        });
    }
    return out;
}

describe('multi-part sprites behave as in GameMaker', () => {
    for (const scenario of golden.scenarios) {
        test(scenario.name, () => {
            expect(differences(scenario, play(scenario.steps))).toEqual([]);
        });
    }
});

// Colours 2 and 3 are one pair for the whole screen. Recorded the same way as the sequences above,
// with sprites whose shared colours differ: ONE has 1,15, DUO 5,7, and WID, a hi-res sprite, 6,8.
describe('shared sprite colours behave as in GameMaker', () => {
    const asset = (name, color2, color3, isMultiColor = true) => gm.spriteAsset(gm.SpriteGroup.createBlank(
        { name, isMultiColor, gmColor2: color2, gmColor3: color3 }).records()[0]);
    const store = [null, asset('ONE', 1, 15), asset('DUO', 5, 7), asset('WID', 6, 8, false)];
    const [ONE, DUO, WID] = [1, 2, 3];
    const show = (sprite, media) => [0x27, sprite - 1, media], clear = (sprite) => [0x67, 0, sprite - 1];
    const set2 = [0x31, 1, 3], set3 = [0x31, 2, 4];

    test.each([
        ['nothing shown yet', [], [12, 9]],
        ['sprite 1 decides', [show(1, DUO)], [5, 7]],
        ['the lowest slot decides', [show(2, DUO), show(1, ONE)], [1, 15]],
        ['also when it has never shown a sprite', [show(2, DUO)], [12, 9]],
        ['a new sprite there changes them', [show(1, ONE), show(1, DUO)], [5, 7]],
        ['a cleared sprite still decides', [show(1, DUO), clear(1), show(2, ONE)], [5, 7]],
        ['a hi-res sprite passes it to the next slot', [show(1, WID), show(2, DUO)], [5, 7]],
        ['... and the next', [show(1, WID), show(2, WID), show(3, ONE), show(4, DUO)], [1, 15]],
        ['... used or not', [show(1, WID), show(3, DUO)], [12, 9]],
        ['hi-res over a cleared one, next slot decides', [show(1, DUO), clear(1), show(2, ONE), show(1, WID)], [1, 15]],
        ['set by the program before any sprite', [set2, set3, show(1, ONE)], [3, 4]],
        ['set by the program, they stay', [show(1, ONE), set2, set3, show(1, WID), show(1, DUO)], [3, 4]],
        ['one set, the other brought', [show(1, ONE), set2], [3, 15]],
    ])('%s', (_, steps, want) => {
        const vm = new gm.gmVM(new MockScreen(), {});
        vm.mediaStore = store;
        for (const [opcode, arg1, arg2] of steps) vm.executeInstruction({ opcode, arg1, arg2, label: 0 });
        expect(vm.sharedColors()).toEqual(want);
    });
});
