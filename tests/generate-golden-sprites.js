/**
 * Golden file generator for SpriteGroup tests
 *
 * Loads sprites from test disk and saves their parsed structure as golden reference files.
 *
 * Usage: node tests/generate-golden-sprites.js
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load dependencies (they populate globalThis)
await import('../js/c64lib.js');
await import('../js/d64lib.js');
await import('../js/gmSprite.js');

const { D64, SpriteGroup } = globalThis;

const GOLDEN_DIR = join(__dirname, 'golden');
const DISKS_DIR = join(__dirname, 'disks');

// Test sprites from the IP-clean fixture disk.
const TEST_SPRITES = [
    { name: 'PLAYER/SPR', desc: 'single-part multicolor (8 frames)' },
    { name: 'ALIENS/SPR', desc: '2-part multicolor (6 frames per part)' }
];

// Ensure golden directory exists
mkdirSync(GOLDEN_DIR, { recursive: true });

// Load disk
console.log('\n=== Loading gmc64-test.d64 ===');
const diskData = new Uint8Array(readFileSync(join(DISKS_DIR, 'gmc64-test.d64')));
const disk = new D64(diskData);

// Extract and serialize each sprite
for (const spriteInfo of TEST_SPRITES) {
    console.log(`\nProcessing: ${spriteInfo.name} (${spriteInfo.desc})`);

    const fileData = disk.readFile(spriteInfo.name);
    if (!fileData) {
        console.log(`  ERROR: File not found`);
        continue;
    }
    console.log(`  File size: ${fileData.length} bytes`);

    // Parse the sprite
    const sprite = new SpriteGroup(fileData);

    // Create a serializable representation of the sprite
    // (excluding rendered frames which are derived data)
    const goldenData = {
        name: sprite.name,
        x: sprite.x,
        y: sprite.y,
        header: sprite.header,
        parts: sprite.parts.map(part => ({
            name: part.name,
            offsetX: part.offsetX,
            offsetY: part.offsetY,
            recordSize: part.recordSize,
            imageData: part.imageData.map(frame => Buffer.from(frame).toString('base64'))
        }))
    };

    // Save the golden file
    const safeName = spriteInfo.name.replace(/\s+/g, '_').replace('/', '-');
    const goldenPath = join(GOLDEN_DIR, `sprite-${safeName}.json`);
    writeFileSync(goldenPath, JSON.stringify(goldenData, null, 2));

    // Log summary
    const { header } = sprite;
    console.log(`  ${sprite.parts.length} parts, ${header.numFrames} frames, ${header.isMultiColor ? 'multicolor' : 'hi-res'}, ` +
        `${header.xDouble ? '2x' : '1x'}W ${header.yDouble ? '2x' : '1x'}H`);
    console.log(`  Saved: ${goldenPath}`);
}

console.log('\nGolden sprite files generated.');
