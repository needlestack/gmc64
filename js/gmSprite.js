// gmSprite.js — GameMaker sprites: Sprite and SpriteGroup
//
// === TWO KINDS OF THING ===
// The C64 has 8 hardware sprites, each 24×21 pixels. GameMaker lets a designer build a bigger
// sprite from up to 4 of them, positioned side by side. So there are two classes:
//
//   Sprite       One hardware sprite: its frames, and where it sits relative to part 1 of its
//                group. Most sprites are just this, on their own in a group of one.
//   SpriteGroup  A whole .SPR file as the designer sees it: 1-4 sprites (its "parts"), plus a
//                position.
//                This is what the sprite editor edits and what loads and saves.
//
// What all parts of a group have in common (size, mode, colours, animation length) lives in ONE
// `header` object that the group and every part point at. The file format repeats those values
// in each part's header; we store them once and write the copies on save, so they can't drift.
// No real sprite's copies disagree (checked across 1,200 sprites on known disks).
//
// === COLOURS ===
// `header.colors` holds C64 colour numbers (0-15), in the order of GM's UI:
//   0 = background (never drawn: it's the transparent pixel value)
//   1 = "Color 1", the sprite's own colour. The only one used in hi-res.
//   2, 3 = "Color 2" and "Color 3", shared by every sprite on screen (a VIC-II limit)
// That is NOT the order of the 2-bit pixel values: see PIXEL_VALUE_TO_COLOR.
// They become RGB only when a frame is drawn, so changing a colour costs nothing until then.
//
// === COORDINATES ===
// Drawing happens at the C64's true 320×200, and CSS scales the result up. A multicolor pixel is
// a 2×1 block there, a hi-res pixel 1×1, so both modes share one space and collision is simple.
//
// Positions and offsets are in "fat pixels" across (2 screen pixels) and lines down, for BOTH
// modes. The file stores the main position in hi-res pixels, also for both modes, so it is
// halved on load and doubled on save. Offsets are stored in fat pixels already.
//
// === FILE FORMAT ===
// A .SPR file is a 5-byte signature (1D 60 47 45 4B) and then one record per part. A record is
// a 32-byte header and its frames, 64 bytes each. A program holds the same records, one asset
// per part, without the signature.
//
// Record header (32 bytes):
//   [0-5]   Name, 6 screen-code characters. Parts 2-4 are "-" + the first 5 of the main's.
//   [6]     Always 0x01
//   [7]     Color 2 (pixel value 01). Stored in hi-res sprites too.
//   [8]     Color 3 (pixel value 11). Stored in hi-res sprites too.
//   [9]     Multicolor flag: 0 = hi-res, 1 = multicolor
//   [10]    Animation length - 1 (0-30)
//   [11]    X double (0/1)
//   [12]    Y double (0/1)
//   [13]    Background colour
//   [14]    Number of parts in the group - 1 (0-3)
//   [15-16] Size of this record, little-endian: 32 + 64 * frames stored. That can be more
//           frames than the animation length: hidden ones past the loop.
//   [17-18] X / Y offset from part 1, signed. Zero in part 1.
//   [19]    X position on screen, low byte, in hi-res pixels, of the sprite's RIGHT edge at
//           normal size (left + 24)
//   [20]    Y position + 50
//   [21]    Part 1 only: bit 4 = x position is over 255. The other bits look like a snapshot of
//           the VIC's x-MSB register from GM's editor (C0 on most originals); they're preserved,
//           not interpreted. Zero in parts 2-4, whose x simply wraps.
//   [22]    Which part this is (0-3)
//   [23]    Color 1 (pixel value 10; the drawing colour in hi-res)
//   [24-31] 0x00
//
// Frame (64 bytes, the last frame included):
//   [0-62]  21 rows of 3 bytes. Multicolor: 4 pixels per byte. Hi-res: 8.
//   [63]    Never drawn, but GM sometimes stores something here (08 in BOAT01/SPR), so it
//           round-trips.
//
// This was checked byte for byte against all 66 sprites on the original GameMaker S1/S2 disks
// (tests/gm-fidelity.test.js). An earlier version of this table had most offsets wrong; if you
// change it, re-run that test.

// Which of header.colors each multicolor pixel value shows. Value 0 is transparent.
const PIXEL_VALUE_TO_COLOR = [0, 2, 1, 3];

class Sprite {
    static WIDTH = 24;           // in 320×200 space; 12 fat pixels
    static HEIGHT = 21;
    static HEADER_BYTES = 32;
    static FRAME_BYTES = 64;     // 63 of pixels + 1 never drawn

    // header: { isMultiColor, xDouble, yDouble, numFrames, colors: [bg, 1, 2, 3] }, the object
    //         shared by every part of the group.
    // imageData: one Uint8Array per stored frame. There can be more than header.numFrames.
    constructor({ header, name, offsetX = 0, offsetY = 0, imageData = [] }) {
        this.header = header;
        this.name = name;
        this.offsetX = offsetX;     // from part 1, in fat pixels
        this.offsetY = offsetY;     // from part 1, in lines
        this.imageData = imageData;
        this._drawn = new Map();    // see getFrame
    }

    // Reads the record starting at `start`. Returns the part (with a header of its own) and the
    // rest of what the record says, which only means something to the group it came from.
    // A record that runs past the end of `bytes` gives a part with missing or short frames, not
    // an error: damaged files exist, and showing what is there beats refusing.
    static readRecord(bytes, start) {
        const at = (i) => bytes[start + i];
        const signed = (i) => at(i) < 128 ? at(i) : at(i) - 256;

        const recordSize = at(15) + (at(16) << 8);
        const storedFrames = (recordSize - Sprite.HEADER_BYTES) / Sprite.FRAME_BYTES;
        const imageData = [];
        let end = start + Sprite.HEADER_BYTES;
        for (let f = 0; f < storedFrames; f++) {
            imageData.push(bytes.slice(end, end + Sprite.FRAME_BYTES));
            end += Sprite.FRAME_BYTES;
        }

        const part = new Sprite({
            header: {
                isMultiColor: at(9) !== 0,
                xDouble: at(11) !== 0,
                yDouble: at(12) !== 0,
                numFrames: at(10) + 1,
                colors: [at(13), at(23), at(7), at(8)],
            },
            name: decodeString(bytes.slice(start, start + 6)),
            offsetX: signed(17),
            offsetY: signed(18),
            imageData,
        });
        return {
            part,
            end,
            partCount: at(14) + 1,
            flags21: at(21),
            // The file has the right edge, in hi-res pixels; we use the left, in fat pixels.
            x: (at(19) + ((at(21) & 0x10) ? 256 : 0) - 24) / 2,
            y: at(20) - 50,
        };
    }

    // The size of this part's record in a file or program.
    get recordSize() {
        return Sprite.HEADER_BYTES + this.imageData.length * Sprite.FRAME_BYTES;
    }

    // Size on screen in 320×200 pixels.
    get width() { return Sprite.WIDTH * (this.header.xDouble ? 2 : 1); }
    get height() { return Sprite.HEIGHT * (this.header.yDouble ? 2 : 1); }

    // The 2-bit (multicolor) or 1-bit (hi-res) value of the pixel at a 320×200 position inside
    // this part; 0 is transparent, and so is everything outside.
    pixelValueAt(frameIndex, x, y) {
        const data = this.imageData[frameIndex];
        if (!data || x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
        const col = Math.floor(x / (this.header.xDouble ? 2 : 1));   // 0-23
        const row = Math.floor(y / (this.header.yDouble ? 2 : 1));   // 0-20
        const byte = data[row * 3 + (col >> 3)];
        return this.header.isMultiColor
            ? (byte >> (6 - (col & 6))) & 0b11     // col & 6 = 2 × the fat pixel's place in the byte
            : (byte >> (7 - (col & 7))) & 0b1;
    }

    // A frame as { pixels, width, height }, pixels being RGBA with alpha 0 where transparent.
    // Null if there is no such frame.
    //
    // Drawn when first asked for, then kept per set of colours, so a sprite that flashes between
    // colours isn't redrawn each time. Changing colours therefore needs no invalidation, but
    // changing pixels, mode or size does: call forgetDrawnFrames().
    getFrame(frameIndex, colors = this.header.colors) {
        if (!this.imageData[frameIndex]) return null;
        // One number for the frame and the three colours that can show, 8 bits each.
        const key = frameIndex + colors[1] * 2 ** 8 + colors[2] * 2 ** 16 + colors[3] * 2 ** 24;
        let frame = this._drawn.get(key);
        if (!frame) {
            frame = this._drawFrame(frameIndex, colors);
            this._drawn.set(key, frame);
        }
        return frame;
    }

    forgetDrawnFrames() {
        this._drawn.clear();
    }

    _drawFrame(frameIndex, colors) {
        const { width, height } = this;
        const pixels = new Uint8Array(width * height * 4);   // zeroed, so transparent
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const value = this.pixelValueAt(frameIndex, x, y);
                if (value === 0) continue;
                const rgb = c64Palette[colors[this.header.isMultiColor ? PIXEL_VALUE_TO_COLOR[value] : 1]];
                const i = (y * width + x) * 4;
                pixels[i] = rgb[0];
                pixels[i + 1] = rgb[1];
                pixels[i + 2] = rgb[2];
                pixels[i + 3] = 255;
            }
        }
        return { pixels, width, height };
    }

    // Draws a frame into an RGBA buffer at a GameMaker position, leaving transparent pixels
    // alone. (putImageData can't do that: it replaces, so sprites are composited here and the
    // whole buffer is shown at once.)
    //
    // GM positions wrap at 256 both ways, so a sprite leaving one edge reappears at the other.
    // The visible area is x 12-171 (160 fat pixels) and y 50-249, hence:
    //   screen x = (GM x - 12) * 2      screen y = GM y - 50
    //
    // mask (optional) is for "sprite under colors 2/3": pixels are left out where the scene
    // shows one of the given palette indices.
    //   { indexBuffer, indexWidth, indexHeight, skipIndices: Set } with one byte per fat pixel
    blitToBuffer(target, targetWidth, targetHeight, gmX, gmY, frameIndex, mask = null, colors = this.header.colors) {
        const frame = this.getFrame(frameIndex, colors);
        if (!frame) return;

        const left = Math.floor(gmX), top = Math.floor(gmY);   // moving sprites have fractions
        const widthGm = frame.width / 2;    // fat pixels

        for (let row = 0; row < frame.height; row++) {
            const screenY = ((top + row) & 0xFF) - 50;
            if (screenY < 0 || screenY >= targetHeight) continue;

            for (let col = 0; col < widthGm; col++) {
                const fatX = ((left + col) & 0xFF) - 12;
                if (mask && fatX >= 0 && fatX < mask.indexWidth && screenY < mask.indexHeight &&
                    mask.skipIndices.has(mask.indexBuffer[screenY * mask.indexWidth + fatX])) continue;

                for (let half = 0; half < 2; half++) {   // the fat pixel's two screen pixels
                    const screenX = fatX * 2 + half;
                    if (screenX < 0 || screenX >= targetWidth) continue;
                    const src = (row * frame.width + col * 2 + half) * 4;
                    if (frame.pixels[src + 3] === 0) continue;
                    const dst = (screenY * targetWidth + screenX) * 4;
                    target[dst] = frame.pixels[src];
                    target[dst + 1] = frame.pixels[src + 1];
                    target[dst + 2] = frame.pixels[src + 2];
                    target[dst + 3] = 255;
                }
            }
        }
    }

    // How many frames to save: the whole animation, and past it as far as anything is stored.
    // Blank frames after that are dropped, as GM does; blank ones in the middle stay.
    // "Blank" here includes the undrawn 64th byte, which can hold a value in a frame that
    // shows nothing, so this is not a test for "looks empty".
    get framesToSave() {
        let count = this.imageData.length;
        while (count > 0 && !this.imageData[count - 1]?.some(byte => byte !== 0)) count--;
        return Math.max(this.header.numFrames, count);
    }
}

class SpriteGroup {
    static SIGNATURE = [0x1D, 0x60, 0x47, 0x45, 0x4B];
    static MAX_PARTS = 4;

    // fileData: a .SPR file, or a program's records joined up behind any 5 bytes (the signature
    // isn't checked).
    constructor(fileData) {
        if (!(fileData?.length >= SpriteGroup.SIGNATURE.length + Sprite.HEADER_BYTES)) {
            throw new Error('Not a sprite: too short to hold a header');
        }
        const records = [];
        let at = SpriteGroup.SIGNATURE.length;
        do {
            records.push(Sprite.readRecord(fileData, at));
            at = records[records.length - 1].end;
        } while (records.length < records[0].partCount);

        this.header = records[0].part.header;
        this.parts = records.map(record => record.part);
        for (const part of this.parts) part.header = this.header;
        this.parts[0].offsetX = this.parts[0].offsetY = 0;   // positions are relative to part 1

        this.x = records[0].x;    // screen position of part 1: fat pixels 0-159, lines 0-199
        this.y = records[0].y;
        this._flags21 = records[0].flags21;
    }

    // A new sprite with one part and blank frames.
    static createBlank({
        name = 'NEW', isMultiColor = true, xDouble = false, yDouble = false, numFrames = 1,
        bgColor = 0, gmColor1 = 2, gmColor2 = 1, gmColor3 = 3,
        xPosition = 100, yPosition = 100,
    } = {}) {
        const group = Object.create(SpriteGroup.prototype);   // skip the file-reading constructor
        group.header = { isMultiColor, xDouble, yDouble, numFrames, colors: [bgColor, gmColor1, gmColor2, gmColor3] };
        group.parts = [];
        group.x = xPosition;
        group.y = yPosition;
        group._flags21 = null;    // GM never wrote one: see serialize
        group._addBlankPart(0, 0, numFrames);
        group.setName(name);
        return group;
    }

    _addBlankPart(offsetX, offsetY, frameCount) {
        const imageData = Array.from({ length: frameCount }, () => new Uint8Array(Sprite.FRAME_BYTES));
        this.parts.push(new Sprite({ header: this.header, name: '', offsetX, offsetY, imageData }));
    }

    // === NAME ===
    get name() { return this.parts[0].name; }

    // Names every part, the way GM does: PLAYER, then -PLAYE for the rest.
    setName(name) {
        const padded = name.substring(0, 6).padEnd(6);
        this.parts.forEach((part, p) => { part.name = p === 0 ? padded : '-' + padded.substring(0, 5); });
    }

    // === WHAT ALL PARTS SHARE ===
    get isMultiColor() { return this.header.isMultiColor; }
    get xDouble() { return this.header.xDouble; }
    get yDouble() { return this.header.yDouble; }

    // Changes any of isMultiColor, xDouble, yDouble. Offsets and colours are left as they are.
    setShape(changes) {
        Object.assign(this.header, changes);
        this.markChanged();
    }

    // Switches between multicolor and hi-res as GM does, exchanging colours 1 and 2: the main
    // drawing colour is Color 2 in multicolor and Color 1 in hi-res.
    setMultiColorMode(isMultiColor) {
        if (isMultiColor === this.header.isMultiColor) return;
        const { colors } = this.header;
        [colors[1], colors[2]] = [colors[2], colors[1]];
        this.setShape({ isMultiColor });
    }

    // The length of the animation (1-31). Parts can store more frames than this.
    getNumFrames() { return this.header.numFrames; }
    setNumFrames(n) { this.header.numFrames = Math.max(1, Math.min(31, n | 0)); }

    // slot: 0 = background, 1-3 = GM's Color 1-3
    getColor(slot) { return this.header.colors[slot] ?? 0; }
    setColor(slot, c64Color) {
        if (slot in this.header.colors) this.header.colors[slot] = c64Color & 0x0F;
    }
    getPalette() { return [...this.header.colors]; }
    setPalette(colors) { this.header.colors = colors.slice(0, 4); }

    // === PARTS ===
    // Adds or removes parts at the end. New ones are blank, placed below, right of, and
    // diagonal to part 1.
    setPartCount(count) {
        const across = Sprite.WIDTH / 2 * (this.xDouble ? 2 : 1);   // fat pixels
        const down = Sprite.HEIGHT * (this.yDouble ? 2 : 1);
        const layout = [[0, 0], [0, down], [across, 0], [across, down]];
        while (this.parts.length < count) {
            const [x, y] = layout[this.parts.length];
            this._addBlankPart(x, y, this.parts[0].imageData.length);
        }
        this.parts.length = count;
        this.setName(this.name);
    }

    // Call after changing any part's imageData directly.
    markChanged() {
        for (const part of this.parts) part.forgetDrawnFrames();
    }

    // === DRAWING AND COLLISION ===
    getFrame(partIndex, frameIndex) {
        return this.parts[partIndex]?.getFrame(frameIndex) ?? null;
    }

    // Draws every part. Part 1 goes last because lower-numbered sprites are in front on a C64.
    // skipParts (optional) is a Set of part indices to leave out. See Sprite.blitToBuffer.
    blitToBuffer(target, targetWidth, targetHeight, gmX, gmY, frameIndex, skipParts = null, mask = null) {
        for (let p = this.parts.length - 1; p >= 0; p--) {
            if (skipParts?.has(p)) continue;
            const part = this.parts[p];
            part.blitToBuffer(target, targetWidth, targetHeight, gmX + part.offsetX, gmY + part.offsetY, frameIndex, mask);
        }
    }

    // A part's place given part 1's, both in 320×200 space.
    getPartPosition(partIndex, baseX, baseY) {
        const part = this.parts[partIndex];
        return { x: baseX + part.offsetX * 2, y: baseY + part.offsetY };
    }

    // The rectangle one part covers, in 320×200 space.
    getHitbox(partIndex, baseX, baseY) {
        const { width, height } = this.parts[partIndex];
        return { ...this.getPartPosition(partIndex, baseX, baseY), width, height, partIndex };
    }

    // The rectangles of one part, or of all of them (partIndex -1).
    getHitboxes(baseX, baseY, partIndex = -1) {
        const wanted = partIndex === -1 ? this.parts.keys() : [partIndex];
        return [...wanted].filter(p => p < this.parts.length).map(p => this.getHitbox(p, baseX, baseY));
    }

    // Is there a visible pixel here? x, y are 320×200 pixels from the part's top left.
    hasPixelAt(partIndex, frameIndex, x, y) {
        const part = this.parts[partIndex];
        return !!part && part.pixelValueAt(frameIndex, Math.floor(x), Math.floor(y)) !== 0;
    }

    // === SAVING ===
    // The group as a .SPR file.
    serialize() {
        const { header, parts } = this;
        const frameCounts = parts.map(part => part.framesToSave);
        const size = SpriteGroup.SIGNATURE.length + frameCounts.reduce(
            (sum, count) => sum + Sprite.HEADER_BYTES + count * Sprite.FRAME_BYTES, 0);
        const data = new Uint8Array(size);   // zeroed, and stores negative offsets as signed bytes
        data.set(SpriteGroup.SIGNATURE);

        // Back to the file's right edge in hi-res pixels. Offsets are fat pixels in both modes,
        // so they're doubled in both (GM does: the hi-res CTITLE and BOOM only match that way).
        const mainX = this.x * 2 + 24, mainY = this.y + 50;
        const absoluteX = parts.map(part => mainX + part.offsetX * 2);

        // Byte 21: a sprite GM saved keeps GM's other bits; a new one gets our best guess.
        let flags21 = this._flags21 ?? (absoluteX.slice(1).some(x => x > 255) ? 0x80 : 0);
        flags21 = mainX > 255 ? flags21 | 0x10 : flags21 & ~0x10;

        let at = SpriteGroup.SIGNATURE.length;
        parts.forEach((part, p) => {
            const recordSize = Sprite.HEADER_BYTES + frameCounts[p] * Sprite.FRAME_BYTES;
            data.set(encodeString(part.name, 6), at);
            data.set([
                0x01,
                header.colors[2], header.colors[3],
                header.isMultiColor ? 1 : 0,
                header.numFrames - 1,
                header.xDouble ? 1 : 0, header.yDouble ? 1 : 0,
                header.colors[0],
                parts.length - 1,
                recordSize & 0xFF, recordSize >> 8,
                Math.floor(part.offsetX), Math.floor(part.offsetY),   // halving magnification can leave .5
                absoluteX[p], mainY + part.offsetY,
                p === 0 ? flags21 : 0,
                p,
                header.colors[1],
            ], at + 6);
            for (let f = 0; f < frameCounts[p]; f++) {
                data.set(part.imageData[f] ?? [], at + Sprite.HEADER_BYTES + f * Sprite.FRAME_BYTES);
            }
            at += recordSize;
        });
        return data;
    }
}

// Make available globally for browser and Node.js testing
if (typeof globalThis !== 'undefined') {
    globalThis.Sprite = Sprite;
    globalThis.SpriteGroup = SpriteGroup;
}
