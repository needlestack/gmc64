/**
 * gmDisk.js - GameMaker Disk Management Layer
 *
 * Wraps D64 (d64lib.js) with GM-specific functionality:
 * - localStorage persistence per page
 * - GM file type definitions (/SPR, /PIC, /SND, /SNG, /PRG)
 * - Unified popup UI for disk operations
 *
 * Usage:
 *   // Initialize (typically on page load)
 *   const disk = new GMDisk();
 *   disk.autoLoad();  // Load from localStorage if available
 *
 *   // Show file picker popup
 *   disk.showPopup({
 *       fileType: GMDisk.FILE_TYPES.SPRITE,
 *       onSelect: (fileName, data) => { ... }
 *   });
 *
 *   // Direct file operations
 *   const files = disk.listFiles(GMDisk.FILE_TYPES.SPRITE);
 *   const data = disk.loadFile('PLAYER/SPR');
 *   disk.saveFile('PLAYER/SPR', data);
 */

class GMDisk {
    // =========================================================================
    // FILE TYPE DEFINITIONS
    // =========================================================================

    static FILE_TYPES = {
        SPRITE:  { extension: '/SPR', label: 'Sprites',  filter: name => name.endsWith('/SPR') },
        SCENE:   { extension: '/PIC', label: 'Scenes',   filter: name => name.endsWith('/PIC') },
        SOUND:   { extension: '/SND', label: 'Sounds',   filter: name => name.endsWith('/SND') },
        MUSIC:   { extension: '/SNG', label: 'Music',    filter: name => name.endsWith('/SNG') },
        PROGRAM: { extension: '/PRG', label: 'Programs', filter: name => name.endsWith('/PRG') },
        ALL:     { extension: '',     label: 'All',      filter: () => true }
    };

    // Friendly singular type label shown in the directory's "type" column.
    static _typeLabel(ext) {
        switch ((ext || '').toUpperCase()) {
            case '/SPR': return 'sprite';
            case '/PIC': return 'scene';
            case '/SND': return 'sound';
            case '/SNG': return 'music';
            case '/PRG': return 'program';
            // Synthetic markers for non-extension groups. Neither is a
            // real disk extension — the popup uses them so the rows can
            // still label their type column.
            case 'STANDALONE': return 'standalone';
            case 'NON_GM':     return 'non-GameMaker';
            default:     return '';
        }
    }

    // Extension → editor page for cross-editor dispatch. Clicking a
    // dimmed non-primary GM file in the disk popup navigates the browser
    // to the target editor with ?disk=pool:<id>&file=<name> so the
    // target picks up the same disk and auto-loads the file.
    static _editorForExt(ext) {
        switch ((ext || '').toUpperCase()) {
            case '/SPR': return 'sprite-maker';
            case '/PIC': return 'scene-maker';
            case '/SND': return 'sound-maker';
            case '/SNG': return 'music-maker';
            case '/PRG': return 'program-editor';
            // Standalone exports (synthetic ext) also open in the program
            // editor — it's the only editor that detects the $0302 magic
            // and routes the bytes through standaloneToPRG. Dispatch to it
            // directly rather than the editor.html redirect stub.
            case 'STANDALONE': return 'program-editor';
            default:     return null;
        }
    }

    // GM's filename pattern: exactly 6 chars (space-padded if shorter) + slash
    // + 3-char known extension. This popup is a GM file finder, not a generic
    // disk browser, so anything else on the disk is silently skipped.
    static _isGmFile(fileName) {
        return /^.{6}\/(SPR|PIC|SND|SNG|PRG)$/i.test(fileName);
    }

    // Standalone GameMaker exports have no filename extension (single
    // words or numeric names like "ALIENS", "1", "2") but are distinguishable
    // by:
    //   - directory-entry block count of 191 (fixed size for the format)
    //   - load address $0302 in the first two bytes (the self-launching-
    //     via-IRQ-vector trick — no other C64 file type loads here)
    // Both checks are cheap: block count comes from the directory entry;
    // magic bytes require reading only the file's first sector.
    static _isStandaloneEntry(disk, entry) {
        if (entry.fileSize !== 191) return false;
        // getChainedData reads the whole chain — potentially ~48KB per call.
        // We only need the first two bytes, so limit to the start sector.
        // No public "read N bytes" method exists yet; the 191-block cost
        // per candidate is bearable given how few extension-less files
        // typically live on a GM disk.
        try {
            const data = disk.getChainedData(entry.startTrack, entry.startSector);
            return data && data.length >= 2 && data[0] === 0x02 && data[1] === 0x03;
        } catch (e) {
            return false;
        }
    }

    // Long disk filenames (uploaded .d64 files) can blow out the disk picker
    // layout. Collapse anything >30 chars to "first 20 … last 10" — keeps
    // the start (often the meaningful part) AND the tail (often a version
    // or unique suffix) while cutting boring middle.
    static _truncateDiskName(name) {
        if (!name || name.length <= 30) return name;
        return name.slice(0, 20) + '…' + name.slice(-10);
    }

    // =========================================================================
    // SHARED DISK POOL (static)
    // =========================================================================
    // All disks (inserted or created via Blank) live in a single shared pool in
    // localStorage. Each editor remembers which disk it's currently viewing.
    //
    // Storage layout:
    //   gm_disk_pool_index            JSON: [{id, name, diskName}, ...]
    //   gm_disk_pool_data_<id>        base64-encoded disk bytes per disk
    //   gm_disk_selection_<page>      id of disk currently selected by that tool

    static POOL_INDEX_KEY = 'gm_disk_pool_index';
    static POOL_DATA_PREFIX = 'gm_disk_pool_data_';
    static SELECTION_PREFIX = 'gm_disk_selection_';   // legacy per-editor selection (pre-shared)
    static CURRENT_KEY = 'gm_disk_current';           // the ONE working disk shared across all editors

    static _migrated = false;

    static getPool() {
        this._ensureMigrated();
        try {
            const raw = localStorage.getItem(this.POOL_INDEX_KEY);
            return raw ? JSON.parse(raw) : [];
        } catch (e) {
            return [];
        }
    }

    static _savePoolIndex(index) {
        localStorage.setItem(this.POOL_INDEX_KEY, JSON.stringify(index));
    }

    static _getDiskBytes(id) {
        const base64 = localStorage.getItem(this.POOL_DATA_PREFIX + id);
        if (!base64) return null;
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    static _putDiskBytes(id, bytes) {
        // String.fromCharCode.apply on a 174KB array blows the V8 arg limit, so
        // chunk it. 32KB chunks are well under the limit on every engine.
        const CHUNK = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        localStorage.setItem(this.POOL_DATA_PREFIX + id, btoa(binary));
    }

    /**
     * Thrown by addToPool when localStorage has no room for another disk beside the space
     * kept for autosaves, GMTools.session.RESERVE (browsers allow ~5MB per site; a disk is
     * ~233KB once base64-encoded, so ~20 disks).
     * Nothing has been written. Callers open the disk with openInMemory() and say so.
     */
    static PoolFullError = class PoolFullError extends Error {
        constructor(diskName) {
            super(`no room in saved disks for ${diskName}`);
            this.name = 'PoolFullError';
        }
    };

    // QuotaExceededError is the standard name; older Firefox used
    // NS_ERROR_DOM_QUOTA_REACHED (code 1014), old WebKit only code 22.
    static _isQuotaError(e) {
        return e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
                     e.code === 22 || e.code === 1014);
    }

    /** The user-facing line for a disk that's open but couldn't be saved. */
    static poolFullMessage(diskName) {
        return `Saved disks are full: ${diskName} is open but won't be kept. Eject a disk to make room.`;
    }

    static _newId() {
        return 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    }

    static async _hashBytes(bytes) {
        // Prefer crypto.subtle (available on HTTPS + localhost); fall
        // back to a non-crypto hash otherwise. We only use the result
        // for pool dedup, not for anything security-sensitive.
        //
        // The fallback matters because gmc64 gets tested / used over
        // LAN HTTP (`http://192.168.x.y:8000`) — Web Crypto requires a
        // "secure context" and refuses to expose `crypto.subtle` on
        // plain HTTP. Without a fallback, the demo disk (and every
        // disk add) fails with "undefined is not an object" here.
        if (globalThis.crypto && crypto.subtle && crypto.subtle.digest) {
            try {
                const buffer = await crypto.subtle.digest('SHA-256', bytes);
                return Array.from(new Uint8Array(buffer))
                    .map(b => b.toString(16).padStart(2, '0'))
                    .join('');
            } catch { /* fall through */ }
        }
        // FNV-1a with two independent 32-bit seeds → 64-bit fingerprint.
        // For a personal disk pool (dozens of entries at most) collision
        // odds are negligible. Prefix so a fallback hash can't collide
        // with a shorter prefix of a SHA-256 hash stored during a prior
        // HTTPS visit — matters if the user later crosses contexts.
        let h1 = 0x811c9dc5 | 0;   // FNV offset basis
        let h2 = 0x1b873593 | 0;   // second seed (arbitrary independent constant)
        for (let i = 0; i < bytes.length; i++) {
            h1 ^= bytes[i]; h1 = Math.imul(h1, 0x01000193);
            h2 ^= bytes[i]; h2 = Math.imul(h2, 0xcc9e2d51);
        }
        return 'fnv:' +
            (h1 >>> 0).toString(16).padStart(8, '0') +
            (h2 >>> 0).toString(16).padStart(8, '0');
    }

    /**
     * Backfill SHA-256 hashes for any pool entries that lack them (e.g. entries
     * migrated from the legacy per-tool storage layout, which was sync-only).
     */
    static async _ensureHashes() {
        const index = this.getPool();
        let changed = false;
        for (const entry of index) {
            if (entry.hash) continue;
            const bytes = this._getDiskBytes(entry.id);
            if (!bytes) continue;
            entry.hash = await this._hashBytes(bytes);
            changed = true;
        }
        if (changed) this._savePoolIndex(index);
    }

    /**
     * Add a disk to the pool, deduplicating by SHA-256 of the bytes. Returns the
     * id of the matching existing entry if one is found, otherwise the new id.
     * Throws GMDisk.PoolFullError, with the pool unchanged, when storage is full.
     */
    static async addToPool(bytes, name) {
        // Store and hash sector data only, so an image with an error-info tail and the
        // same image without one are one pool entry (see D64.normalizeImage).
        bytes = D64.normalizeImage(bytes) || bytes;
        await this._ensureHashes();
        const hash = await this._hashBytes(bytes);

        const index = this.getPool();
        const existing = index.find(e => e.hash === hash);
        if (existing) return existing.id;

        const id = this._newId();
        const tempDisk = new D64(bytes);
        index.push({ id, name, diskName: tempDisk.getDiskName(), hash });
        try {
            this._putDiskBytes(id, bytes);
            // Checked with the disk in place, before the index lists it: disks may fill
            // storage only up to the space kept for the editors' autosaves.
            if (!GMTools.session.hasRoom()) throw new GMDisk.PoolFullError(name);
            this._savePoolIndex(index);
        } catch (e) {
            // Either write can hit the quota, or leave too little room. Remove the bytes if they landed, so a
            // failed add leaves no orphaned data taking up the space it ran out of.
            localStorage.removeItem(this.POOL_DATA_PREFIX + id);
            if (GMDisk._isQuotaError(e)) throw new GMDisk.PoolFullError(name);
            throw e;
        }
        return id;
    }

    /**
     * Remove a disk from the pool (global — affects all editors).
     */
    static removeFromPool(id) {
        const index = this.getPool().filter(e => e.id !== id);
        this._savePoolIndex(index);
        localStorage.removeItem(this.POOL_DATA_PREFIX + id);
        GMTools.session.retry();   // the space may be what a failed autosave was waiting for
    }

    /**
     * Update an existing pool entry's data and/or metadata.
     */
    static updatePoolEntry(id, { name, diskName, data } = {}) {
        const index = this.getPool();
        const entry = index.find(e => e.id === id);
        if (!entry) return;
        if (name !== undefined) entry.name = name;
        if (diskName !== undefined) entry.diskName = diskName;
        this._savePoolIndex(index);
        if (data !== undefined) this._putDiskBytes(id, data);
    }

    /**
     * One-time silent migration of legacy per-tool storage into the shared pool.
     * Legacy keys (gm_disk_<page>) are removed after migration.
     */
    static _ensureMigrated() {
        if (this._migrated) return;
        this._migrated = true;

        const pages = ['editor', 'sprite-maker', 'sound-maker', 'scene-maker', 'music-maker'];
        // Read the (recursive-safe) pool once; addToPool is async, so migration
        // must inline its work. Hashes are backfilled lazily by _ensureHashes.
        const index = this.getPool();
        let changed = false;
        for (const page of pages) {
            const dataKey = `gm_disk_${page}`;
            const nameKey = `${dataKey}_name`;
            const stored = localStorage.getItem(dataKey);
            if (!stored) continue;
            try {
                const binary = atob(stored);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const name = localStorage.getItem(nameKey) || `${page}.d64`;

                const id = this._newId();
                const tempDisk = new D64(bytes);
                index.push({ id, name, diskName: tempDisk.getDiskName() });
                this._putDiskBytes(id, bytes);

                localStorage.setItem(this.SELECTION_PREFIX + page, id);
                localStorage.removeItem(dataKey);
                localStorage.removeItem(nameKey);
                changed = true;
            } catch (e) {
                console.warn('GMDisk: legacy migration failed for', page, e.message);
            }
        }
        if (changed) this._savePoolIndex(index);
    }

    /**
     * Seed the shared working-disk selection from a legacy per-editor selection (one-time upgrade).
     * Prefers `preferredKey` (this editor's old key); else the first surviving per-editor selection.
     * Returns a pool id that still exists, or null.
     */
    static _adoptLegacySelection(preferredKey) {
        const pool = this.getPool();
        const valid = id => id && pool.some(e => e.id === id);
        const pref = localStorage.getItem(preferredKey);
        if (valid(pref)) return pref;
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(this.SELECTION_PREFIX)) {
                const v = localStorage.getItem(k);
                if (valid(v)) return v;
            }
        }
        return null;
    }

    // =========================================================================
    // CONSTRUCTOR
    // =========================================================================

    /**
     * Create a GMDisk instance
     * @param {Object} options
     * @param {string} options.selectionKey - per-tool selection key (default: auto from page name)
     * @param {HTMLElement} options.container - Container for popup (default: document.body)
     */
    constructor(options = {}) {
        const pageName = window.location.pathname.split('/').pop().replace('.html', '') || 'default';
        // One working disk shared across all editors: default to the shared CURRENT_KEY rather than a
        // per-editor key, so inserting/switching a disk in one editor is seen in every other editor.
        this.selectionKey = options.selectionKey || GMDisk.CURRENT_KEY;
        this._legacyKey = `${GMDisk.SELECTION_PREFIX}${pageName}`;   // pre-shared per-editor key, for the one-time upgrade seed

        this.container = options.container || document.body;

        // Current disk state — pointer into the shared pool
        this.disk = null;             // D64 instance for the currently-selected disk
        this.diskFileName = '';       // Original .d64 filename
        this.currentDiskId = null;    // Pool id of the currently-selected disk

        // Popup state
        this.popup = null;
        this.popupOptions = null;

        this.selectedIndex = -1;
        this.directoryEntries = [];

        this._onKeyDown = this._onKeyDown.bind(this);
    }

    // =========================================================================
    // PERSISTENCE — backed by the shared pool
    // =========================================================================

    /**
     * Push the in-memory disk back to the pool entry it came from.
     */
    save() {
        if (!this.disk || !this.currentDiskId) return false;
        try {
            GMDisk.updatePoolEntry(this.currentDiskId, {
                diskName: this.disk.getDiskName(),
                data: this.disk.getData()
            });
            return true;
        } catch (e) {
            console.warn('GMDisk: Failed to save to pool:', e.message);
            return false;
        }
    }

    /**
     * Load this tool's selected disk from the pool. If the selection is stale
     * or absent, falls back to the first disk in the pool.
     * @returns {boolean} true if a disk was loaded
     */
    load() {
        let savedId = localStorage.getItem(this.selectionKey);
        // Upgrade seed: the first time we read the shared key and it's empty, adopt any existing
        // per-editor selection so a user's current working disk carries over instead of jumping to
        // the first disk in the pool. Runs once (the write below makes it non-empty thereafter).
        if (!savedId && this.selectionKey === GMDisk.CURRENT_KEY) {
            savedId = GMDisk._adoptLegacySelection(this._legacyKey);
            if (savedId) localStorage.setItem(this.selectionKey, savedId);
        }
        if (savedId && this.selectDisk(savedId)) return true;

        // Stale or missing selection — fall back to first disk in pool
        const pool = GMDisk.getPool();
        if (pool.length > 0) return this.selectDisk(pool[0].id);

        // Pool empty
        this.disk = null;
        this.diskFileName = '';
        this.currentDiskId = null;
        localStorage.removeItem(this.selectionKey);
        return false;
    }

    /**
     * Switch this tool to a different disk from the pool.
     * @returns {boolean} true if the disk was loaded successfully
     */
    selectDisk(id) {
        const entry = GMDisk.getPool().find(e => e.id === id);
        if (!entry) return false;
        const bytes = GMDisk._getDiskBytes(id);
        if (!bytes) return false;
        try {
            this.disk = new D64(bytes);
            this.diskFileName = entry.name;
            this.currentDiskId = id;
            localStorage.setItem(this.selectionKey, id);
            return true;
        } catch (e) {
            console.warn('GMDisk: Failed to instantiate D64:', e.message);
            return false;
        }
    }

    /**
     * Make `bytes` the current disk without adding it to the pool: no localStorage write.
     * play.html uses this (playing shouldn't store anything), and editors fall back to it
     * when the pool is full. With no pool entry, save() keeps edits in memory only, and the
     * stored selection is left alone, so the next page load returns to the last saved disk.
     * @returns {boolean} true
     */
    openInMemory(bytes, name) {
        this.disk = new D64(D64.normalizeImage(bytes) || bytes);
        this.diskFileName = name;
        this.currentDiskId = null;
        return true;
    }

    /**
     * Keep this editor's inserted disk in sync when the shared working disk is switched in ANOTHER
     * tab. The `storage` event fires only in other tabs, so when CURRENT_KEY changes we silently
     * repoint this instance at the new disk — the picker / save / load then use it, like a 1541
     * where every tool reads whatever disk is in the drive. The current in-progress edit is left
     * untouched; the disk stays partitioned behind the file popup, so no UI notice is needed.
     */
    onExternalChange() {
        if (this.selectionKey !== GMDisk.CURRENT_KEY) return;   // only the shared working disk syncs cross-tab
        window.addEventListener('storage', (e) => {
            if (e.key !== GMDisk.CURRENT_KEY || !e.newValue) return;
            if (e.newValue === this.currentDiskId) return;       // already on this disk
            this.selectDisk(e.newValue);
        });
    }

    /**
     * Re-read the current disk's bytes from the shared pool, replacing
     * the in-memory D64 instance. Use this when another editor might
     * have written to the same disk (saved a sprite, scene, etc.) and
     * our cached `this.disk` would otherwise miss the new files.
     */
    refresh() {
        if (this.currentDiskId) this.selectDisk(this.currentDiskId);
    }

    /**
     * Eject the current disk: removes it from the shared pool (affects every
     * editor that was viewing it) and snaps this tool to the next available
     * disk in the pool (or no-disk if the pool is empty).
     */
    clear() {
        if (this.currentDiskId) {
            GMDisk.removeFromPool(this.currentDiskId);
        }
        this.currentDiskId = null;
        this.disk = null;
        this.diskFileName = '';
        localStorage.removeItem(this.selectionKey);

        // Snap to next available disk
        const pool = GMDisk.getPool();
        if (pool.length > 0) this.selectDisk(pool[0].id);
    }

    /**
     * Create a fresh blank disk, add it to the pool, and select it.
     * A random disk id is used so that clicking Blank D64 twice in a row
     * produces two distinct disks (otherwise the SHA-256 dedup would collapse
     * deterministic blank-disk bytes into a single pool entry).
     */
    async createBlank(name = null, diskId = null) {
        // Default to a unique auto-numbered name ("NEW DISK 01", "NEW DISK 02",
        // …) so successive Blank-Disk clicks don't pile up identically-named
        // files. Explicit names (passed by callers) pass through untouched.
        const useName = name || `NEW DISK ${String(GMDisk._nextNewDiskNumber()).padStart(2, '0')}`;
        const id2 = diskId || GMDisk._randomDiskId();
        const d64 = D64.createEmpty(useName, id2);
        const safeName = (useName.replace(/[^A-Z0-9 ]/gi, '').trim().toUpperCase() || 'NEW') + '.d64';
        const poolId = await GMDisk.addToPool(d64.getData(), safeName);
        this.selectDisk(poolId);
    }

    // Walk the pool looking for "NEW DISK NN" entries and return max+1. Used
    // by createBlank when no explicit name is passed. Counts both pool
    // filenames ("NEW DISK 03.d64") and disk names ("NEW DISK 03") so a
    // rename of either side still bumps the next auto-number correctly.
    static _nextNewDiskNumber() {
        const pool = GMDisk.getPool();
        let max = 0;
        const filenameRe = /^NEW DISK (\d+)\.d64$/i;
        const diskNameRe = /^NEW DISK (\d+)$/i;
        for (const entry of pool) {
            const m = (entry.name || '').match(filenameRe)
                  || (entry.diskName || '').match(diskNameRe);
            if (m) max = Math.max(max, parseInt(m[1], 10));
        }
        return max + 1;
    }

    static _randomDiskId() {
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        return chars[Math.floor(Math.random() * chars.length)] + chars[Math.floor(Math.random() * chars.length)];
    }

    /**
     * Auto-load on page open — selects this tool's last-used disk, or the
     * first disk in the pool if none was previously selected.
     */
    autoLoad() {
        return this.load();
    }

    // =========================================================================
    // DISK OPERATIONS
    // =========================================================================

    /**
     * Check if a disk is loaded
     */
    hasDisk() {
        return this.disk !== null;
    }

    /**
     * Get disk name
     */
    getDiskName() {
        return this.disk ? this.disk.getDiskName() : '';
    }

    /**
     * Get free blocks
     */
    getFreeBlocks() {
        return this.disk ? this.disk.getFreeBlocks() : 0;
    }

    /**
     * List files, optionally filtered by type
     * @param {Object} fileType - One of GMDisk.FILE_TYPES (optional)
     * @returns {Array} Array of directory entries
     */
    listFiles(fileType = null) {
        if (!this.disk) return [];

        const entries = this.disk.getDirectory();
        if (!fileType || fileType === GMDisk.FILE_TYPES.ALL) {
            return entries;
        }
        return entries.filter(e => fileType.filter(e.fileName));
    }

    /**
     * Load a file by name
     * @param {string} fileName
     * @returns {Uint8Array|null}
     */
    loadFile(fileName) {
        if (!this.disk) return null;
        return this.disk.readFile(fileName);
    }

    /**
     * Save a file to disk
     * @param {string} fileName
     * @param {Uint8Array} data
     * @param {boolean} overwrite - Delete existing file first (default: true)
     * @returns {boolean}
     */
    saveFile(fileName, data, overwrite = true) {
        if (!this.disk) return false;

        try {
            // Check if file exists
            const existing = this.disk.getDirectory().find(
                e => e.fileName.trim().toUpperCase() === fileName.trim().toUpperCase()
            );

            if (existing) {
                if (overwrite) {
                    this.disk.deleteFile(fileName);
                } else {
                    throw new Error(`File "${fileName}" already exists`);
                }
            }

            this.disk.writeFile(fileName, data, D64.FILE_TYPE_PRG);
            this.save();  // Persist to localStorage
            return true;
        } catch (e) {
            console.error('GMDisk: saveFile failed:', e.message);
            return false;
        }
    }

    /**
     * Delete a file
     * @param {string} fileName
     * @returns {boolean}
     */
    deleteFile(fileName) {
        if (!this.disk) return false;

        try {
            this.disk.deleteFile(fileName);
            this.save();
            return true;
        } catch (e) {
            console.error('GMDisk: deleteFile failed:', e.message);
            return false;
        }
    }

    /**
     * Download disk as .d64 file
     * @param {string} filename - Download filename (default: original name or 'disk.d64')
     */
    download(filename = null) {
        if (!this.disk) return;

        const downloadName = filename || this.diskFileName || 'disk.d64';
        const blob = this.disk.toBlob();
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // =========================================================================
    // FILE INPUT HANDLING
    // =========================================================================

    /**
     * Load a D64 from a File object (from file input)
     * @param {File} file
     * @returns {Promise<boolean>}
     */
    async loadFromFile(file) {
        return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = async (e) => {
                try {
                    const bytes = new Uint8Array(e.target.result);
                    new D64(bytes); // validate
                    const ok = await this._insertBytes(bytes, file.name);
                    resolve(ok);
                } catch (err) {
                    console.error('GMDisk: Failed to load D64:', err.message);
                    resolve(false);
                }
            };
            reader.onerror = () => resolve(false);
            reader.readAsArrayBuffer(file);
        });
    }

    /**
     * Insert bytes into the pool with collision handling. Returns true if a disk
     * was selected (whether by adding or by switching to an existing entry).
     *
     * - same hash → silent dedup (select existing)
     * - different hash, same filename → prompt "Replace existing X.d64? yes/no"
     * - different hash, different filename → add as new
     */
    async _insertBytes(bytes, fileName) {
        // Normalise before hashing, or the dedupe below compares error-tailed bytes
        // against pool entries that addToPool stored without the tail.
        bytes = D64.normalizeImage(bytes) || bytes;
        await GMDisk._ensureHashes();
        const hash = await GMDisk._hashBytes(bytes);
        const pool = GMDisk.getPool();

        const hashMatch = pool.find(e => e.hash === hash);
        if (hashMatch) {
            this.selectDisk(hashMatch.id);
            this._updatePopupDirectory();
            return true;
        }

        const nameMatch = pool.find(e => e.name === fileName);
        if (nameMatch) {
            const replace = await this._askReplace(fileName);
            if (!replace) return false;
            GMDisk.removeFromPool(nameMatch.id);
        }

        let id;
        try {
            id = await GMDisk.addToPool(bytes, fileName);
        } catch (e) {
            if (!(e instanceof GMDisk.PoolFullError)) throw e;
            // Open it anyway and say why it won't stay, instead of failing silently.
            this.openInMemory(bytes, fileName);
            this._updatePopupDirectory();
            this.showInfoMessage(GMDisk.poolFullMessage(fileName));
            return true;
        }
        this.selectDisk(id);
        this._updatePopupDirectory();
        return true;
    }

    // =========================================================================
    // POPUP UI
    // =========================================================================

    /**
     * Show the disk popup
     * @param {Object} options
     * @param {Object} options.fileType - GMDisk.FILE_TYPES value (default: ALL)
     * @param {Function} options.onSelect - Callback(fileName, data) when file selected
     * @param {Function} options.onClose - Callback when popup closed
     * @param {boolean} options.showSave - Show save button (default: false)
     * @param {Function} options.onSave - Callback for save button
     * @param {string} options.title - Popup title (default: 'D64 Disk')
     * @param {Array} options.customButtons - Array of {label, onClick} for page-specific actions
     */
    showPopup(options = {}) {
        this.popupOptions = {
            fileType: options.fileType || GMDisk.FILE_TYPES.ALL,
            onSelect: options.onSelect || null,
            onClose: options.onClose || null,
            showSave: options.showSave || false,
            onSave: options.onSave || null,
            title: options.title || 'D64 Disk Drive',
            customButtons: options.customButtons || [],
            suggestedSaveName: options.suggestedSaveName || null
        };

        this._createPopup();
        this._updatePopupDirectory();

        // Keyboard handler runs in CAPTURE phase. Editor pages have their
        // own bubble-phase window keydown listeners that interpret arrow
        // keys as program-editor navigation; without capture we'd fire
        // last (they registered first) and the editor would see keys
        // pressed inside the popup. With capture we run first and
        // stopImmediatePropagation in the handler kills the leak.
        window.addEventListener('keydown', this._onKeyDown, { capture: true });
    }

    /**
     * Close the popup
     */
    closePopup() {
        // Close any active prompt first so its document-level
        // outside-mousedown listener gets unregistered (and any
        // awaiting Promise — e.g. _askReplace — resolves).
        if (this._activePrompt) this._activePrompt.restore();

        if (this.popup) {
            this.popup.remove();
            this.popup = null;
        }

        window.removeEventListener('keydown', this._onKeyDown, { capture: true });
        this.selectedIndex = -1;
        this.directoryEntries = [];

        if (this.popupOptions?.onClose) {
            this.popupOptions.onClose();
        }
        this.popupOptions = null;
    }

    // =========================================================================
    // POPUP INTERNALS
    // =========================================================================

    _createPopup() {
        // Remove existing popup if any
        if (this.popup) {
            this.popup.remove();
        }

        // Page actions. The last one shares the bottom row with Download D64; any others stack
        // above it in a full-width row, so a long label (e.g. "Export Game Assets to New
        // Disk") gets the whole dialog width instead of wrapping beside Download.
        const customBtn = (btn, i) => `<button class="gm-disk-custom" data-custom-index="${i}">${btn.label}</button>`;
        const customs = this.popupOptions.customButtons;
        const extraCustomHtml = customs.slice(0, -1).map(customBtn).join('');
        const lastCustomHtml = customs.length ? customBtn(customs[customs.length - 1], customs.length - 1) : '';

        // Create overlay (uses standard classes from c64-ui.css)
        this.popup = document.createElement('div');
        this.popup.className = 'popup-overlay';
        this.popup.innerHTML = `
            <div class="popup-dialog gm-disk-dialog">
                <button class="gm-disk-close popup-close-x">X</button>
                <div class="popup-title">${this.popupOptions.title}</div>
                <div class="gm-disk-disk-row">
                    <button class="gm-disk-insert">Insert Disk</button>
                    <button class="gm-disk-blank">New Disk</button>
                    <button class="gm-disk-rename">Rename Disk</button>
                    <button class="gm-disk-eject">Eject</button>
                </div>
                <input type="file" class="gm-disk-file-input" accept=".d64" style="display:none">
                <div class="gm-disk-message-bar">
                    <!-- All prompts share .gm-disk-prompt for the yellow-text
                         + flex-1 + chip styling. They're mutually exclusive:
                         only one is visible at a time, managed by _openPrompt. -->
                    <span class="gm-disk-prompt gm-disk-overwrite-prompt" hidden>
                        overwrite? <a class="gm-disk-overwrite-yes">yes</a>&nbsp;&nbsp;<a class="gm-disk-overwrite-no">no</a>
                    </span>
                    <span class="gm-disk-prompt gm-disk-replace-prompt" hidden>
                        <span class="gm-disk-replace-text"></span>&nbsp;<a class="gm-disk-replace-yes">yes</a>&nbsp;&nbsp;<a class="gm-disk-replace-no">no</a>
                    </span>
                    <span class="gm-disk-prompt gm-disk-delete-prompt" hidden>
                        delete? <a class="gm-disk-delete-yes">yes</a>&nbsp;&nbsp;<a class="gm-disk-delete-no">no</a>
                    </span>
                    <span class="gm-disk-prompt gm-disk-eject-prompt" hidden>
                        eject? <a class="gm-disk-eject-yes">yes</a>&nbsp;&nbsp;<a class="gm-disk-eject-no">no</a>
                    </span>
                    <!-- Shared name-prompt: used by both Rename Disk and New
                         Disk. The triggering button gets an .active highlight
                         while the prompt is open and stands in for any "you're
                         in this mode" label. -->
                    <span class="gm-disk-prompt gm-disk-prompt--form gm-disk-name-prompt" hidden>
                        <input type="text" class="gm-disk-name-prompt-input" maxlength="40" autocomplete="off" spellcheck="false">
                        <span class="gm-disk-name-prompt-actions">
                            <a class="gm-disk-name-prompt-ok">ok</a>&nbsp;&nbsp;<a class="gm-disk-name-prompt-cancel">cancel</a>
                        </span>
                    </span>
                    <span class="gm-disk-info-message" hidden></span>
                </div>
                <div class="info-bar">
                    <div class="gm-disk-name">
                        <span class="gm-disk-filename">No disk loaded</span>
                        <span class="gm-disk-free"></span>
                    </div>
                </div>
                <div class="file-list-container">
                    <table class="file-list">
                        <thead class="file-list-head">
                            <tr>
                                <th class="file-list-header-name">filename</th>
                                <th class="file-list-header-type">type</th>
                                <th class="file-list-header-blocks">blocks</th>
                            </tr>
                        </thead>
                        <tbody class="gm-disk-files"></tbody>
                    </table>
                </div>
                <!-- File-scoped actions row, directly under the listing.
                     Delete is left-aligned (destructive — kept away from the
                     constructive controls). Load + filename + Save are
                     pushed to the right as the "save-and-load" cluster. -->
                <div class="gm-disk-file-actions-row">
                    <button class="gm-disk-delete" disabled>Delete</button>
                    <button class="gm-disk-load gm-disk-actions-right" disabled>Load</button>
                    ${this.popupOptions.showSave ? `
                    <input type="text" class="gm-disk-name-input" maxlength="6" placeholder="filename" autocomplete="off" spellcheck="false">
                    <button class="gm-disk-save">Save</button>` : ''}
                </div>
                ${extraCustomHtml ? `<div class="gm-disk-extra-actions">${extraCustomHtml}</div>` : ''}
                <div class="popup-buttons-bottom">
                    <div class="popup-buttons-left">
                        <button class="gm-disk-download">Download D64</button>
                    </div>
                    <div class="popup-buttons-right">
                        ${lastCustomHtml}
                    </div>
                </div>
            </div>
        `;

        // Wire up events
        const fileInput = this.popup.querySelector('.gm-disk-file-input');
        const insertBtn = this.popup.querySelector('.gm-disk-insert');
        const blankBtn = this.popup.querySelector('.gm-disk-blank');
        const renameBtn = this.popup.querySelector('.gm-disk-rename');
        const ejectBtn = this.popup.querySelector('.gm-disk-eject');
        const saveBtn = this.popup.querySelector('.gm-disk-save');
        const downloadBtn = this.popup.querySelector('.gm-disk-download');
        const closeBtn = this.popup.querySelector('.gm-disk-close');

        insertBtn.onclick = () => {
            // Dismiss any active prompt before opening the OS file
            // picker (we'd otherwise leave it visible behind the picker
            // with its trigger button still highlighted).
            this._activePrompt?.restore();
            fileInput.click();
        };
        fileInput.onclick = () => { fileInput.value = ''; };  // Allow re-selecting same file
        fileInput.onchange = async (e) => {
            if (e.target.files[0]) {
                await this.loadFromFile(e.target.files[0]);
                this._updatePopupDirectory();
            }
        };

        blankBtn.onclick = () => this._showNewDiskPrompt();
        renameBtn.onclick = () => this._showRenamePrompt();

        ejectBtn.onclick = () => this._showEjectPrompt();

        if (saveBtn) {
            const input = this.popup.querySelector('.gm-disk-name-input');

            // Pre-fill with the tool's current filename if provided
            const suggested = this.popupOptions.suggestedSaveName;
            if (suggested) {
                const raw = typeof suggested === 'function' ? suggested() : suggested;
                input.value = this._baseNameForInput(raw);
            }

            // Hard-constrain input: lowercase, [a-z0-9 ], 6 chars
            input.addEventListener('input', () => {
                const cleaned = input.value.toLowerCase().replace(/[^a-z0-9 ]/g, '').substring(0, 6);
                if (input.value !== cleaned) input.value = cleaned;
            });

            // Enter in the input triggers save
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this._triggerSave();
                }
            });

            saveBtn.onclick = () => this._triggerSave();
        }

        downloadBtn.onclick = () => this.download();
        closeBtn.onclick = () => this.closePopup();

        // Per-file action buttons. Disabled until the user selects a row.
        const loadBtn = this.popup.querySelector('.gm-disk-load');
        const deleteBtn = this.popup.querySelector('.gm-disk-delete');
        loadBtn.onclick = () => this._loadSelected();
        deleteBtn.onclick = () => this._promptDelete();

        // Wire up custom buttons
        const customBtns = this.popup.querySelectorAll('.gm-disk-custom');
        customBtns.forEach(btn => {
            const index = parseInt(btn.dataset.customIndex);
            btn.onclick = () => {
                const customBtn = this.popupOptions.customButtons[index];
                if (customBtn && customBtn.onClick) {
                    customBtn.onClick();
                }
            };
        });

        // Close on overlay click (but not dialog click)
        this.popup.onclick = (e) => {
            if (e.target === this.popup) {
                this.closePopup();
            }
        };

        this.container.appendChild(this.popup);
    }

    // Strip the fileType extension from a filename so it's safe to put in the input.
    // Accepts either "PLAYER" or "PLAYER/SPR" or "  PLAYER/SPR".
    _baseNameForInput(name) {
        if (!name) return '';
        const ext = this.popupOptions.fileType && this.popupOptions.fileType.extension;
        let s = String(name);
        if (ext && s.toUpperCase().endsWith(ext)) {
            s = s.substring(0, s.length - ext.length);
        }
        return s.toLowerCase().trim().substring(0, 6);
    }

    _triggerSave() {
        if (!this.hasDisk()) {
            this.showInfoMessage('Insert a disk first');
            return;
        }
        const input = this.popup.querySelector('.gm-disk-name-input');
        // Don't trim — internal whitespace can be significant in GM filenames.
        // We only need a non-empty (after trim) check to reject blank input.
        const name = input.value;
        if (!name.trim()) {
            input.focus();
            return;
        }
        const ext = (this.popupOptions.fileType && this.popupOptions.fileType.extension) || '';
        const extNoSlash = ext.replace(/^\//, '');
        const fileName = extNoSlash
            ? GMTools.formatFileName(name, extNoSlash)
            : name.toUpperCase();

        // Check for existing file on disk
        const exists = this.listFiles().some(
            e => e.fileName.trim().toUpperCase() === fileName.toUpperCase()
        );

        if (exists) {
            this._showOverwritePrompt(fileName);
        } else {
            this._doSave(fileName);
        }
    }

    _doSave(fileName) {
        // Save is a terminal action — close the popup on success so the user
        // gets back to whatever they were doing. On failure, leave the popup
        // open so the failure info-message (set by the callback) stays visible.
        // Callbacks should return true on success.
        const ok = this.popupOptions.onSave
            ? !!this.popupOptions.onSave(fileName)
            : true;
        this._updatePopupDirectory();
        if (ok) this.closePopup();
    }

    /**
     * Show a temporary informational message in the disk info-bar (replaces
     * the disk-name + free spans). Auto-clears after `duration` ms. For real
     * flashing-color alarms, see GMTools.flashingMessage.
     *
     * @param {string} text - Message text
     * @param {Object} options
     * @param {number} options.duration - ms before auto-clear (default 2500; 0 = sticky)
     * @param {string} options.color - CSS color (default var(--c64-red))
     */
    showInfoMessage(text, options = {}) {
        if (!this.popup) return;
        // Don't clobber an active prompt — the message bar is exclusive.
        if (this._activePrompt) return;
        const msg = this.popup.querySelector('.gm-disk-info-message');

        if (this._messageTimer) {
            clearTimeout(this._messageTimer);
            this._messageTimer = null;
        }

        msg.hidden = false;
        msg.textContent = text;
        msg.style.color = options.color || 'var(--c64-red)';

        const duration = options.duration !== undefined ? options.duration : 2500;
        if (duration > 0) {
            this._messageTimer = setTimeout(() => this.clearMessage(), duration);
        }
    }

    clearMessage() {
        if (!this.popup) return;
        const msg = this.popup.querySelector('.gm-disk-info-message');
        if (this._messageTimer) {
            clearTimeout(this._messageTimer);
            this._messageTimer = null;
        }
        msg.hidden = true;
        msg.textContent = '';
    }

    // === SHARED PROMPT INFRASTRUCTURE ===
    //
    // Every message-bar prompt (overwrite, replace, delete, eject, name)
    // goes through _openPrompt so they all behave identically:
    //   - Mutually exclusive — opening one closes any other.
    //   - Outside-mousedown cancels (clicks anywhere not inside the
    //     prompt itself; capture phase, so it fires before chip
    //     onclicks which means inside-prompt clicks reach their handlers
    //     unhindered).
    //   - Optional triggerBtn gets .active highlight while open.
    //   - Returns restore(); caller wires yes/no/ok onclicks to call it
    //     after running the confirm action.
    //
    // The single this._activePrompt field replaces what used to be four
    // separate per-prompt restore/listener fields. closePopup, the Escape
    // handler, and Insert Disk all just use this._activePrompt?.restore().
    _openPrompt({ promptEl, triggerBtn = null }) {
        if (this._activePrompt) this._activePrompt.restore();

        promptEl.hidden = false;
        if (triggerBtn) triggerBtn.classList.add('active');

        const onOutsideMouseDown = (e) => {
            // Clicks inside any prompt element (input, chips) don't
            // dismiss — they belong to the prompt's own handlers.
            if (e.target.closest('.gm-disk-prompt')) return;
            restore();
        };
        document.addEventListener('mousedown', onOutsideMouseDown, true);

        const restore = () => {
            promptEl.hidden = true;
            if (triggerBtn) triggerBtn.classList.remove('active');
            document.removeEventListener('mousedown', onOutsideMouseDown, true);
            this._activePrompt = null;
        };
        this._activePrompt = { restore };
        return restore;
    }

    _showOverwritePrompt(fileName) {
        const prompt = this.popup.querySelector('.gm-disk-overwrite-prompt');
        const yes = prompt.querySelector('.gm-disk-overwrite-yes');
        const no = prompt.querySelector('.gm-disk-overwrite-no');
        const restore = this._openPrompt({ promptEl: prompt });
        yes.onclick = () => { restore(); this._doSave(fileName); };
        no.onclick  = () => restore();
    }

    // Eject removes the disk from the pool — destructive if the user
    // hasn't downloaded it first. Button stays highlighted while the
    // prompt is open (matches the rename / new-disk mode-indicator
    // pattern).
    _showEjectPrompt() {
        if (!this.currentDiskId) return;
        const prompt = this.popup.querySelector('.gm-disk-eject-prompt');
        const yes = prompt.querySelector('.gm-disk-eject-yes');
        const no = prompt.querySelector('.gm-disk-eject-no');
        const restore = this._openPrompt({
            promptEl: prompt,
            triggerBtn: this.popup.querySelector('.gm-disk-eject')
        });
        yes.onclick = () => {
            restore();
            this.clear();
            this._updatePopupDirectory();
        };
        no.onclick = () => restore();
    }

    // Shared name-prompt: text input + ok/cancel in the message bar.
    // Used by Rename Disk and New Disk — same UX shape, different
    // onOk callback and triggering button. The triggering button gets
    // an `.active` highlight while the prompt is open, so it doubles
    // as the "you're in this mode" indicator (no separate label text
    // needed in the message bar). Pre-fills + selects the initialValue
    // so the user can confirm with Enter or replace by typing.
    _showNamePrompt({ initialValue, onOk, triggerBtn }) {
        const prompt = this.popup.querySelector('.gm-disk-name-prompt');
        const input  = prompt.querySelector('.gm-disk-name-prompt-input');
        const okBtn  = prompt.querySelector('.gm-disk-name-prompt-ok');
        const cancel = prompt.querySelector('.gm-disk-name-prompt-cancel');

        input.value = initialValue || '';
        const restore = this._openPrompt({ promptEl: prompt, triggerBtn });
        input.focus();
        input.select();

        const confirm = () => {
            const name = input.value.trim();
            restore();
            if (!name) return;
            onOk(name);
        };
        okBtn.onclick  = confirm;
        cancel.onclick = () => restore();
        input.onkeydown = (e) => {
            if (e.key === 'Enter')       { e.preventDefault(); confirm(); }
            else if (e.key === 'Escape') { e.preventDefault(); restore(); }
        };
    }

    _showRenamePrompt() {
        if (!this.disk || !this.currentDiskId) {
            this.showInfoMessage('No disk loaded');
            return;
        }
        // Pre-fill with the current filename (sans .d64 — we add it back
        // on confirm so the user doesn't have to type/keep the extension).
        const entry = GMDisk.getPool().find(e => e.id === this.currentDiskId);
        this._showNamePrompt({
            initialValue: entry ? entry.name.replace(/\.d64$/i, '') : '',
            onOk: (newName) => this._renameCurrentDisk(newName),
            triggerBtn: this.popup.querySelector('.gm-disk-rename')
        });
    }

    _showNewDiskPrompt() {
        // Suggest the next auto-numbered name — user can accept (Enter) for
        // the fast scratch-disk path or type a meaningful name instead.
        const suggested = `NEW DISK ${String(GMDisk._nextNewDiskNumber()).padStart(2, '0')}`;
        this._showNamePrompt({
            initialValue: suggested,
            onOk: async (name) => {
                await this.createBlank(name);
                this._updatePopupDirectory();
            },
            triggerBtn: this.popup.querySelector('.gm-disk-blank')
        });
    }

    // Apply a new filename to the current pool entry. Strips filesystem-
    // unsafe chars (slash, colon, etc.) and ensures the .d64 extension is
    // present exactly once. Disk bytes / BAM are untouched — this is a
    // pure metadata rename.
    _renameCurrentDisk(newName) {
        if (!this.currentDiskId) return;
        const safe = newName.replace(/[\/\\:*?"<>|]/g, '').trim() || 'NEW';
        const safeFile = /\.d64$/i.test(safe) ? safe : safe + '.d64';
        GMDisk.updatePoolEntry(this.currentDiskId, { name: safeFile });
        // Keep the in-memory cached filename in sync — download() and the
        // editor's "from disk: …" hint both read diskFileName, so without
        // this they'd keep showing the pre-rename name until reload.
        this.diskFileName = safeFile;
        this._updatePopupDirectory();
    }

    _askReplace(fileName) {
        return this.confirm(`Replace existing ${fileName}?`);
    }

    /**
     * Ask a yes/no question in the popup's message bar (the same chip prompt as "Replace
     * existing X?"). Resolves true on yes; false on no or any dismissal (outside click,
     * Escape, popup close). Requires the popup to be open.
     * @param {string} question
     * @returns {Promise<boolean>}
     */
    confirm(question) {
        if (!this.popup) return Promise.resolve(false);
        return new Promise((resolve) => {
            const prompt = this.popup.querySelector('.gm-disk-replace-prompt');
            const text = prompt.querySelector('.gm-disk-replace-text');
            const yes = prompt.querySelector('.gm-disk-replace-yes');
            const no = prompt.querySelector('.gm-disk-replace-no');

            text.textContent = question;
            const baseRestore = this._openPrompt({ promptEl: prompt });

            // Single resolution path. The promise MUST resolve exactly
            // once (addToPool awaits us). Any dismissal — yes/no chip,
            // outside-click, Escape, popup close — routes through here.
            let resolved = false;
            const finish = (answer) => {
                if (resolved) return;
                resolved = true;
                baseRestore();
                resolve(answer);
            };
            // Patch the active prompt's restore so external closers
            // (outside-click, Escape, popup-close) resolve as "no".
            this._activePrompt.restore = () => finish(false);
            yes.onclick = () => finish(true);
            no.onclick  = () => finish(false);
        });
    }


    /**
     * Refresh the popup directory listing (public wrapper)
     */
    refreshPopup() {
        this._updatePopupDirectory();
    }

    /**
     * Attach the shared-pool disk picker to the disk-name element. Idempotent —
     * safe to call on every refresh. Uses GMTools.draggableField so behaviour
     * matches every other dropdown in the suite.
     */
    _wireDiskPicker(nameEl) {
        if (typeof GMTools === 'undefined' || !GMTools.draggableField) return;

        const pool = GMDisk.getPool();
        const ids = pool.map(e => e.id);

        GMTools.draggableField.attach(nameEl, {
            type: 'enum',
            values: ids,
            getValue: () => this.currentDiskId,
            setValue: (id) => {
                this.selectDisk(id);
                this._updatePopupDirectory();
            },
            // Used for typed-search matching (e.g. user types "game" to filter)
            formatValue: (id) => {
                const entry = GMDisk.getPool().find(e => e.id === id);
                return entry ? entry.name : '';
            },
            // Dropdown entry mirrors the resting display: filename (left,
            // truncated if long) and "N free" (right).
            renderItem: (id) => {
                const entry = GMDisk.getPool().find(e => e.id === id);
                if (!entry) return '';

                const wrap = document.createElement('div');
                wrap.className = 'gm-disk-item';

                const filename = document.createElement('span');
                filename.className = 'gm-disk-filename';
                filename.textContent = GMDisk._truncateDiskName(entry.name);

                const free = document.createElement('span');
                free.className = 'gm-disk-free';
                const bytes = GMDisk._getDiskBytes(id);
                if (bytes) {
                    try {
                        free.textContent = `${new D64(bytes).getFreeBlocks()} free`;
                    } catch (e) { /* leave blank */ }
                }

                wrap.appendChild(filename);
                wrap.appendChild(free);
                return wrap;
            }
        });

        // Picker reads as a button — pointer cursor over the draggable default
        nameEl.style.cursor = 'pointer';
    }

    _updatePopupDirectory() {
        if (!this.popup) return;

        const nameEl = this.popup.querySelector('.gm-disk-name');
        const filenameEl = this.popup.querySelector('.gm-disk-filename');
        const freeEl = this.popup.querySelector('.gm-disk-free');
        const tbody = this.popup.querySelector('.gm-disk-files');

        this._wireDiskPicker(nameEl);

        if (!this.disk) {
            filenameEl.textContent = 'No disk loaded';
            freeEl.textContent = '';
            tbody.innerHTML = '<tr class="gm-disk-empty"><td colspan="3">Insert a disk to browse files</td></tr>';
            this.directoryEntries = [];
            return;
        }

        const entry = GMDisk.getPool().find(e => e.id === this.currentDiskId);
        filenameEl.textContent = GMDisk._truncateDiskName(entry ? entry.name : '');
        freeEl.textContent = `${this.getFreeBlocks()} free`;

        // Build the unified entry list. Every row is selectable (so Delete
        // can work on any type), but only the editor's primary type is
        // LOADable — non-primary entries render dimmed and the Load
        // button stays disabled when one is selected.
        // The popup always shows every file on the disk. Files matching
        // the editor's primary type are loadable and lead the list;
        // remaining GM types (sprites, scenes, etc.), then standalones,
        // then anything else all follow, greyed out. Rationale for
        // always-on: hiding non-primary types made disks look empty when
        // (e.g.) a compilation disk contained only standalones — the
        // user's mental model is "here's the disk; here's what's on
        // it" not "here's what my current editor cares about."
        const TYPE_ORDER = ['/SPR', '/PIC', '/SND', '/SNG', '/PRG'];
        const rawAll = this.listFiles();
        const all = rawAll.filter(e => GMDisk._isGmFile(e.fileName));
        const primaryExt = (this.popupOptions.fileType.extension || '').toUpperCase();
        const byExt = {};
        for (const entry of all) {
            const slash = entry.fileName.lastIndexOf('/');
            const ext = slash >= 0 ? entry.fileName.substring(slash).toUpperCase() : '';
            if (!byExt[ext]) byExt[ext] = [];
            byExt[ext].push(entry);
        }
        const otherExts = TYPE_ORDER.filter(ext => byExt[ext] && ext !== primaryExt);
        // Non-GM-named entries split into standalones (recognisable by
        // $0302 magic + 191-block size) and everything else.
        const standalones = [];
        const nonGm = [];
        for (const e of rawAll) {
            if (GMDisk._isGmFile(e.fileName)) continue;
            if (GMDisk._isStandaloneEntry(this.disk, e)) standalones.push(e);
            else nonGm.push(e);
        }
        const groups = [];
        if (byExt[primaryExt]) groups.push({ entries: byExt[primaryExt], loadable: true, ext: primaryExt });
        for (const ext of otherExts) groups.push({ entries: byExt[ext], loadable: false, ext });
        // Standalones only load in the program editor — it's the only
        // editor that detects the $0302 magic and routes the raw bytes
        // through standaloneToPRG; anywhere else a load would error. So
        // they're loadable here iff this IS the program editor (primary
        // type /PRG); in every other editor they render dimmed and Load
        // dispatches to the program editor (see dispatchTo below). Grouped
        // below regular GM files, above generic files — "these are
        // GameMaker exports, not native project files."
        const inProgramEditor = primaryExt === '/PRG';
        if (standalones.length) {
            groups.push({ entries: standalones, loadable: inProgramEditor, ext: 'STANDALONE' });
        }
        // Anything else on the disk gets a "non-GameMaker" bucket at the
        // bottom so the user can see the full disk contents rather than
        // wondering why block count doesn't match visible entries.
        if (nonGm.length) {
            groups.push({ entries: nonGm, loadable: false, ext: 'NON_GM' });
        }

        // Flatten groups into directoryEntries (single source of truth) and
        // render. Each entry carries its loadable flag so click/select logic
        // can decide which buttons to enable. For non-loadable rows that
        // ARE GM files (e.g. a /SPR selected while in scene-maker), attach
        // the dispatch target so the Load button + dblclick can navigate.
        // A dimmed standalone dispatches to the program editor; only
        // non-GM rows have no target. (In the program editor standalones
        // are loadable, so they skip this branch entirely.)
        this.directoryEntries = [];
        for (const g of groups) {
            for (const e of g.entries) {
                const entry = { ...e, loadable: g.loadable };
                if (!g.loadable && g.ext !== 'NON_GM') {
                    const targetEditor = GMDisk._editorForExt(g.ext);
                    if (targetEditor) entry.dispatchTo = targetEditor;
                }
                this.directoryEntries.push(entry);
            }
        }

        // Build table. Single click selects (highlight + prefill save name);
        // double click is the shortcut for load.
        tbody.innerHTML = '';
        let index = 0;
        groups.forEach((group, groupIdx) => {
            // Visual gap between groups — a thin spacer row so the type
            // buckets read as distinct sections.
            if (groupIdx > 0) {
                const spacer = document.createElement('tr');
                spacer.className = 'gm-disk-group-gap';
                spacer.innerHTML = '<td colspan="3">&nbsp;</td>';
                tbody.appendChild(spacer);
            }
            group.entries.forEach((entry) => {
                const row = document.createElement('tr');
                row.dataset.fileName = entry.fileName;
                const myIndex = index++;
                row.dataset.index = myIndex;
                row.onclick = () => this._highlightFile(myIndex);
                if (group.loadable) {
                    row.ondblclick = () => this._loadSelected();
                } else {
                    row.classList.add('gm-disk-row-dimmed');
                    // Dimmed rows that can be dispatched (a GM file the
                    // wrong editor is currently viewing) still respond to
                    // double-click — the gesture just navigates instead
                    // of loading. Non-dispatchable dimmed rows (non-GM,
                    // no target editor) stay inert.
                    if (this.directoryEntries[myIndex].dispatchTo) {
                        row.ondblclick = () => this._loadSelected();
                    }
                }

                // Split "PLAYER/SPR" → "PLAYER" + "sprite". The full filename
                // with extension is still the canonical identifier in code
                // (and on row.dataset.fileName); the split here is purely
                // presentational. Standalones have no extension; the group
                // carries a synthetic `ext: 'STANDALONE'` marker so the
                // type cell can still label them.
                const slash = entry.fileName.lastIndexOf('/');
                const baseName = slash >= 0 ? entry.fileName.substring(0, slash) : entry.fileName;
                const ext = group.ext || (slash >= 0 ? entry.fileName.substring(slash).toUpperCase() : '');

                const nameCell = document.createElement('td');
                nameCell.textContent = baseName;

                const typeCell = document.createElement('td');
                typeCell.textContent = GMDisk._typeLabel(ext);

                const sizeCell = document.createElement('td');
                sizeCell.textContent = entry.fileSize;

                row.appendChild(nameCell);
                row.appendChild(typeCell);
                row.appendChild(sizeCell);
                tbody.appendChild(row);
            });
        });

        if (groups.length === 0) {
            tbody.innerHTML = `<tr class="gm-disk-empty"><td colspan="3">Empty disk</td></tr>`;
        }

        this.selectedIndex = -1;
        this._updateFileActionButtons();
    }

    // Enable/disable the per-file action buttons based on the selection.
    // Delete works on any selection; Load handles two modes:
    //   - loadable rows: load into the current editor
    //   - dispatchTo rows: same "Load" label, but clicking navigates to
    //     the matching editor with the disk + file encoded in the URL.
    //     Non-loadable non-dispatchable rows (non-GM files) leave Load
    //     disabled. We deliberately don't relabel the button when the
    //     action changes — testing showed the "Open in sprite-maker"
    //     rewrite made the UI feel busy; the dispatch is discovered
    //     naturally when the user tries to load a dimmed file.
    _updateFileActionButtons() {
        if (!this.popup) return;
        const entry = this.directoryEntries[this.selectedIndex];
        const loadBtn = this.popup.querySelector('.gm-disk-load');
        const deleteBtn = this.popup.querySelector('.gm-disk-delete');
        if (loadBtn) {
            const canDispatch = !!(entry && !entry.loadable && entry.dispatchTo);
            loadBtn.disabled = !entry || (!entry.loadable && !canDispatch);
        }
        if (deleteBtn) deleteBtn.disabled = !entry;
    }

    // Load the currently selected file (called from double-click, Enter,
    // or the Load button). Loadable rows go through the host's onSelect
    // callback; dispatchable rows navigate to the correct editor.
    _loadSelected() {
        const entry = this.directoryEntries[this.selectedIndex];
        if (!entry) return;
        if (entry.loadable) {
            const data = this.loadFile(entry.fileName);
            if (this.popupOptions.onSelect) {
                this.popupOptions.onSelect(entry.fileName, data);
                this.closePopup();
            }
            return;
        }
        if (entry.dispatchTo) {
            this._dispatchToEditor(entry.dispatchTo, entry.fileName);
        }
    }

    // Cross-editor dispatch: navigate to the target editor page with
    // the current pool disk id + file name encoded in URL params. The
    // target's GMTools.initFromUrl picks up the params, calls
    // loadDiskFromUrl (which honors the `pool:` prefix by selecting the
    // pool entry directly — no fetch), and auto-loads the file.
    // Uses location.href for same-tab navigation so browser-back
    // returns the user to this editor with session-restored state.
    _dispatchToEditor(editorPage, fileName) {
        if (!this.currentDiskId) return;
        const params = new URLSearchParams();
        params.set('disk', `pool:${this.currentDiskId}`);
        params.set('file', fileName);
        location.href = `${editorPage}.html?${params.toString()}`;
    }

    // Delete prompt for the currently selected file. yes performs the
    // delete, no/outside-click cancels (the cancellation is handled by
    // _openPrompt's outside-mousedown dismissal).
    _promptDelete() {
        if (this.selectedIndex < 0 || this.selectedIndex >= this.directoryEntries.length) return;
        const prompt = this.popup.querySelector('.gm-disk-delete-prompt');
        const yes = prompt.querySelector('.gm-disk-delete-yes');
        const no = prompt.querySelector('.gm-disk-delete-no');
        const restore = this._openPrompt({ promptEl: prompt });
        yes.onclick = () => { restore(); this._performDelete(); };
        no.onclick  = () => restore();
    }

    _performDelete() {
        if (this.selectedIndex < 0 || this.selectedIndex >= this.directoryEntries.length) return;
        const entry = this.directoryEntries[this.selectedIndex];
        try {
            this.disk.deleteFile(entry.fileName);
            this.save();  // persist to localStorage
        } catch (e) {
            console.error('GMDisk: delete failed:', e.message);
            this.showInfoMessage('Delete failed');
            return;
        }
        this._updatePopupDirectory();
    }

    _onKeyDown(e) {
        if (!this.popup) return;

        // If a form field inside the popup is focused, let the event
        // flow naturally to the input — the field's own onkeydown
        // (Enter/Escape → confirm/cancel) and native browser handling
        // (arrow-key cursor movement) own the keys. We intentionally
        // do NOT stopPropagation in this branch: a capture-phase stop
        // at window would prevent the event from ever reaching the
        // input (capture descends from window → input). The editor's
        // own keydown handlers already skip when target is an input,
        // so there's no leak risk for this branch.
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;

        // Non-input target: block editor / page-level keydown handlers
        // from seeing keys while popup is open. Done before any other
        // logic so the early-returns below still block the leak.
        e.stopImmediatePropagation();

        // Don't handle if a program is running
        if (window.vm && window.vm.running) return;

        switch (e.key) {
            case 'ArrowUp':
            case 'ArrowLeft':
                e.preventDefault();
                if (this.selectedIndex > 0) {
                    this._highlightFile(this.selectedIndex - 1);
                } else if (this.selectedIndex === -1 && this.directoryEntries.length > 0) {
                    this._highlightFile(this.directoryEntries.length - 1);
                }
                break;

            case 'ArrowDown':
            case 'ArrowRight':
                e.preventDefault();
                if (this.selectedIndex < this.directoryEntries.length - 1) {
                    this._highlightFile(this.selectedIndex + 1);
                }
                break;

            case 'Enter':
                e.preventDefault();
                this._loadSelected();
                break;

            case 'Escape':
                e.preventDefault();
                // Escape dismisses the active prompt if there is one;
                // closing the whole popup takes another Escape.
                if (this._activePrompt) this._activePrompt.restore();
                else this.closePopup();
                break;
        }
    }

    _highlightFile(index) {
        if (index < 0 || index >= this.directoryEntries.length) return;

        const rows = this.popup.querySelectorAll('.gm-disk-files tr[data-index]');
        rows.forEach((row, i) => {
            row.classList.toggle('selected', i === index);
        });
        this.selectedIndex = index;

        if (rows[index]) {
            rows[index].scrollIntoView({ block: 'nearest' });
        }

        // Prefill the save filename input with the selected file's base name —
        // matches the common file-dialog convention (selecting a file makes it
        // the default save target). Only when the save row exists.
        const input = this.popup.querySelector('.gm-disk-name-input');
        if (input) {
            input.value = this._baseNameForInput(this.directoryEntries[index].fileName);
        }

        this._updateFileActionButtons();
    }
}

// =========================================================================
// HELPER: Display name conversion
// =========================================================================

/**
 * Convert disk filename to display name
 * "PLAYER/SPR" -> "player"
 */
GMDisk.toDisplayName = function(diskName) {
    const slashIndex = diskName.lastIndexOf('/');
    const baseName = slashIndex >= 0 ? diskName.substring(0, slashIndex) : diskName;
    return baseName.toLowerCase().trim();
};

/**
 * Convert display name to disk filename
 * "player" + SPRITE -> "PLAYER/SPR"
 */
GMDisk.toDiskName = function(displayName, fileType) {
    return displayName.toUpperCase().trim() + fileType.extension;
};
