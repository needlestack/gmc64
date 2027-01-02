# Changelog

## 1.2.1 — 2027-01-01

### Fixed
Checked against the original GameMaker:
- "clear score2" and "add [a] to score2" changed score 1. Now they change score 2.
- "clear score[a]" and "clear score2" lines from original GameMaker programs are
  read correctly, and ones written here work in GameMaker. Programs saved
  by earlier versions are corrected when opened.
- "add 0000 to score[a]" mixed up the amount and the variable.
- "print value of [a]" moves the print position past the number, so whatever is
  printed next follows it instead of covering it.
- Dividing by zero gives 0, instead of leaving the variable as it was.
- Text and scores that reach the right edge go on in the next row instead of
  being cut off, and from the bottom row they go on at the top.
- Scores copy a bug in GameMaker, so that its games score the same: "add [a] to
  score1" adds 100 too little if [a] is 128 or more, and "add 1280 to score1" or
  more adds 1000 too little.

## 1.2.0 — 2026-12-31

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

### Changed
- **Multi-part sprites work as they do in GameMaker**, checked against 110
  recordings of the original. Their pieces are separate sprites that follow the
  main one, so some games will look or play differently:
  - "sprite 1 hit clr2/3" tests only sprite 1's own piece. To know whether any
    piece is touching, test each one.
  - When the main sprite is replaced, its other pieces carry on by themselves.
  - Showing a sprite that is already showing no longer restarts its animation or
    resets its color.
  - A cleared sprite keeps its speed, direction and animation speed.
- **Sprite colors 2 and 3 are shared by all sprites on screen**, as on a real
  C64. Each sprite used to show its own, so some games had wrong colors: the
  aliens in ALIENS, for example.
- Playing a game no longer saves its disk, so browsing many games can't fill
  your saved disks.

### Fixed
- Deleting one piece of a multi-part sprite in the editor no longer makes a
  program that can't be opened again. A program can use any of a sprite's pieces.
- Programs with missing or damaged sprite data open, with a message naming what
  is missing.
- Multi-part sprites load correctly from programs that store print text between a
  sprite's pieces.
- Sprite maker names the pieces of a multi-part sprite as GameMaker does
  ("-SAUCE", not "--SAUC").
- Clearing a sprite in the sprite maker can be undone and redone in one step,
  file name and colors included.
- Saving a program no longer cuts off a very long song (over about 5,000 bytes).
- Unsaved work always has room to be autosaved, in every editor. Saved disks
  could fill the browser's storage, and autosave then stopped without saying so.
- When saved disks are full, a new disk still opens, with a message that it won't
  be kept. It used to fail silently, or show the previous disk's files.
- File names keep a leading space (" Y O U/PRG"). It used to be trimmed off,
  renaming the file on its next save.
- Disk images with a per-sector error block (175,531 or 197,376 bytes), common in
  old transfers, now load.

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
