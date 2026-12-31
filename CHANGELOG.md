# Changelog

## Unreleased

### Added
- The community page now shows **Brian Bagnall's GameMaker archive** alongside
  new submissions: 31 original disks by Brian Bagnall, Tom Gordon,
  Fabian Del Priore, Paul Feeley, Chris Federico and Activision, with
  Bagnall's permission.
  The archive is served from archive.gmc64.com, not this repository.
- Each disk has its own page: every program on it, playable, plus contact
  sheets of its scenes and sprites and its sounds and songs, each opening in its
  editor. The disk downloads as a `.d64`.
- Search and filters (author, category, genre) look at every program; a card
  leads with the program that matched. Cards flip through a disk's programs and
  sheets on hover, or with dots on touch screens.

### Fixed
- Clearing a sprite can now be undone and redone in one step, even with a custom palette.
  Undo also brings back its file name, and the right colour rows for a hi-res sprite.
- Each piece of a multi-part sprite now detects scene colours 2/3 on its own, as
  in GameMaker: "sprite 2 hit clr2/3" tests sprite 2's piece, and sprite 1 tests
  only its own. Sprite 1 used to report a hit when any piece touched, and the
  other pieces never did. A piece replaced with another sprite (e.g. blank) no
  longer collides as part of the whole.
- Multi-part sprites behave as in GameMaker when a program changes, clears or replaces their
  pieces one at a time. Checked against 110 recordings of the original. A piece now carries on by
  itself when its main sprite is replaced, for example, and showing a sprite that is already
  showing no longer restarts its animation or resets its color.
- Clearing a sprite keeps its speed, direction and animation speed, as in GameMaker, so a sprite
  put back afterwards carries on moving.
- Sprite colors 2 and 3 are shared by all sprites on screen, as on a real C64. Each sprite used to
  show its own, so some games had wrong colors: the aliens in ALIENS, for example.
- A program can use only some pieces of a multi-part sprite. Deleting a piece's line in the editor
  used to make a program that couldn't be opened again.
- Programs with missing or damaged sprite data open, with a message naming what is missing.
- Multi-part sprites load correctly from GameMaker programs that store print text
  between a sprite's pieces. The text used to be read as part of the sprite.
- Sprite maker names the pieces of a multi-part sprite as GameMaker does ("-SAUCE",
  not "--SAUC").
- Saving a program no longer cuts off a very long song (over about 5,000 bytes).
- Unsaved work always has room to be autosaved, in every editor. Saved disks could
  fill the browser's storage, and autosave then stopped without saying so. Space is
  now kept for it, and if it ever fails, a warning says so until it works again.
- The program editor's autosave takes a fraction of the browser storage it did.
- File names keep a leading space (" Y O U/PRG"). It used to be trimmed off,
  renaming the file on its next save.
- Disk images with a per-sector error block (175,531 or 197,376 bytes), common
  in old transfers, now load; the error block is dropped.
- When saved disks are full, a new disk still opens, with a message that it
  won't be kept. It used to fail silently, or show the previous disk's files.

### Changed
- Playing a game no longer saves its disk: play.html plays from memory, so
  browsing many games can't fill your saved disks.

## 1.1.0 — 2026-10-10

### Added
- **Export Game Assets to New Disk**: turns a program back into separate
  GameMaker files on a new disk. Brings standalone games found without their
  source disk back into every editor.
- Community disk archive page ([#4](https://github.com/needlestack/gmc64/issues/4)).
- Top navigation bar with an Editors menu on every page.
- Scene maker: a compact proportional font for the text tool, alongside
  GameMaker's 8×8 font.
- Sprite maker: undo/redo (Cmd/Ctrl+Z; Cmd/Ctrl+Shift+Z or Ctrl+Y to redo).
- Volume slider on the mute button (tap to open on touch screens).
- Loading a file meant for another editor opens it there, disk and file
  ready; browser Back returns to your work ([#3](https://github.com/needlestack/gmc64/issues/3)).

### Changed
- All editors share one working disk, like a single 1541 drive: insert a
  disk anywhere and every editor sees it.
- "Editor" is now the **program editor** (`program-editor.html`); old links
  redirect.
- The disk window lists every file: other GameMaker types dimmed, standalone
  games grouped, non-GameMaker files last. Dropping a `.d64` always opens it.
- "Export Game" is now **Export Game to HTML**.
- A halted program leaves sprites moving and animating, as on real hardware.
- Comment lines hang their "/" into the margin, as in GameMaker's listing.
- Edit-mode fullscreen button is phone-only.
- Sprite maker: arrow keys step through frames, plus many small usability
  improvements.

### Fixed
- Labels can be placed again
  ([#6](https://github.com/needlestack/gmc64/issues/6)).
- Saved files match GameMaker byte-for-byte: every sprite, scene, sound and
  song re-saves identically, and disks follow the real 1541 format (checked
  against VICE). Disks saved by older versions still load ([#7](https://github.com/needlestack/gmc64/issues/7)).
- Edited or newly inserted print statements now show their new text when run.
- `if score2 > …` compared score1 instead.
- A jump to its own label now stops in place, as in GameMaker.
- A sprite swapped in after an "animates once" run stays frozen, as in
  GameMaker.
- Arrow keys could stick on macOS while Cmd was held to fire.
- Quadropus demo: aliens flashed when respawning, laser hits at the top edge
  were missed, and stray sparks stayed after game over.

## 1.0.0 — 2026-07-11
Initial public release.
