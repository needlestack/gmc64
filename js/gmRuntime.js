// gmRuntime.js - GameMaker Virtual Machine Runtime
//
// This module contains the gmVM class which executes GameMaker programs.
// It handles:
// - Program execution (step through instructions, evaluate conditions)
// - Sprite management (8 slots with position, animation, movement)
// - Scene management (2 scene slots)
// - Score and variable tracking
// - Collision detection (AABB and pixel-perfect)
// - Rendering to c64Screen buffer
//
// === SPRITES ===
// As on the C64, there are 8 independent sprite slots and nothing bigger. A multi-part sprite is
// up to 4 slots, each showing one part. What makes them move as one is that a slot showing part
// 2, 3 or 4 FOLLOWS the slot that many places before it (`slot.follows`).
//
// A follower's position, animation frame and colours are never copied to it. They are looked up
// through the slot it follows, by spritePosition(), spriteFrame() and spriteColors(); drawing,
// collision and "set a = sprite N x position" all go through those. So nothing has to remember
// to update the parts when the main sprite changes. Instructions that would set one of these on
// a follower do nothing, as in GameMaker.
//
// A slot stops following when it gets a sprite of its own, or when the slot it follows gets a
// different sprite. Only then are the looked-up values written down (_stopFollowing), so it
// carries on from where it was.
//
// These rules were measured on real GameMaker: see tests/multipart-gamemaker.test.js.
//
// Dependencies (must be loaded before this file):
// - c64lib.js (c64Palette, c64ColorNames, decodeString, decodeChar)
// - c64Screen.js (c64Screen class)
// - gmSprite.js (Sprite class)
// - gmScene.js (gmScene class)
// - gmSound.js (gmSound class)
// - gmOpcodes.js (gmOpcodes, formatInstruction)
// - gmCharset.js (gmCharset class)
//
// Embedder contract — what an embedder (editor, standalone, tests) must
// provide to drive the runtime:
//
//   Per-instance config (passed via constructor / loadProgram / setConfig):
//   - skipPauseInstructions  when true, `pause for X.X` opcodes become
//                            no-ops (testing / debug fast-run only —
//                            default is false, i.e. pauses are honored)
//   - showHitboxes  draw collision rectangles on top of the rendered frame
//   - audioMuted    suppress sound/song playback (does not stop the program)
//
//   Globals the runtime still reads (legacy, scoped beyond one VM):
//   - inputState        joystick/button state, mutated by input handlers
//   - charset           gmCharset instance for text rendering
//   - decode16bit       helper used by media decoders
//   - audioContext, masterGain   Web Audio nodes for sound/song playback
//
// Embedders should call vm.start({ opsPerFrame, frameMs, onFrame? }) rather
// than rolling their own setTimeout loop; that's the only way the editor
// and standalone stay in sync on game-speed.

// Scene palette indices that hide an "under" sprite's pixels. Color 2 and
// 3 are the high-priority background colours on the real C64 — when the
// VIC's sprite-priority bit is set, those background pixels render in
// front of the sprite. We mirror that here in blitToBuffer.
const UNDER_SKIP_INDICES = new Set([2, 3]);

// Sprite colours 2 and 3 from a slot that has never shown a sprite. GameMaker takes them through a
// pointer that is still zero, so it gets whatever its own code left at addresses 7 and 8: always 9
// for colour 3, but for colour 2 a leftover that differs between programs. 12 is one we measured.
const UNUSED_SLOT_COLORS = [12, 9];

// GameMaker positions are bytes, so they wrap at both ends. Keeps the fraction.
const wrap256 = (v) => ((v % 256) + 256) % 256;

class gmVM {
    constructor(screen, config = {}) {
        this.screen = screen;
        // Defaults match how the editor runs a game out of the box. Tests
        // and the standalone export override via the second arg or via
        // setConfig() / loadProgram(..., config).
        //
        // rngSeed: if undefined, the `rnd` opcode (0x09) uses Math.random
        // for natural unpredictability. Set to a number to make a game
        // deterministic — useful for tests that snapshot VM state after
        // running a program with random branches.
        this.config = {
            skipPauseInstructions: false,
            showHitboxes: false,
            audioMuted: false,
            // 0..1 user-facing volume scalar applied on top of whatever
            // the program sets via the song-volume opcode. The host owns
            // the value (localStorage-persisted) and pushes it in via
            // setConfig; the runtime factors it into every music.setVolume
            // and into the host masterGain (which SFX route through).
            userVolume: 1,
            rngSeed: undefined,
            ...config
        };
        this._installRng();
        this.reset();
    }

    setConfig(updates) {
        const seedChanged = 'rngSeed' in updates &&
            updates.rngSeed !== this.config.rngSeed;
        Object.assign(this.config, updates);
        // User mute = ramp the current song's gain to zero, not stopAllAudio.
        // Notes keep being scheduled underneath so unmute is instant (no
        // restart, no jump-to-top). Sound effects use the gate at their
        // play site (transient one-shots — no point playing them silently
        // just so they can finish during a mute window).
        // Any of audioMuted, userVolume, or (implicitly) songVolume can
        // change the effective playing volume. When any come in via
        // setConfig, re-push the combined value to the current song.
        const volumeTouched =
            typeof updates.audioMuted === 'boolean' ||
            typeof updates.userVolume === 'number';
        if (volumeTouched && this.currentSong) {
            try {
                this.currentSong.setVolume(this._effectiveSongVolume());
            } catch (e) { /* gmMusic may be mid-teardown — ignore */ }
        }
        if (seedChanged) this._installRng();
    }

    // Combined volume the current song should be played at: 0 when
    // muted, else program-controlled song volume (0-15) scaled by the
    // host's user volume (0-1). Called from setConfig and from the
    // song-start / song-volume opcodes so all three paths agree.
    _effectiveSongVolume() {
        if (this.config.audioMuted) return 0;
        return this.songVolume * (this.config.userVolume ?? 1);
    }

    // Initialize the RNG used by opcode 0x09 (rnd) based on config.rngSeed.
    // Deterministic seed → mulberry32 (tiny, fast, no allocations).
    // Unset → Math.random (the default, non-deterministic).
    _installRng() {
        const seed = this.config.rngSeed;
        if (typeof seed === 'number') {
            let s = seed >>> 0;
            this._rng = () => {
                s = (s + 0x6D2B79F5) >>> 0;
                let t = Math.imul(s ^ (s >>> 15), s | 1);
                t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
        } else {
            this._rng = Math.random;
        }
    }

    reset() {
        // Stop any playing audio before resetting state
        this.stopAllAudio();

        // Program state (AST structure, not flat array)
        this.ast = null;
        this.labelMap = {};
        this.mediaStore = [];
        // Simple execution state - just current list and program counter
        // No stack needed - each list knows its parent via .parent and .parentIndex
        this.currentList = null;
        this.pc = 0;
        this.returnStack = []; // Stack for GOSUB/RETURN
        this.running = false;
        // Program halted (0x00 / ran off the end) but NOT user-stopped. On real
        // hardware the CPU stops yet the VIC/IRQ keeps moving + animating sprites
        // on their last settings — some demos rely on this. While halted the loop
        // keeps advancing sprite physics/animation, just not the bytecode. Cleared
        // by start()/stop().
        this.halted = false;
        this.paused = false;
        this.pauseUntil = 0; // Wallclock timestamp for pause instruction

        // Variables (26 vars: a-z)
        // GM uses 1-based indexing in bytecode: 1='a', 2='b', ..., 26='z'
        // We store in 0-based array, so use getVar/setVar helpers to convert
        this.vars = new Array(26).fill(0);
        this.varsDefined = new Array(26).fill(false); // Track which vars have been set

        // RAM (256 bytes)
        this.ram = new Uint8Array(256);

        // Data table pointer (instruction index set by "data table at lXXX")
        // Used by "set var = value at data+[var]" to read from data values
        this.dataTableBase = 0;

        // === SPRITE SLOTS === (see the top of this file)
        this.sprites = Array.from({ length: 8 }, () => ({
            asset: null,          // the mediaStore entry shown, or null
            lastAsset: null,      // the same, but kept when the sprite is cleared (see sharedColors)
            follows: null,        // index of the slot this one follows, or null. Below 0 when a part
                                  // is shown too near slot 1 for its main to exist.
            offsetX: 0,           // from the slot it follows, in fat pixels and lines
            offsetY: 0,
            // Not used while following (see spritePosition, spriteFrame, spriteColors):
            x: 0,
            y: 0,
            color1: null,         // set by the program; null = the sprite's own
            animSpeed: 0,         // survives a change of sprite
            animFrame: 0,
            skipCounter: undefined, // refreshes left until the next frame
            animateOnce: false,   // play once, then stop on the last frame
            animateOnceDone: false,
            // Always the slot's own. While following, speed and direction are only remembered.
            direction: 0,         // 0-255 (0=up, 64=right, 128=down, 192=left)
            speed: 0,
            overUnder: 0          // 0 = over scene colors 2/3 (default), 1 = under (opcode 0x59)
        }));

        // Sprite colours 2 and 3 as set by the program; null = not set (see sharedColors)
        this.programSharedColors = [null, null];

        // Scenes (2 scene slots, GameMaker supports max 2 scenes)
        // GameMaker starts with two blank scenes with all-black palettes
        this.scenes = [new gmScene(), new gmScene()];
        this.activeScene = 0; // Default to scene 0

        // Scores (2 scores, 6-digit values)
        this.score = [0, 0];

        // Score display state (position and colors for rendering)
        // Each score has its own row, column, fg color, bg color
        // Scores render TO scene canvas (like print), not as HUD overlay
        this.scoreRow = [0, 0];       // Row position (0-24)
        this.scoreCol = [0, 0];       // Column position (0-19)
        this.scoreFgColor = [1, 1];   // Foreground color slot (default slot 1)
        this.scoreBgColor = [0, 0];   // Background color slot (default slot 0 = scene background)
        this.scoreScene = [0, 0];     // Which scene(s): 0=scene1, 1=scene2, 2=both
        this.scoreVisible = [false, false]; // Only render if "displays on" has been called

        // === SOUND CHANNELS ===
        // 3 independent sound channels (matching C64's 3 SID voices)
        // Each channel can play one sound at a time
        this.soundChannels = [
            { sound: null, name: null, dataIndex: -1 },  // Channel 0
            { sound: null, name: null, dataIndex: -1 },  // Channel 1
            { sound: null, name: null, dataIndex: -1 }   // Channel 2
        ];

        // === MUSIC ===
        // One song can play at a time
        this.currentSong = null;
        this.currentSongIndex = -1;  // Track which song is playing for noop detection
        this.songVolume = 15;  // 0-15, default max

        // Print state (for text rendering with gmCharset)
        // Print instructions set position/color, then print text to the target scene
        this.printRow = 0;       // Current print row (0-24, character row)
        this.printCol = 0;       // Current print column (0-19, character column)
        this.printFgColor = 1;   // Foreground color (C64 palette index, default white)
        this.printBgColor = -1;  // Background color (-1 = transparent)
        this.printScene = 0;     // Target scene for print (0 or 1)

        // Plot state (for plot a dot commands)
        this.plotColor = 1;      // Color index (0-3) for plot commands, default to color1
        this.plotScene = 0;      // Target scene (0 or 1) for plot commands

        // Screen update flag
        this.screenUpdateOn = true;
    }

    // Get variable value (converts GM's 1-based index to 0-based array index)
    // GM bytecode uses 1='a', 2='b', ... 26='z'
    // IMPORTANT: Check whether the opcode stores the var index in arg1 or arg2!
    // Many opcodes use arg2 with arg1=0. If gmOpcodes.js template is wrong,
    // variables display as '`' (backtick) instead of letters.
    getVar(gmIndex) {
        return this.vars[gmIndex - 1] || 0;
    }

    // Set variable value (converts GM's 1-based index to 0-based array index)
    setVar(gmIndex, value) {
        this.vars[gmIndex - 1] = value;
        this.varsDefined[gmIndex - 1] = true;
    }

    // Stop all playing sounds and music.
    // Called on reset to ensure audio doesn't continue after program stops.
    // Music is pre-scheduled with Web Audio timing, so we must explicitly stop it.
    stopAllAudio() {
        // Stop current song if playing
        if (this.currentSong) {
            try {
                this.currentSong.stop();
            } catch (e) {
                // Already stopped
            }
            this.currentSong = null;
            this.currentSongIndex = -1;
        }

        // Stop all sound channels
        for (let i = 0; i < 3; i++) {
            if (this.soundChannels && this.soundChannels[i] && this.soundChannels[i].sound) {
                try {
                    this.soundChannels[i].sound.stop();
                } catch (e) {
                    // Already stopped
                }
            }
        }
    }

    // Pause all playing sounds and music.
    // Uses Web Audio suspend() to freeze audio in place - can be resumed.
    pauseAudio() {
        if (this.currentSong) {
            try {
                this.currentSong.pause();
            } catch (e) {
                // Ignore errors
            }
        }

        for (let i = 0; i < 3; i++) {
            if (this.soundChannels && this.soundChannels[i] && this.soundChannels[i].sound) {
                try {
                    this.soundChannels[i].sound.pause();
                } catch (e) {
                    // Ignore errors
                }
            }
        }
    }

    // Resume all paused sounds and music.
    resumeAudio() {
        if (this.currentSong) {
            try {
                this.currentSong.resume();
            } catch (e) {
                // Ignore errors
            }
        }

        for (let i = 0; i < 3; i++) {
            if (this.soundChannels && this.soundChannels[i] && this.soundChannels[i].sound) {
                try {
                    this.soundChannels[i].sound.resume();
                } catch (e) {
                    // Ignore errors
                }
            }
        }
    }

    // Get target scenes for print/score operations (handles "both" option)
    // Returns array of scene objects to draw to
    getPrintTargetScenes() {
        if (this.printScene === 2) {
            // Both scenes
            return [this.scenes[0], this.scenes[1]].filter(s => s && s.pixelBuffer);
        } else {
            const scene = this.scenes[this.printScene];
            return (scene && scene.pixelBuffer) ? [scene] : [];
        }
    }

    loadProgram(astData, fileData, config = null) {
        if (config) this.setConfig(config);
        // Re-install RNG so a seeded re-run reproduces the same stream
        // even when no fresh config is passed. Unseeded games are
        // unaffected — Math.random has no resettable state.
        this._installRng();
        this.reset();
        this.ast = astData.program;
        this.labelMap = astData.labelMap;
        this.mediaStore = astData.mediaStore;
        this.dataTables = astData.dataTables || {}; // Maps label -> array of values
        this.fileData = fileData;

        // Initialize execution at the start of the program
        this.currentList = this.ast;
        this.pc = 0;

        // Store metadata for decoding - used for memory dashboard
        // These values come from the PRG file header (bytes 514-517)
        this.PROGRAM_START = 523;
        this.OFFSET = 0x3D90;
        if (fileData && fileData.length > 520) {
            this.PROGRAM_END = 514 + decode16bit(fileData[514], (fileData[515] - 6));
            this.DATA_END = this.OFFSET - decode16bit(fileData[516], fileData[517]);
        } else {
            // For newly created programs (no file data), use defaults.
            // This allows running programs created in the editor without saving first.
            this.PROGRAM_END = this.PROGRAM_START;
            this.DATA_END = 0;
        }

        // Sprites are drawn straight from the mediaStore and never changed by a program, so slots
        // showing the same one share it. Colours a program sets are kept in the slot.
    }

    // === RUN LOOP — fixed timestep with optional catch-up ===
    //
    // Game logic runs at exactly frameMs virtual rate (16ms = 60 Hz).
    //
    // Two modes, controlled by the `catchup` option on start():
    //
    // catchup=true (fixed timestep, "correct"):
    //   Each browser tick, we consume as much wall-clock time as has
    //   passed and run that many virtual frames of logic before rendering
    //   once. Keeps in-game timing wall-clock-consistent even when the
    //   browser can't sustain 60fps — e.g. under thermal pressure Safari
    //   drops to 30fps and we run 2 virtual frames per render. This is
    //   the pattern real emulators use.
    //
    // catchup=false (one virtual frame per browser tick, pre-catchup):
    //   Runs exactly one virtual frame per setTimeout callback. On modern
    //   browsers setTimeout(16) drifts to ~17–20ms per tick, so gameplay
    //   runs at ~50–55Hz. This matches the historical timing that the
    //   published GameMaker demo (GMC64I) was authored against; enabling
    //   catch-up makes those legacy demos run visibly faster. Default
    //   until we've retuned the movement/animation constants against the
    //   original demo. TODO: flip default back to true once tuned.
    //
    // MAX_CATCHUP_FRAMES (catchup mode only) caps how many virtual frames
    // per browser tick — prevents "spiral of death" on a slow device and
    // stops a tab-switch (setTimeout can fire LATE by seconds) from
    // triggering hundreds of virtual frames when the tab wakes.
    //
    // onFrame({ opsExecuted, virtualFrames }) — optional callback for
    // sidebar dashboards. opsExecuted totals across all virtual frames
    // this browser tick; virtualFrames tells you how many logic steps ran
    // (always 1 when catchup=false).
    start({ opsPerFrame = 50, frameMs = 16, onFrame = null, catchup = false } = {}) {
        this._loopOpsPerFrame = opsPerFrame;
        this._loopFrameMs = frameMs;
        this._loopOnFrame = onFrame;
        this._loopAnimToggle = false;
        this._loopMaxCatchup = 4;                    // 4 virtual frames max per browser tick
        this._loopCatchupEnabled = catchup;
        // Bind once so setTimeout doesn't allocate a fresh closure per tick.
        this._loopTickBound = () => this._loopTick();
        // Seed the accumulator with one frame's worth so the first tick
        // always runs at least one virtual frame.
        this._loopLastTickTime = Date.now();
        this._loopTimeAccumulator = frameMs;
        if (this._loopHandle) clearTimeout(this._loopHandle);
        this._loopHandle = null;
        this.running = true;
        this.halted = false;
        this.paused = false;
        this._loopTick();
    }

    // Live-tune loop knobs without restarting (sidebar uses this for
    // ops/frame and could use it for frameMs if we ever add an FPS slider).
    setLoopParams({ opsPerFrame, frameMs } = {}) {
        if (opsPerFrame !== undefined) this._loopOpsPerFrame = opsPerFrame;
        if (frameMs !== undefined) this._loopFrameMs = frameMs;
    }

    _loopTick() {
        this._loopHandle = null;
        // Keep ticking while running OR halted (a halted program still gets its
        // sprites moved/animated — _runVirtualFrame gates only step() on running).
        // A user stop() clears both and ends the loop; pause freezes everything.
        if (this.paused || (!this.running && !this.halted)) return;

        let virtualFramesRun = 0;
        let opsExecutedTotal = 0;

        if (this._loopCatchupEnabled) {
            // === Accumulate wall-clock time since last tick ===
            const now = Date.now();
            let delta = now - this._loopLastTickTime;
            this._loopLastTickTime = now;

            // Cap the accepted delta so a huge pause (tab switch, sleep, big
            // GC hit) can't push us into a long catch-up. Anything beyond
            // MAX_CATCHUP × frameMs is dropped — the game just continues from
            // "now" as if that gap didn't exist.
            const maxDelta = this._loopFrameMs * this._loopMaxCatchup;
            if (delta > maxDelta) delta = maxDelta;
            this._loopTimeAccumulator += delta;

            // === Run virtual frames until the accumulator is drained ===
            while (
                this._loopTimeAccumulator >= this._loopFrameMs &&
                virtualFramesRun < this._loopMaxCatchup &&
                (this.running || this.halted) && !this.paused
            ) {
                opsExecutedTotal += this._runVirtualFrame();
                this._loopTimeAccumulator -= this._loopFrameMs;
                virtualFramesRun++;
            }
        } else {
            // === One virtual frame per browser tick (pre-catchup mode) ===
            // No accumulator, no clock math — matches historical behaviour
            // that the published GameMaker demos were authored against.
            opsExecutedTotal = this._runVirtualFrame();
            virtualFramesRun = 1;
        }

        // === Render once — the "camera sampling" of current virtual state ===
        this.renderPixels();

        if (this._loopOnFrame) {
            this._loopOnFrame({ opsExecuted: opsExecutedTotal, virtualFrames: virtualFramesRun });
        }

        if ((this.running || this.halted) && !this.paused) {
            this._loopHandle = setTimeout(this._loopTickBound, this._loopFrameMs);
        }
    }

    // One virtual frame of game logic: step opcodes, advance sprite physics,
    // toggle animation. Shared by both catch-up and pre-catchup modes so
    // switching between them can't drift the two paths apart.
    // Returns the number of opcodes actually executed (may be less than
    // opsPerFrame if the program halted or hit a pause).
    _runVirtualFrame() {
        let opsExecuted = 0;
        while (this.running && !this.paused && opsExecuted < this._loopOpsPerFrame) {
            this.step();
            opsExecuted++;
        }
        this.updateSpritePositions();
        this._loopAnimToggle = !this._loopAnimToggle;
        this.advanceSpriteAnimations(this._loopAnimToggle);
        return opsExecuted;
    }

    stop() {
        this.running = false;
        this.halted = false;   // user-stop: kill the loop entirely (unlike a program halt)
        this.paused = false;
        if (this._loopHandle) {
            clearTimeout(this._loopHandle);
            this._loopHandle = null;
        }
        this.stopAllAudio();
    }

    pause() {
        if (this.paused) return;
        this.paused = true;
        this.pauseAudio();
        if (this._loopHandle) {
            clearTimeout(this._loopHandle);
            this._loopHandle = null;
        }
    }

    resume() {
        if (!this.paused) return;
        this.paused = false;
        this.resumeAudio();
        // Reset timing state so we don't try to "catch up" the time spent
        // paused. Seeding the accumulator with one frame's worth ensures
        // the resumed tick runs at least one virtual frame right away.
        this._loopLastTickTime = Date.now();
        this._loopTimeAccumulator = this._loopFrameMs || 16;
        // Only restart the loop if start() owns it. If we were paused via
        // a vm.pause() called by an embedder that uses its own loop, that
        // embedder must restart its loop itself.
        if (this.running && this._loopFrameMs !== undefined && !this._loopHandle) {
            this._loopTick();
        }
    }

    evaluateCondition(condInstr) {
        const opcode = condInstr.opcode;
        const arg1 = condInstr.arg1;
        const arg2 = condInstr.arg2;

        switch(opcode) {
            case 0x13: // if [var] = 000 then
                return this.getVar(arg1) === arg2;

            case 0x14: // if [var] = [var] then
                return this.getVar(arg1) === this.getVar(arg2);

            case 0x15: // if [var] > 000 then
                return this.getVar(arg1) > arg2;

            case 0x16: // if [var] > [var] then
                return this.getVar(arg1) > this.getVar(arg2);

            case 0x17: // if [var] < 000 then
                return this.getVar(arg1) < arg2;

            case 0x18: // if [var] < [var] then
                return this.getVar(arg1) < this.getVar(arg2);

            case 0x19: // if joystick X is direction then
                // arg1 = joystick (1 or 2), arg2 = direction (0=up, 1=down, 2=left, 3=right, 4=none)
                const joyNum = arg1 + 1;  // arg1 is 0-based, joystick is 1-based
                const joystick = joyNum === 1 ? inputState.joystick1 : inputState.joystick2;
                const dirs = ['up', 'down', 'left', 'right', 'none'];
                let joyResult;
                switch(arg2) {
                    case 0: joyResult = joystick.up; break;
                    case 1: joyResult = joystick.down; break;
                    case 2: joyResult = joystick.left; break;
                    case 3: joyResult = joystick.right; break;
                    case 4: joyResult = !joystick.up && !joystick.down && !joystick.left && !joystick.right; break;
                    default: joyResult = false;
                }
                return joyResult;

            case 0x1A: // if button X is on/off then
                // arg1 = button number (0-based: 0=button1, 1=button2)
                // arg2 = on/off flag (0=on, 1=off)
                const buttonState = arg1 === 0 ? inputState.button1 : inputState.button2;
                return arg2 === 0 ? buttonState : !buttonState;

            case 0x1B: // if sprite X hit target then
                // arg1 = sprite index (0-7), arg2 = target (0-7=sprite, 8=anyone, 9=clr2/3)
                if (arg2 <= 7) {
                    // Sprite vs sprite collision
                    return this.checkSpriteCollision(arg1, arg2);
                } else if (arg2 === 8) {
                    // Sprite vs "anyone" - check against all other visible sprites
                    return this.checkSpriteHitAnyone(arg1);
                } else if (arg2 === 9) {
                    // Sprite vs scene colors 2/3 - pixel-perfect collision with scene
                    return this.checkSpriteHitSceneColors(arg1);
                }
                return false;

            case 0x4A: // if scoreN > XXXXXX then
                // arg1 = score index (0-based in bytecode: 0=score1, 1=score2),
                // arg2 = threshold in thousands. (Previously arg1 was ignored and
                // score1 hardcoded, which masked programs that selected score2.)
                {
                    const scoreThreshold = arg2 * 1000;
                    return (this.score[arg1] || 0) > scoreThreshold;
                }

            case 0x4B: // if score[a] > XXXXXX then
                // arg1 = variable index for score selection
                // Score mapping: odd values → score1 (index 0), even values → score2 (index 1)
                {
                    const scoreIdx = (this.getVar(arg1) % 2 === 1) ? 0 : 1;
                    const scoreThreshold = arg2 * 1000;
                    return this.score[scoreIdx] > scoreThreshold;
                }

            case 0x4C: // if score1 > score2 then
                return this.score[0] > this.score[1];

            default:
                return false;
        }
    }

    step() {
        // Check if we're in a timed pause (from opcode 0x57)
        // Uses wallclock time for simplicity. Alternative: count frames for C64-accurate timing.
        if (this.pauseUntil > 0 && Date.now() < this.pauseUntil) {
            return this.running; // Still paused, skip execution but keep running
        }
        this.pauseUntil = 0; // Clear pause once expired

        // Check if we have a current list
        if (!this.currentList) {
            this.running = false;
            this.stopAllAudio();
            return false;
        }

        // Check if we've reached the end of this list
        while (this.pc >= this.currentList.length) {
            // Move to parent list and continue after the IfNode
            if (this.currentList.parent) {
                const parentIndex = this.currentList.parentIndex;
                this.currentList = this.currentList.parent;
                this.pc = parentIndex + 1;
            } else {
                // No parent = top level ended = program done
                this.running = false;
                this.halted = true;   // keep sprites moving after the program ends
                this.stopAllAudio();
                return false;
            }
        }

        // Get current instruction or IfNode
        const item = this.currentList[this.pc];

        // Check if it's an IfNode
        if (item.type === 'if') {
            // Evaluate the condition
            const conditionResult = this.evaluateCondition(item.condition);

            // Enter the appropriate sublist, or skip if empty
            if (conditionResult && item.thenList.length > 0) {
                this.currentList = item.thenList;
                this.pc = 0;
            } else if (!conditionResult && item.elseList.length > 0) {
                this.currentList = item.elseList;
                this.pc = 0;
            } else {
                // Empty list or no else - just skip past the IfNode
                this.pc++;
            }
        } else {
            // Regular instruction - execute it (skip comments, opcode 0x2B).
            // Control-flow opcodes (jump/gosub/return/skip-next) set _pcJumped when
            // they move the PC themselves; everything else auto-advances. Using an
            // explicit flag rather than "did the PC land somewhere else?" is what
            // makes a jump-to-self loop (like GKGM) instead of falling through — the
            // PC lands back on the same instruction, which the old check misread as
            // "no jump" and advanced past.
            this._pcJumped = false;
            if (item.opcode !== 0x2B) {
                this.executeInstruction(item);
            }
            if (!this._pcJumped) {
                this.pc++;
            }
        }

        return this.running;
    }

    executeInstruction(instr) {
        const opcode = instr.opcode;
        const arg1 = instr.arg1;
        const arg2 = instr.arg2;

        switch(opcode) {
            case 0x00: // blank line (stops execution)
                this.running = false;
                this.halted = true;   // program halted, but keep the sprite mover running (VIC-style)
                this.stopAllAudio();
                break;

            case 0x01: // jump to label
                // Label number is in arg2
                if (this.labelMap[arg2] !== undefined) {
                    const target = this.labelMap[arg2];
                    // Jump directly - the list knows its own parent chain
                    this.currentList = target.list;
                    this.pc = target.index;
                    this._pcJumped = true;   // we set the PC; step() must not auto-advance (self-jump loops)
                }
                break;

            case 0x02: // jump to label l[var] - computed jump
                // Label number comes from the variable specified in arg2
                {
                    const labelNum = this.getVar(arg2);
                    if (this.labelMap[labelNum] !== undefined) {
                        const target = this.labelMap[labelNum];
                        this.currentList = target.list;
                        this.pc = target.index;
                        this._pcJumped = true;
                    } else {
                    }
                }
                break;

            case 0x03: // jump to subroutine at label
                // Label number is in arg2
                // Save current position for return, then jump to subroutine
                if (this.labelMap[arg2] !== undefined) {
                    const target = this.labelMap[arg2];

                    // Save current position (pc+1 so we return AFTER the gosub)
                    this.returnStack = this.returnStack || [];
                    this.returnStack.push({
                        list: this.currentList,
                        pc: this.pc + 1
                    });

                    // Jump to the subroutine
                    this.currentList = target.list;
                    this.pc = target.index;
                    this._pcJumped = true;
                } else {
                }
                break;

            case 0x04: // jump to subroutine at l[var] - computed gosub
                // Label number comes from the variable specified in arg2
                {
                    const labelNum = this.getVar(arg2);
                    if (this.labelMap[labelNum] !== undefined) {
                        const target = this.labelMap[labelNum];

                        // Save current position (pc+1 so we return AFTER the gosub)
                        this.returnStack = this.returnStack || [];
                        this.returnStack.push({
                            list: this.currentList,
                            pc: this.pc + 1
                        });

                        // Jump to the subroutine
                        this.currentList = target.list;
                        this.pc = target.index;
                        this._pcJumped = true;
                    } else {
                    }
                }
                break;

            case 0x05: // return from subroutine
                // Restore position from before the GOSUB. Either branch changes
                // control flow (restore or halt), so the PC is ours to set.
                this._pcJumped = true;
                this.returnStack = this.returnStack || [];
                if (this.returnStack.length > 0) {
                    const returnState = this.returnStack.pop();
                    this.currentList = returnState.list;
                    this.pc = returnState.pc;
                } else {
                    this.running = false;
                    this.halted = true;   // return past the top level ends the program; keep sprites moving
                    this.stopAllAudio();
                }
                break;

            case 0x06: // stop program
                this.running = false;
                this.stopAllAudio();
                break;

            case 0x07: // set [var] = 000
                // arg1 = variable index (1='a', 2='b', etc.), arg2 = value
                this.setVar(arg1, arg2);
                break;

            case 0x08: // set [var] = [var]
                // arg1 = dest variable, arg2 = source variable
                this.setVar(arg1, this.getVar(arg2));
                break;

            case 0x09: // set [var] = rnd number 0 to XXX
                // arg1 = variable index, arg2 = max value (inclusive)
                // Uses this._rng (Math.random by default, mulberry32 when
                // config.rngSeed is set — see _installRng).
                this.setVar(arg1, Math.floor(this._rng() * (arg2 + 1)));
                break;

            case 0x0B: // set [var] = [var] + 000
                // arg1 = variable index, arg2 = value to add
                this.setVar(arg1, (this.getVar(arg1) + arg2) & 0xFF);
                break;

            case 0x0C: // set [var] = [var] + [var]
                // arg1 = dest variable, arg2 = source variable to add
                this.setVar(arg1, (this.getVar(arg1) + this.getVar(arg2)) & 0xFF);
                break;

            case 0x0D: // set [var] = [var] - 000
                // arg1 = variable index, arg2 = value to subtract
                this.setVar(arg1, (this.getVar(arg1) - arg2) & 0xFF);
                break;

            case 0x0E: // set [var] = [var] - [var]
                // arg1 = dest variable, arg2 = source variable to subtract
                this.setVar(arg1, (this.getVar(arg1) - this.getVar(arg2)) & 0xFF);
                break;

            case 0x0F: // set [var] = [var] x 000
                // arg1 = variable index, arg2 = multiplier
                this.setVar(arg1, (this.getVar(arg1) * arg2) & 0xFF);
                break;

            case 0x10: // set [var] = [var] x [var]
                // arg1 = dest variable, arg2 = source variable to multiply
                this.setVar(arg1, (this.getVar(arg1) * this.getVar(arg2)) & 0xFF);
                break;

            case 0x11: // set [var] = [var] / 000
                // arg1 = variable index, arg2 = divisor
                // Dividing by 0 gives 0, as in GameMaker
                this.setVar(arg1, arg2 === 0 ? 0 : Math.floor(this.getVar(arg1) / arg2));
                break;

            case 0x12: // set [var] = [var] / [var]
                // arg1 = dest variable, arg2 = divisor variable
                const divisor = this.getVar(arg2);
                this.setVar(arg1, divisor === 0 ? 0 : Math.floor(this.getVar(arg1) / divisor));
                break;

            // === SOUND OPCODES ===
            // 3 independent sound channels (matching SID's 3 voices)
            // Uses gmSound class for playback via Web Audio API

            case 0x40: // sound channel X = [name]
                // arg1 = channel (0-2), arg2 = data page index
                {
                    const channel = arg1;
                    const dataIndex = arg2;
                    const dataEntry = this.mediaStore[dataIndex];

                    if (channel >= 0 && channel < 3 && dataEntry && dataEntry.soundFileData) {
                        const channelState = this.soundChannels[channel];

                        // Skip if same sound is already playing on this channel
                        if (channelState.dataIndex === dataIndex &&
                            channelState.sound && channelState.sound.isPlaying()) {
                            break;
                        }

                        // Stop any currently playing sound on this channel
                        if (channelState.sound) {
                            channelState.sound.stop();
                        }

                        // Create new gmSound instance and play it
                        const sound = new gmSound(dataEntry.soundFileData);
                        channelState.sound = sound;
                        channelState.name = dataEntry.name;
                        channelState.dataIndex = dataIndex;

                        // Play using global audioContext/masterGain
                        if (!this.config.audioMuted) {
                            if (typeof audioContext !== 'undefined' && audioContext) {
                                sound.play(audioContext, masterGain);
                            }
                        }
                    } else {
                    }
                }
                break;

            case 0x41: // sound channel X off
                // arg2 = channel (0-2)
                {
                    const channel = arg2;
                    if (channel >= 0 && channel < 3 && this.soundChannels[channel].sound) {
                        this.soundChannels[channel].sound.stop();
                        this.soundChannels[channel].sound = null;
                        this.soundChannels[channel].name = null;
                        this.soundChannels[channel].dataIndex = -1;
                    }
                }
                break;

            case 0x60: // song is [name]
                // arg2 = data page index for song
                {
                    const dataIndex = arg2;
                    const dataEntry = this.mediaStore[dataIndex];

                    // If same song is already playing, noop (let it continue)
                    // If same song but finished, restart it
                    if (dataIndex === this.currentSongIndex && this.currentSong) {
                        if (this.currentSong.isPlaying) {
                            // Same song still playing - noop
                            break;
                        }
                        // Same song but finished - will restart below
                    }

                    // Stop any currently playing song
                    if (this.currentSong) {
                        this.currentSong.stop();
                        this.currentSong = null;
                        this.currentSongIndex = -1;
                    }

                    if (dataEntry && dataEntry.songFileData) {
                        const music = new gmMusic(dataEntry.songFileData);
                        this.currentSong = music;
                        this.currentSongIndex = dataIndex;

                        // Start the song only if there's an audio system to
                        // route through. Poster generation, headless testing,
                        // and any other context that doesn't wire up an
                        // AudioContext get a "song is loaded but silent"
                        // state — no gmMusic.play() means no self-created
                        // AudioContext, no scheduled notes, no audio leak.
                        //
                        // Under normal editor/player use, audioContext exists
                        // and the song starts. Mute is honored via volume so
                        // a song can advance silently and become audible on
                        // unmute without a restart.
                        if (typeof audioContext !== 'undefined' && audioContext) {
                            music.play();
                            music.setVolume(this._effectiveSongVolume());
                        }
                    } else {
                    }
                }
                break;

            case 0x61: // song volume = XX
                // arg2 = volume (0-15)
                this.songVolume = arg2;
                if (this.currentSong) {
                    this.currentSong.setVolume(this._effectiveSongVolume());
                }
                break;

            // === DATA TABLE OPCODES ===
            // Data tables are read-only arrays defined in the program with "data values" instructions.
            // The parser extracts these into dataTables[label] = [value, value, ...].

            case 0x1C: // data table at lXXX
                // arg2 = label number; sets which data table to read from
                this.dataTableBase = arg2;
                break;

            case 0x1D: // data values - XXX YYY
                // No-op at runtime - data was extracted during parsing
                // These instructions just store data, they don't execute
                break;

            case 0x0A: // set [var] = value at data+[var]
                // arg1 = dest variable, arg2 = index variable
                // Reads from dataTables[dataTableBase][index]
                {
                    const index = this.getVar(arg2);
                    const table = this.dataTables[this.dataTableBase];
                    if (table && index < table.length) {
                        const value = table[index];
                        this.setVar(arg1, value);
                    } else {
                        this.setVar(arg1, 0);
                    }
                }
                break;

            // === RAM ACCESS OPCODES ===
            // GameMaker provides 256 bytes of RAM for array-like storage.
            // Address is computed from a variable value (0-255).

            case 0x5D: // set [var] = value at ram+[var]
                // arg1 = dest variable, arg2 = address variable
                {
                    const addr = this.getVar(arg2) & 0xFF;
                    const value = this.ram[addr];
                    this.setVar(arg1, value);
                }
                break;

            case 0x5E: // set value at ram+[var] = [var]
                // arg1 = address variable, arg2 = value variable
                {
                    const addr = this.getVar(arg1) & 0xFF;
                    const value = this.getVar(arg2) & 0xFF;
                    this.ram[addr] = value;
                }
                break;

            case 0x5F: // set value at ram+[var] = literal
                // arg1 = address variable, arg2 = literal value
                {
                    const addr = this.getVar(arg1) & 0xFF;
                    const value = arg2 & 0xFF;
                    this.ram[addr] = value;
                }
                break;

            // === SKIP NEXT INSTRUCTIONS ===
            // These compare a variable to a literal and skip the next instruction if true.
            // "Skip" means pc += 2 instead of pc += 1 (skip over the next instruction).
            // On skip we own the PC (set _pcJumped so step() doesn't add its own +1);
            // when the condition is false we leave the PC alone and let step() advance.

            case 0x62: // skip next if [var] = literal
                {
                    const varVal = this.getVar(arg1);
                    if (varVal === arg2) {
                        this.pc += 2; // Skip over THIS instruction AND the next one
                        this._pcJumped = true;
                    }
                }
                break;

            case 0x63: // skip next if [var] > literal
                {
                    const varVal = this.getVar(arg1);
                    if (varVal > arg2) {
                        this.pc += 2; // Skip over THIS instruction AND the next one
                        this._pcJumped = true;
                    }
                }
                break;

            case 0x64: // skip next if [var] < literal
                {
                    const varVal = this.getVar(arg1);
                    if (varVal < arg2) {
                        this.pc += 2; // Skip over THIS instruction AND the next one
                        this._pcJumped = true;
                    }
                }
                break;

            // Conditional instructions (0x13-0x1B, 0x4A-0x4C) are handled in evaluateCondition()
            // They don't execute as regular instructions - they're part of IfNodes

            case 0x1F: // sprite X x position = 000
                this._setUnlessFollowing(arg1, 'x', arg2);
                break;

            case 0x20: // sprite X x position = [a]
                this._setUnlessFollowing(arg1, 'x', this.getVar(arg2));
                break;

            case 0x21: // sprite X y position = 000
                this._setUnlessFollowing(arg1, 'y', arg2);
                break;

            case 0x22: // sprite X y position = [a]
                this._setUnlessFollowing(arg1, 'y', this.getVar(arg2));
                break;

            case 0x23: // sprite X dir = 000
                this.sprites[arg1].direction = arg2;
                break;

            case 0x24: // sprite X dir = [a]
                this.sprites[arg1].direction = this.getVar(arg2);
                break;

            case 0x25: // sprite X movement speed = 000
                this.sprites[arg1].speed = arg2;
                break;

            case 0x26: // sprite X movement speed = [a]
                this.sprites[arg1].speed = this.getVar(arg2);
                break;

            case 0x27: // sprite X is [name]
                this._showSprite(arg1, this.mediaStore[arg2]);
                break;

            case 0x67: // clear sprite X
                // Single-arg opcode uses arg2
                this._clearSprite(arg2);
                break;

            case 0x29: // sprite X animation speed = 000
                this._setUnlessFollowing(arg1, 'animSpeed', arg2);
                break;

            case 0x2A: // sprite X animation speed = [a]
                this._setUnlessFollowing(arg1, 'animSpeed', this.getVar(arg2));
                break;

            case 0x65: // sprite X animates always/once
                // arg1 = sprite slot, arg2 = 0 for always, 1 for once
                {
                    const slot = this.sprites[arg1];
                    if (slot.follows !== null) break;
                    const wasOnce = slot.animateOnce;
                    slot.animateOnce = (arg2 === 1);

                    if (slot.animateOnce) {
                        // Only restart animation when:
                        // 1. Switching from "always" to "once" mode, OR
                        // 2. Already in "once" mode AND last frame has been rendered
                        //    (animateOnceDone flag is set by render when animation completes)
                        if (!wasOnce || slot.animateOnceDone) {
                            slot.animFrame = 0;
                            slot.skipCounter = undefined;
                            slot.animateOnceDone = false;
                        }
                    }
                }
                break;

            case 0x2C: // set [var] = sprite X x position
                // arg1 = variable index, arg2 = sprite slot
                this.setVar(arg1, Math.floor(this.spritePosition(arg2).x));
                break;

            case 0x2D: // set [var] = sprite X y position
                // arg1 = variable index, arg2 = sprite slot
                this.setVar(arg1, Math.floor(this.spritePosition(arg2).y));
                break;

            case 0x28: // scene X is [name]
                // arg1 = scene slot (0 or 1), arg2 = data page index
                const sceneSlot = arg1;
                const sceneEntry = this.mediaStore[arg2];

                if (sceneEntry && sceneEntry.type === 'scene' && sceneEntry.scene) {
                    this.scenes[sceneSlot] = sceneEntry.scene;
                } else {
                }
                break;

            case 0x2E: // display scene X
                this.activeScene = arg2; // arg2 is 0-based scene index (0=scene1, 1=scene2)
                break;

            // === SPRITE COLOR MODIFICATION ===
            // Color 1 belongs to one slot (and those following it); colors 2 and 3 are shared
            // by all of them.

            case 0x2F: // sprite X color 1 = colorName (immediate color)
                // arg1 = sprite slot (0-7), arg2 = C64 color index (0-15)
                this._setColor1(arg1, arg2);
                break;

            case 0x30: // sprite X color 1 = [var] (variable color)
                // arg1 = sprite slot (0-7), arg2 = variable index for color
                this._setColor1(arg1, this.getVar(arg2));
                break;

            case 0x31: // sprite shared colrX = colorName (immediate)
                // arg1 = which (1=GM "Color 2", 2=GM "Color 3"), arg2 = C64 color index (0-15)
                this._setSharedColor(arg1 - 1, arg2);
                break;

            case 0x32: // sprite shared colrX = [var] (variable)
                // arg1 as above, arg2 = variable index for color
                this._setSharedColor(arg1 - 1, this.getVar(arg2));
                break;

            // Scene color modification opcodes
            // These change the C64 palette index stored in the scene's color slots
            // arg1 = scene index, arg2 = color value (for variable versions, arg2 is var index)
            case 0x33: // scene X background = color (arg2 is C64 color index)
                if (this.scenes[arg1]) {
                    this.scenes[arg1].bgColor = arg2 & 0x0F;
                    this.scenes[arg1].markColorsDirty();
                }
                break;

            case 0x34: // scene X background = [var]
                if (this.scenes[arg1]) {
                    this.scenes[arg1].bgColor = this.getVar(arg2) & 0x0F;
                    this.scenes[arg1].markColorsDirty();
                }
                break;

            case 0x35: // scene X border = color
                if (this.scenes[arg1]) {
                    this.scenes[arg1].borderColor = arg2 & 0x0F;
                    // Border doesn't affect scene rendering, no dirty flag needed
                }
                break;

            case 0x36: // scene X border = [var]
                if (this.scenes[arg1]) {
                    this.scenes[arg1].borderColor = this.getVar(arg2) & 0x0F;
                    // Border doesn't affect scene rendering, no dirty flag needed
                }
                break;

            case 0x37: // scene 1 color X = colorName
                // arg1 = color slot (0-2 in bytecode, maps to 1-3), arg2 = C64 color index
                if (this.scenes[0]) {
                    const colorSlot = arg1 + 1;  // 0->1, 1->2, 2->3
                    const colorValue = arg2 & 0x0F;
                    if (colorSlot === 1) this.scenes[0].color1 = colorValue;
                    else if (colorSlot === 2) this.scenes[0].color2 = colorValue;
                    else if (colorSlot === 3) this.scenes[0].color3 = colorValue;
                    this.scenes[0].markColorsDirty();
                }
                break;

            case 0x38: // scene 1 color X = [var]
                // arg1 = color slot (0-2 in bytecode, maps to 1-3), arg2 = variable index for color value
                if (this.scenes[0]) {
                    const colorSlot = arg1 + 1;  // 0->1, 1->2, 2->3
                    const colorValue = this.getVar(arg2) & 0x0F;
                    if (colorSlot === 1) this.scenes[0].color1 = colorValue;
                    else if (colorSlot === 2) this.scenes[0].color2 = colorValue;
                    else if (colorSlot === 3) this.scenes[0].color3 = colorValue;
                    this.scenes[0].markColorsDirty();
                }
                break;

            case 0x51: // scene 2 color X = colorName
                // arg1 = color slot (0-2 in bytecode, maps to 1-3), arg2 = C64 color index
                if (this.scenes[1]) {
                    const colorSlot = arg1 + 1;  // 0->1, 1->2, 2->3
                    const colorValue = arg2 & 0x0F;
                    if (colorSlot === 1) this.scenes[1].color1 = colorValue;
                    else if (colorSlot === 2) this.scenes[1].color2 = colorValue;
                    else if (colorSlot === 3) this.scenes[1].color3 = colorValue;
                    this.scenes[1].markColorsDirty();
                }
                break;

            case 0x52: // scene 2 color X = [var]
                // arg1 = color slot (0-2 in bytecode, maps to 1-3), arg2 = variable index for color value
                if (this.scenes[1]) {
                    const colorSlot = arg1 + 1;  // 0->1, 1->2, 2->3
                    const colorValue = this.getVar(arg2) & 0x0F;
                    if (colorSlot === 1) this.scenes[1].color1 = colorValue;
                    else if (colorSlot === 2) this.scenes[1].color2 = colorValue;
                    else if (colorSlot === 3) this.scenes[1].color3 = colorValue;
                    this.scenes[1].markColorsDirty();
                }
                break;

            case 0x1E: // add [a] to score1
                // arg1 = variable index containing value to add, arg2 = score index (0 or 1)
                this.addToScore(arg2, this.getVar(arg1), 1);
                break;

            case 0x42: // score1 color = XX on XX
                // arg1 = foreground color (0-15), arg2 = background color (0-15)
                this.scoreFgColor[0] = arg1;
                this.scoreBgColor[0] = arg2;
                break;

            case 0x43: // score2 color = XX on XX
                // arg1 = foreground color (0-15), arg2 = background color (0-15)
                this.scoreFgColor[1] = arg1;
                this.scoreBgColor[1] = arg2;
                break;

            case 0x44: // add 0000 to score1
                // arg1 = value to add (multiplied by 10), arg2 = score index (0 or 1)
                this.addToScore(arg2, arg1, 10);
                break;

            case 0x45: // add 0000 to score[a]
                // arg1 = value to add (multiplied by 10), arg2 = variable index for score selection
                // Score mapping: odd values → score1 (index 0), even values → score2 (index 1)
                {
                    const scoreIdx = (this.getVar(arg2) % 2 === 1) ? 0 : 1;
                    this.addToScore(scoreIdx, arg1, 10);
                }
                break;

            case 0x46: // score1 at row XX column XX
                // arg1 = row (0-24), arg2 = column (0-19)
                // Just sets position; visibility triggered by add/clear
                this.scoreRow[0] = arg1;
                this.scoreCol[0] = arg2;
                break;

            case 0x47: // score2 at row XX column XX
                // arg1 = row (0-24), arg2 = column (0-19)
                // Just sets position; visibility triggered by add/clear
                this.scoreRow[1] = arg1;
                this.scoreCol[1] = arg2;
                break;

            case 0x48: // clear score1
                // arg2 = score index (0 or 1)
                this.score[arg2] = 0;
                this.updateScoreDisplay(arg2);
                break;

            case 0x49: // clear score[a]
                // arg2 = variable index for score selection
                // Score mapping: odd values → score1 (index 0), even values → score2 (index 1)
                {
                    const scoreIdx = (this.getVar(arg2) % 2 === 1) ? 0 : 1;
                    this.score[scoreIdx] = 0;
                    this.updateScoreDisplay(scoreIdx);
                }
                break;

            case 0x58: // add [a] to score[a]
                // arg1 = variable index for value, arg2 = variable index for score selection
                // Score mapping: odd values → score1 (index 0), even values → score2 (index 1)
                {
                    const scoreIdx = (this.getVar(arg2) % 2 === 1) ? 0 : 1;
                    this.addToScore(scoreIdx, this.getVar(arg1), 1);
                }
                break;

            case 0x59: // sprite X over/under colors 2/3
                // arg1 = sprite slot (0-7), arg2 = 0 (over, default) or 1 (under).
                // "Under" makes scene pixels of color 2 and 3 hide the sprite
                // (matches the C64's VIC sprite-priority register). The actual
                // masking happens at blit time in the render loop below.
                if (arg1 >= 0 && arg1 < this.sprites.length) {
                    this.sprites[arg1].overUnder = arg2 & 1;
                }
                break;

            // cases 0x4A-0x4C (score conditionals) are handled in evaluateCondition() as IfNodes
            // case 0x54 (otherwise) and 0x55 (endif) are handled by the parser

            // Print instructions - render text to scene using gmCharset
            // Print state: printRow, printCol, printFgColor, printBgColor, printScene

            case 0x39: // print at row 00 column 00
                // arg1 = row (0-24), arg2 = column (0-19)
                this.printRow = arg1;
                this.printCol = arg2;
                break;

            case 0x3A: // print at row [a] column [a]
                // arg1 = variable index for row, arg2 = variable index for column
                // Clamp to valid range: row 0-24 (horizontal), col 0-19 (vertical)
                // Values over the limit are treated as the limit
                this.printRow = Math.min(this.getVar(arg1), 24);
                this.printCol = Math.min(this.getVar(arg2), 19);
                break;

            case 0x3B: // print _____________________ (literal string)
                // The raw bytes are stored in instr.printBytes by the parser
                // Draws to scene's pixel buffer using palette indices (0-3)
                if (instr.printBytes && charset.loaded) {
                    const targetScenes = this.getPrintTargetScenes();
                    for (const targetScene of targetScenes) {
                        // Draw using palette indices directly (0-3)
                        charset.drawBytesToScene(targetScene, instr.printBytes, this.printRow, this.printCol, this.printFgColor, this.printBgColor);
                    }
                    // The next print goes one row down, in the same column (GM behavior)
                    this.advancePrint(20);
                } else if (!charset.loaded) {
                }
                break;

            case 0x3C: // print character of [a]
                // arg2 = variable index containing GM character index (0-63)
                // Draws to scene's pixel buffer using palette indices (0-3)
                // Auto-advances printCol after each character (GM behavior)
                if (charset.loaded) {
                    const targetScenes = this.getPrintTargetScenes();
                    const gmIndex = this.getVar(arg2) % 64; // Ensure 0-63 range
                    for (const targetScene of targetScenes) {
                        const x = this.printCol * 8;
                        const y = this.printRow * 8;
                        charset.drawCharToScene(targetScene, gmIndex, x, y, this.printFgColor, this.printBgColor);
                    }
                    // Advance column for next character
                    this.advancePrint(1);
                }
                break;

            case 0x3D: // print value of [var]
                // arg2 = variable index, prints the numeric value as text
                // GM zero-pads to 3 digits (variables are 0-255)
                // Draws to scene's pixel buffer using palette indices (0-3)
                if (charset.loaded) {
                    const targetScenes = this.getPrintTargetScenes();
                    const value = this.getVar(arg2);
                    const valueStr = value.toString().padStart(3, '0');
                    for (const targetScene of targetScenes) {
                        charset.drawStringToScene(targetScene, valueStr, this.printRow, this.printCol, this.printFgColor, this.printBgColor);
                    }
                    this.advancePrint(3);   // the next print carries on after it, as in GameMaker
                }
                break;

            case 0x3E: // print color= 00 on 00
                // arg1 = foreground slot (0-3), arg2 = background slot (0-3)
                this.printFgColor = arg1;
                this.printBgColor = arg2;
                break;

            case 0x3F: // print color=[a] on [a]
                // arg1 = variable index for fg, arg2 = variable index for bg
                this.printFgColor = this.getVar(arg1) % 16;
                this.printBgColor = this.getVar(arg2) % 16;
                break;

            case 0x5B: // scoreX displays on sceneX
                // arg1 = score index (0 or 1)
                // arg2 = scene target (0=scene1, 1=scene2, 2=both)
                // Note: This just sets where the score WILL display, doesn't render yet.
                // Score only renders when "add to score" is executed.
                {
                    const scoreIdx = arg1;
                    this.scoreScene[scoreIdx] = arg2;
                    this.scoreVisible[scoreIdx] = true;
                }
                break;

            case 0x5C: // print on scene
                // Sets target scene for print operations
                // arg2: 0=scene1, 1=scene2, 2=both
                this.printScene = arg2;
                break;

            case 0x53: // clear scene X
                // arg2 = scene number (1 or 2, stored as 0 or 1)
                {
                    const sceneIndex = arg2;
                    if (this.scenes[sceneIndex]) {
                        this.scenes[sceneIndex].clear();
                    }
                }
                break;

            case 0x56: // display other scene
                // Toggle between scene 0 and scene 1
                this.activeScene = this.activeScene === 0 ? 1 : 0;
                break;

            case 0x57: // pause for XX.X seconds
                // arg2 = time value 1-255, with implied decimal before last digit
                // So 15 = 1.5 seconds, 255 = 25.5 seconds, range is 0.1 to 25.5 seconds
                if (!this.config.skipPauseInstructions) {
                    const pauseSeconds = arg2 / 10;
                    const pauseMs = pauseSeconds * 1000;
                    this.pauseUntil = Date.now() + pauseMs;
                }
                break;

            case 0x66: // screen update on/off
                // GM bytecode: 0=on, 1=off (single-arg opcode uses arg2)
                this.screenUpdateOn = (arg2 === 0);
                break;

            case 0x4D: // plot color X to scene Y
                // arg1 = color index (0-3), arg2 = scene index (0 or 1)
                this.plotColor = arg1 & 0x03;
                this.plotScene = arg2 & 0x01;
                break;

            case 0x4E: // plot color [var] to scene Y
                // arg1 = variable index for color, arg2 = scene index (0 or 1)
                this.plotColor = this.getVar(arg1) & 0x03;
                this.plotScene = arg2 & 0x01;
                break;

            case 0x4F: // plot a dot at x=XXX y=XXX (immediate values)
                // arg1 = x coordinate, arg2 = y coordinate
                // GM coordinates: x=12-171 visible, y=50-249 visible
                // Scene coordinates: x=0-159 (fat pixels), y=0-199
                {
                    const scene = this.scenes[this.plotScene];
                    if (scene) {
                        // Convert GM coordinates to scene coordinates
                        const sceneX = arg1 - 12;
                        const sceneY = arg2 - 50;
                        scene.setPixel(sceneX, sceneY, this.plotColor);
                    }
                }
                break;

            case 0x50: // plot a dot at x=[a] y=[a] (variable values)
                // arg1 = variable index for x, arg2 = variable index for y
                {
                    const scene = this.scenes[this.plotScene];
                    if (scene) {
                        const gmX = this.getVar(arg1);
                        const gmY = this.getVar(arg2);
                        // Convert GM coordinates to scene coordinates
                        const sceneX = gmX - 12;
                        const sceneY = gmY - 50;
                        scene.setPixel(sceneX, sceneY, this.plotColor);
                    }
                }
                break;
        }

    }

    // === SPRITE SLOTS: LOOKING UP ===
    // The slot whose position, frame and colours slot i shows: itself, or the one at the end of
    // the chain it follows. Null if that would be before slot 1.
    _leader(i) {
        while (i >= 0 && this.sprites[i].follows !== null) i = this.sprites[i].follows;
        return this.sprites[i] ?? null;
    }

    // Where slot i's sprite is, in GameMaker coordinates. Moving sprites have fractions.
    spritePosition(i) {
        const slot = this.sprites[i];
        if (slot.follows === null) return { x: slot.x, y: slot.y };
        const main = slot.follows < 0 ? { x: 0, y: 0 } : this.spritePosition(slot.follows);
        return { x: wrap256(main.x + slot.offsetX), y: wrap256(main.y + slot.offsetY) };
    }

    // Which frame slot i shows, from 0.
    spriteFrame(i) {
        return this._leader(i)?.animFrame ?? 0;
    }

    // The colours slot i's sprite is drawn in: [background, 1, 2, 3].
    spriteColors(i) {
        const [background, own1] = this.sprites[i].asset.sprite.header.colors;
        return [background, this._leader(i)?.color1 ?? own1, ...this.sharedColors()];
    }

    // Sprite colours 2 and 3: one pair for the whole screen, as on the C64. A colour the program has
    // set stays set. Otherwise the lowest-numbered slot with a multicolour sprite decides for all of
    // them, even after its sprite is cleared, and a slot never used counts too. Measured.
    sharedColors() {
        const decides = this.sprites.find(s => !s.lastAsset || s.lastAsset.sprite.header.isMultiColor);
        const brought = decides?.lastAsset?.sprite.header.colors.slice(2) ?? UNUSED_SLOT_COLORS;
        return this.programSharedColors.map((set, n) => set ?? brought[n]);
    }

    // === SPRITE SLOTS: CHANGING ===
    // "sprite i is [asset]"
    _showSprite(i, asset) {
        const slot = this.sprites[i];
        if (!asset?.sprite || slot.asset === asset) return;   // already there: nothing restarts

        this._followersOf(i).forEach(f => this._stopFollowing(f));
        if (slot.follows !== null) this._stopFollowing(i);    // starts where the part was

        // The animation's speed and "animates once" carry over to the new sprite; only the frame
        // restarts. (Finishing a "once" run sets the speed to 0, so a sprite swapped in after that
        // stands still until the program sets a speed.)
        slot.asset = slot.lastAsset = asset;
        slot.animFrame = 0;
        slot.skipCounter = undefined;
        slot.color1 = null;
        const { partIndex, offsetX, offsetY } = asset.sprite;
        if (partIndex > 0) Object.assign(slot, { follows: i - partIndex, offsetX, offsetY });
    }

    // "clear sprite i". Speed, direction, animation speed and over/under stay.
    _clearSprite(i) {
        const slot = this.sprites[i];
        for (const f of this._followersOf(i)) this.sprites[f].asset = null;   // they go on following
        slot.asset = null;
        if (slot.follows === null) {
            slot.x = 172;   // just off the bottom right corner, where GameMaker parks it
            slot.y = 250;
        }
    }

    _followersOf(i) {
        return [...this.sprites.keys()].filter(f => this.sprites[f].follows === i);
    }

    // Slot i carries on by itself, from where and how it is now.
    _stopFollowing(i) {
        const slot = this.sprites[i], leader = this._leader(i);
        Object.assign(slot, this.spritePosition(i), {
            animFrame: this.spriteFrame(i),
            skipCounter: undefined,
            animSpeed: leader?.animSpeed ?? 0,
            color1: leader?.color1 ?? null,
            follows: null,
        });
    }

    // For x, y and animation speed, which a program can't set on a follower.
    _setUnlessFollowing(i, field, value) {
        if (this.sprites[i].follows === null) this.sprites[i][field] = value;
    }

    _setColor1(i, color) {
        if (this.sprites[i].follows === null) this.sprites[i].color1 = color & 0x0F;
    }

    // which: 0 for Color 2, 1 for Color 3
    _setSharedColor(which, color) {
        this.programSharedColors[which] = color & 0x0F;
    }

    // === COLLISION (320×200 COORDINATES) ===
    // Each slot collides by itself, showing one part of a multi-part sprite or a whole one, as
    // the C64's sprites do.

    // The rectangle slot i's sprite covers, or null if it shows none.
    getHitbox(i) {
        const sprite = this.sprites[i].asset?.sprite;
        if (!sprite) return null;
        const { x, y } = this.spritePosition(i);
        return {
            x: Math.floor((x - 12) * 2),   // moving sprites have fractions; pixels don't
            y: Math.floor(y - 50),
            width: sprite.width,
            height: sprite.height
        };
    }

    // Check if a hitbox is fully off-screen (not visible at all)
    // Screen dimensions: 320x200 (after coordinate transform)
    isHitboxOffScreen(box) {
        if (!box) return true;
        // Check if hitbox is entirely outside the visible screen area
        // Screen is 320 pixels wide (0-319) and 200 pixels tall (0-199) after transform
        return (box.x + box.width <= 0 ||   // fully off left
                box.x >= 320 ||              // fully off right
                box.y + box.height <= 0 ||   // fully off top
                box.y >= 200);               // fully off bottom
    }

    // Do two sprites have a visible pixel in the same place? box1 and box2 are their hitboxes.
    checkPixelOverlap(sprite1, sprite2, box1, box2, frame1, frame2) {
        // Calculate overlap region (all in 320×200 coordinates)
        // Floor all values to ensure integer pixel coordinates
        const left = Math.floor(Math.max(box1.x, box2.x));
        const right = Math.floor(Math.min(box1.x + box1.width, box2.x + box2.width));
        const top = Math.floor(Math.max(box1.y, box2.y));
        const bottom = Math.floor(Math.min(box1.y + box1.height, box2.y + box2.height));

        const overlapW = right - left;
        const overlapH = bottom - top;

        // No overlap
        if (overlapW < 1 || overlapH < 1) {
            return false;
        }

        // Check each pixel in the overlap region
        for (let y = 0; y < overlapH; y++) {
            for (let x = 0; x < overlapW; x++) {
                const screenX = left + x;
                const screenY = top + y;

                // Convert to local coordinates within each sprite
                const local1X = screenX - box1.x;
                const local1Y = screenY - box1.y;
                const local2X = screenX - box2.x;
                const local2Y = screenY - box2.y;

                // Check if both sprites have non-transparent pixels at this position
                const hasPixel1 = sprite1.pixelValueAt(frame1, local1X, local1Y) !== 0;
                const hasPixel2 = sprite2.pixelValueAt(frame2, local2X, local2Y) !== 0;

                if (hasPixel1 && hasPixel2) {
                    return true;
                }
            }
        }

        return false;
    }

    checkSpriteCollision(sprite1Index, sprite2Index) {
        const box1 = this.getHitbox(sprite1Index);
        const box2 = this.getHitbox(sprite2Index);
        if (this.isHitboxOffScreen(box1) || this.isHitboxOffScreen(box2)) return false;
        return this.checkPixelOverlap(
            this.sprites[sprite1Index].asset.sprite, this.sprites[sprite2Index].asset.sprite,
            box1, box2, this.spriteFrame(sprite1Index), this.spriteFrame(sprite2Index));
    }

    /**
     * Check if sprite hits any other visible sprite ("anyone" collision)
     * @param {number} spriteIndex - Index of sprite to check (0-7)
     * @returns {boolean} True if sprite overlaps any other visible sprite
     */
    checkSpriteHitAnyone(spriteIndex) {
        for (let i = 0; i < 8; i++) {
            if (i === spriteIndex) continue; // Don't check against self
            if (this.checkSpriteCollision(spriteIndex, i)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Check if sprite hits scene color slots 2 or 3 (pixel-perfect)
     * @param {number} spriteIndex - Index of sprite to check (0-7)
     * @returns {boolean} True if any non-transparent sprite pixel overlaps scene color 2 or 3
     */
    checkSpriteHitSceneColors(spriteIndex) {
        // Only the slot's own sprite counts, so each part of a multi-part sprite is tested by its
        // own slot. Measured on GameMaker 1.0 in VICE with a probe program: 193 of 193 positions
        // agree (moonman/probe in gmc64-games).
        const sprite = this.sprites[spriteIndex].asset?.sprite;
        const scene = this.scenes[this.activeScene];
        if (!sprite || !scene) return false;
        const frame = sprite.getFrame(this.spriteFrame(spriteIndex));
        if (!frame) return false;

        const position = this.spritePosition(spriteIndex);
        const gmX = Math.floor(position.x), gmY = Math.floor(position.y);
        const spriteWidthGm = sprite.width / 2;    // fat pixels
        const spriteHeightGm = sprite.height;

        // Iterate over sprite pixels in GM coordinate space
        for (let gmOffsetY = 0; gmOffsetY < spriteHeightGm; gmOffsetY++) {
            const pixelGmY = (gmY + gmOffsetY) & 0xFF;
            // Check if in visible Y range (50-249)
            if (pixelGmY < 50 || pixelGmY >= 250) continue;

            const sceneY = pixelGmY - 50;
            const frameY = gmOffsetY;

            for (let gmOffsetX = 0; gmOffsetX < spriteWidthGm; gmOffsetX++) {
                const pixelGmX = (gmX + gmOffsetX) & 0xFF;
                // Check if in visible X range (12-171)
                if (pixelGmX < 12 || pixelGmX >= 172) continue;

                // Convert to scene coordinates (160x200 fat pixels)
                const sceneX = pixelGmX - 12;

                // Check if this sprite pixel is non-transparent
                const frameX = gmOffsetX * 2; // Frame is in 320 space
                if (frameX >= frame.width || frameY >= frame.height) continue;

                const srcIdx = (frameY * frame.width + frameX) * 4;
                const alpha = frame.pixels[srcIdx + 3];
                if (alpha === 0) continue; // Transparent, skip

                // Check scene pixel's color index (0-3)
                const colorIndex = scene.getPixel(sceneX, sceneY);
                if (colorIndex === 2 || colorIndex === 3) {
                    return true; // Hit color slot 2 or 3
                }
            }
        }

        return false;
    }

    /**
     * Render a score value to a scene's offscreen canvas.
     * Called when score changes or when "displays on scene" is executed.
     * @param {number} scoreIdx - Which score (0 or 1)
     * @param {number} sceneIdx - Which scene to render to (0 or 1)
     */
    renderScoreToScene(scoreIdx, sceneIdx) {
        const scene = this.scenes[sceneIdx];
        if (!scene || !charset.loaded) {
            return;
        }

        const scoreStr = this.score[scoreIdx].toString().padStart(6, '0');

        // Draw directly to scene's pixel buffer using palette indices (0-3)
        charset.drawStringToScene(scene, scoreStr, this.scoreRow[scoreIdx], this.scoreCol[scoreIdx], this.scoreFgColor[scoreIdx], this.scoreBgColor[scoreIdx]);
    }

    /**
     * Update score display on assigned scene(s).
     * Called whenever a score value changes.
     * @param {number} scoreIdx - Which score changed (0 or 1)
     */
    // Moves the print position on by count characters, past the edges as text does
    advancePrint(count) {
        const place = gmCharset.placeAfter(this.printRow, this.printCol, count);
        this.printRow = place.row;
        this.printCol = place.column;
    }

    // Adds amount (0-255) x times to a score.
    //
    // GameMaker has a bug, copied here so that its games score the same: an amount of 128 or more
    // counts as 100 less. "add 1280 to score1" (128 x 10) adds 280. Measured for every amount; it
    // looks as if GameMaker tests for "100 or more" with a signed comparison.
    addToScore(scoreIdx, amount, times) {
        const added = amount >= 128 ? amount - 100 : amount;
        this.score[scoreIdx] = Math.min(999999, this.score[scoreIdx] + added * times);
        this.updateScoreDisplay(scoreIdx);
    }

    updateScoreDisplay(scoreIdx) {
        // Add/clear makes score visible and renders it
        this.scoreVisible[scoreIdx] = true;

        // Default to scene 0 if "displays on scene" was never called
        const sceneTarget = this.scoreScene[scoreIdx];

        if (sceneTarget === 0 || sceneTarget === 2) {
            this.renderScoreToScene(scoreIdx, 0); // scene 1
        }
        if (sceneTarget === 1 || sceneTarget === 2) {
            this.renderScoreToScene(scoreIdx, 1); // scene 2
        }
    }

    updateSpritePositions() {
        // Update sprite positions based on speed and direction
        for (let i = 0; i < this.sprites.length; i++) {
            const sprite = this.sprites[i];

            // A slot moves whether or not it shows anything; one that follows another doesn't by itself
            if (sprite.speed === 0 || sprite.follows !== null) continue;

            // Convert GameMaker direction (0-255) to angle in radians
            // 0 = up (270° in standard coords), 64 = right (0°), 128 = down (90°), 192 = left (180°)
            // GameMaker: 0=up, increases clockwise
            // We need: 0=up=-90°, 64=right=0°, 128=down=90°, 192=left=180°
            const gmAngle = (sprite.direction / 256) * 360; // 0-360 degrees
            const standardAngle = gmAngle - 90; // Convert GM angle (0=up) to standard (0=right)
            const radians = (standardAngle * Math.PI) / 180;

            // Calculate velocity based on verified speed formula
            // C64 pixels aren't square (320x200 on 4:3 display), so X and Y have different rates
            // Measured: X divisor ~46, Y divisor ~32. Tweaked for better feel.
            const pixelsPerFrameX = sprite.speed / 46;
            const pixelsPerFrameY = sprite.speed / 31.5;
            const velocityX = Math.cos(radians) * pixelsPerFrameX;
            const velocityY = Math.sin(radians) * pixelsPerFrameY;

            // Update position
            sprite.x += velocityX;
            sprite.y += velocityY;

            // Wrap around coordinate boundaries
            // GameMaker coordinates go from 0-255 for both X and Y
            if (sprite.x > 255) {
                sprite.x = 0;
            } else if (sprite.x < 0) {
                sprite.x = 255;
            }

            if (sprite.y > 255) {
                sprite.y = 0;
            } else if (sprite.y < 0) {
                sprite.y = 255;
            }
        }
    }

    // Advance sprite animation frames for all slots with animSpeed > 0.
    // Peer of updateSpritePositions: both mutate runtime sprite state
    // and both are callable independently of render() (so callers doing
    // silent state advance — poster generation, headless smoke tests —
    // can drive animation without touching the canvas).
    //
    // shouldAdvance mirrors what render's `advanceAnimation` toggle was:
    // pass true on every other frame to reproduce the ~30fps animation
    // cadence of the editor's run loop (see start()'s _loopAnimToggle).
    advanceSpriteAnimations(shouldAdvance = true) {
        if (!shouldAdvance) return;
        for (const slot of this.sprites) {
            if (!slot.asset || slot.follows !== null) continue;   // followers show their leader's frame
            const { numFrames } = slot.asset.sprite.header;

            if (slot.animSpeed <= 0) continue;

            // animateOnce: freeze on last frame, flag done, no advance. GKGM zeros
            // the animation speed at completion — so the next sprite swapped into
            // this slot inherits speed 0 (frozen) until a fresh 0x29 sets one.
            if (slot.animateOnce && slot.animFrame >= numFrames - 1) {
                slot.animateOnceDone = true;
                slot.animSpeed = 0;
                continue;
            }

            // Clamp animSpeed 1-31 so framesToSkip stays positive.
            const clampedSpeed = Math.max(1, Math.min(31, slot.animSpeed));
            const framesToSkip = 32 - clampedSpeed;

            if (typeof slot.skipCounter !== 'number' || isNaN(slot.skipCounter)) {
                slot.skipCounter = framesToSkip;
            }

            if (slot.skipCounter <= 0) {
                if (slot.animateOnce) {
                    slot.animFrame = Math.min(slot.animFrame + 1, numFrames - 1);
                } else {
                    slot.animFrame = (slot.animFrame + 1) % numFrames;
                }
                slot.skipCounter = framesToSkip;
            } else {
                slot.skipCounter--;
            }
        }
    }

    // Convenience wrapper: one full frame of state advance + render.
    // Equivalent to calling updateSpritePositions() + advanceSpriteAnimations()
    // + renderPixels() in sequence. Handy for embedders driving a manual
    // frame loop, or paused-preview modes.
    //
    // The main game loop (_loopTick) does NOT call this — it drives the
    // three pieces separately so state can advance at virtual-frame rate
    // (potentially multiple times per render) while pixels are painted
    // once per browser tick.
    //
    // Callers who want state advance without a paint (or the reverse)
    // should use the individual methods directly instead of a boolean
    // parameter here.
    updateAndRender() {
        this.updateSpritePositions();
        this.advanceSpriteAnimations(true);
        this.renderPixels();
    }

    // Pure pixel work — no state mutation. Blits scene + sprites and calls
    // present(). Called by _loopTick after it's already driven the virtual-
    // frame state updates. External callers who want a paint without state
    // advance can also use this directly.
    renderPixels() {
        if (!this.screenUpdateOn) return;

        // === 320×200 NATIVE RESOLUTION RENDERING ===
        // All rendering happens to screen.pixels (320×200 RGBA buffer).
        // Scene fills the buffer, then sprites blit on top, then present() displays.

        // Render scene background (or clear to black if no scene)
        const activeSceneObj = this.scenes[this.activeScene];
        if (activeSceneObj) {
            // Scene blits to pixel buffer (fills entire screen, no transparency)
            activeSceneObj.blitToBuffer(this.screen.pixels, c64Screen.WIDTH, c64Screen.HEIGHT);
        } else {
            // No scene - clear to black
            this.screen.clear(0, 0, 0);
        }

        // Priority mask used by "sprite under colors 2/3" slots — built
        // once per frame from the active scene and shared across all
        // "under" sprites. The "which indices are special" choice lives
        // here (C64 VIC hardware: colors 2 and 3 outrank sprites).
        const underMask = activeSceneObj?.getUnderMask(UNDER_SKIP_INDICES) || null;

        // Render sprites to pixel buffer
        // Lower numbered sprites are in front, so they're drawn last
        for (let i = this.sprites.length - 1; i >= 0; i--) {
            const slot = this.sprites[i];
            if (!slot.asset) continue;
            const { x, y } = this.spritePosition(i);
            // Takes GM coordinates and handles conversion and wrapping
            slot.asset.sprite.blitToBuffer(this.screen.pixels, c64Screen.WIDTH, c64Screen.HEIGHT, x, y,
                this.spriteFrame(i), slot.overUnder === 1 ? underMask : null, this.spriteColors(i));
        }

        // Present the composited frame to the canvas
        this.screen.present();

        // Draw collision hitboxes if enabled (drawn after present, directly to canvas)
        if (this.config.showHitboxes) {
            this.drawHitboxes();
        }
    }

    drawHitboxes() {
        // Hitboxes are in 320×200 coordinates, same as canvas
        // No scaling needed - draw directly to canvas after present()
        const ctx = this.screen.ctx;

        for (let i = 0; i < this.sprites.length; i++) {
            const hitbox = this.getHitbox(i);
            if (!hitbox) continue;

            // Draw rectangle outline (coordinates already in 320×200 space)
            ctx.strokeStyle = 'rgba(255, 0, 255, 0.8)';  // Magenta
            ctx.lineWidth = 1;
            ctx.strokeRect(hitbox.x, hitbox.y, hitbox.width, hitbox.height);

            // Draw sprite slot number
            ctx.fillStyle = 'rgba(255, 0, 255, 1)';
            ctx.font = '10px monospace';
            ctx.fillText(String(i + 1), hitbox.x + 1, hitbox.y + 9);
        }
    }
}

// Make available globally for browser and Node.js testing
if (typeof globalThis !== 'undefined') {
    globalThis.gmVM = gmVM;
}
