// DTXMania (DTXManiaNX) skin support.
//
// An NX skin is a folder of images with hard-coded filenames under
// `<skin>/Graphics/`; there is no config file — every sprite coordinate lives
// in the DTXManiaNX C# source. The tables below are transcribed from
// CStagePerfDrumsScreen.cs, CActPerfDrumsLaneFlushD.cs and CActPerfDrumsPad.cs.
//
// Only the gameplay assets the player renders plus a few song-select images
// for the arcade menu are stored (whitelist below); full skins ship result
// art and videos we never use and can be tens of MB.
// Every accessor returns null when its image is missing, so partial skins
// degrade per-element to the procedural renderer (like CSkin.Path()'s
// fallback to the default skin).

import { getSkinFiles } from './db.js';

// 7_chips_drums.png note-chip columns, keyed by NOTE_TYPES key. Cells are
// 64px tall. NX draws every chip in two passes (CStagePerfDrumsScreen
// tUpdateAndDraw_Chip_PatternOnly_Drums, then tUpdateAndDraw_Chip_Drums):
// first the animated pattern row y=128+frame*64 (frames 0-7, 70ms, one global
// counter), then the static chip row y=0 on top. Row y=64 is the bonus-chip
// overlay, which DTX charts here never use. The NX default skin repeats the
// whole chip in its pattern rows, but most skins put only glints there.
export const CHIP_COLS = {
  BD:  { sx: 0,   sw: 70 },
  HH:  { sx: 70,  sw: 56 },
  SD:  { sx: 126, sw: 64 },
  HT:  { sx: 190, sw: 56 },
  LT:  { sx: 246, sw: 56 },
  FT:  { sx: 302, sw: 56 },
  CY:  { sx: 358, sw: 74 },
  RD:  { sx: 432, sw: 48 },
  LBD: { sx: 480, sw: 58 }, // NX "type B" LBD graphic (type A reuses LP)
  LC:  { sx: 538, sw: 74 },
  OH:  { sx: 612, sw: 48 },
  LP:  { sx: 660, sw: 58 },
};

// 7_Paret.png lane-panel columns (full-height 720px strips), keyed by lane id.
const PARET_COLS = {
  LC: { sx: 0,   sw: 72 },
  HH: { sx: 72,  sw: 49 },
  LP: { sx: 121, sw: 51 },
  SD: { sx: 172, sw: 57 },
  HT: { sx: 229, sw: 49 },
  BD: { sx: 278, sw: 69 },
  LT: { sx: 347, sw: 49 },
  FT: { sx: 396, sw: 54 },
  CY: { sx: 450, sw: 70 },
  RD: { sx: 520, sw: 38 },
};

// 7_pads.png / "ScreenPlayDrums pads flush.png" 96x96 cells, keyed by lane id.
const PAD_CELLS = {
  LC: [0, 0],    HH: [96, 0],   CY: [192, 0],  RD: [288, 0],
  SD: [0, 96],   HT: [96, 96],  LT: [192, 96], FT: [288, 96],
  BD: [0, 192],  LP: [96, 192],
};

// "ScreenPlayDrums lane flush <name>[ reverse].png", keyed by lane id.
const FLUSH_NAME = {
  LC: 'leftcymbal', HH: 'hihat', SD: 'snare', BD: 'bass', HT: 'hitom',
  LT: 'lowtom', FT: 'floortom', CY: 'cymbal', RD: 'ridecymbal', LP: 'leftpedal',
};

// "ScreenPlayDrums chip fire_<KEY>.png" lane keys; OH fires HH, LBD fires LP.
const FIRE_KEYS = ['LC', 'HH', 'SD', 'BD', 'HT', 'LT', 'FT', 'CY', 'LP', 'RD'];

const CHIP_SHEET = '7_chips_drums.png';
const SHUTTER_FILES = ['7_shutter.png', '7_shutter_top.png', 'screenplaydrums shutter.png'];

// Stage 5 (song select) / stage 2 menu art, kept as Blobs and only turned into
// object URLs for CSS when the menu skin is applied. Images only: skins also
// ship 5_background.mp4 etc., which are deliberately never stored.
export const MENU_SKIN_FILES = new Set([
  '5_background.jpg', '5_background.png', '2_background.jpg', '2_background.png',
  '5_header panel.png', '5_header_panel.png',
  '5_footer panel.png', '5_footer_panel.png',
  '5_status panel.png', '5_status panel_drums.png', '5_status_panel.png',
  '5_preimage default.png', '5_preimage default.jpg', '5_preimage_default.png',
  '5_bar score.png', '5_bar score selected.png', '5_bar box.png', '5_bar box selected.png',
  '5_difficulty panel.png', '5_play history panel.png', '5_bpm.png',
  '5_graph panel drums.png', '5_preimage panel.png',
]);

// getMenuUrls() slots -> candidate files, first present wins.
const MENU_SLOTS = {
  bg: ['5_background.jpg', '5_background.png', '2_background.jpg', '2_background.png'],
  header: ['5_header panel.png', '5_header_panel.png'],
  footer: ['5_footer panel.png', '5_footer_panel.png'],
  status: ['5_status panel_drums.png', '5_status panel.png', '5_status_panel.png'],
  preimage: ['5_preimage default.png', '5_preimage default.jpg', '5_preimage_default.png'],
  barScore: ['5_bar score.png'],
  barSelected: ['5_bar score selected.png'],
  barBox: ['5_bar box.png'],
  barBoxSelected: ['5_bar box selected.png'],
  diffPanel: ['5_difficulty panel.png'],
  historyPanel: ['5_play history panel.png'],
  bpmPanel: ['5_bpm.png'],
};

// Whitelist of skin files worth storing (lowercased basenames).
export const SKIN_FILES = new Set([
  ...MENU_SKIN_FILES,
  CHIP_SHEET,
  '7_paret.png',
  '7_paret_dark.png',
  '7_background.jpg',
  '7_background.png',
  '7_pads.png',
  'screenplaydrums hit-bar.png',
  'screenplaydrums pads flush.png',
  ...FIRE_KEYS.map((k) => `screenplaydrums chip fire_${k.toLowerCase()}.png`),
  // ApproveDTX-style hit effects: 64x64 wave ring, 32x32 star (+ per-lane).
  'screenplaydrums chip wave.png',
  'screenplaydrums chip star.png',
  ...FIRE_KEYS.map((k) => `screenplaydrums chip star_${k.toLowerCase()}.png`),
  // Stage HUD: BPM side rails (19x600), gauge/progress strips (32x720),
  // skill panel (257x439), jacket panel (349x347). Multi-MB fill-in /
  // stageeffect art and videos are deliberately not stored.
  '7_bpmbarl.png', '7_bpmbarr.png',
  '7_gauge.png', '7_gauge_bar.png', '7_gauge_mask.png', '7_drum_progress_bg.png',
  '7_skillpanel.png', '7_jacketpanel.png',
  ...Object.values(FLUSH_NAME).flatMap((n) => [
    `screenplaydrums lane flush ${n}.png`,
    `screenplaydrums lane flush ${n} reverse.png`,
  ]),
  // The default skin ships both spellings; some skins only have the spaced one.
  'screenplaydrums lane flush left pedal.png',
  'screenplaydrums lane flush left pedal reverse.png',
  // Optional Sudden/Hidden shutter art (GITADORA-style skins).
  ...SHUTTER_FILES,
]);

// Pick the gameplay files out of extracted archive entries
// ([{ name, data: Uint8Array }] from extractZip, or { name, blob }).
// The skin's Graphics dir may sit at any nesting depth; it's identified by
// containing 7_chips_drums.png. Returns [{ name, blob }] with lowercased
// basenames, ready for db.addSkin.
export function collectSkinFiles(entries) {
  const byDir = new Map(); // lowercased dir -> [{ base, entry }]
  for (const e of entries) {
    const path = e.name.replace(/\\/g, '/').toLowerCase();
    const cut = path.lastIndexOf('/');
    const dir = cut < 0 ? '' : path.slice(0, cut);
    const base = path.slice(cut + 1);
    if (!SKIN_FILES.has(base)) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push({ base, entry: e });
  }
  // Shallowest dir that has the chip sheet wins; a dir with any whitelisted
  // file is accepted as a fallback (chips-less partial skins still count).
  const dirs = [...byDir.keys()].sort((a, b) => a.length - b.length);
  const dir = dirs.find((d) => byDir.get(d).some((f) => f.base === CHIP_SHEET)) ?? dirs[0];
  if (dir === undefined) {
    throw new Error('No DTXMania skin graphics found in this archive (expected a Graphics folder with 7_chips_drums.png).');
  }
  const files = [];
  const seen = new Set();
  for (const { base, entry } of byDir.get(dir)) {
    if (seen.has(base)) continue; // zip could hold duplicates; first wins
    seen.add(base);
    files.push({ name: base, blob: entry.blob ?? new Blob([entry.data]) });
  }
  return files;
}

export class Skin {
  constructor(images, menuBlobs = new Map()) {
    this.img = images; // Map<lowercased basename, ImageBitmap>
    this._menuBlobs = menuBlobs; // Map<lowercased basename, Blob> (song-select art, undecoded)
    this._menuUrls = new Map(); // basename -> object URL, created lazily
    const chips = images.get(CHIP_SHEET);
    // Pattern rows live at y>=128; sheets without them draw the chip row only.
    this.chipFrames = chips && chips.height >= 192
      ? Math.max(1, Math.min(8, Math.floor((chips.height - 128) / 64)))
      : 0;
  }

  // Decode a stored skin into ImageBitmaps. Per-file decode failures just
  // drop that element (procedural fallback). Menu art is kept as raw Blobs
  // (no decode) for getMenuUrls().
  static async load(skinId) {
    const files = await getSkinFiles(skinId);
    const images = new Map();
    const menuBlobs = new Map();
    await Promise.all(files.map(async (f) => {
      if (MENU_SKIN_FILES.has(f.name)) {
        if (f.blob) menuBlobs.set(f.name, f.blob);
        return;
      }
      try {
        images.set(f.name, await createImageBitmap(f.blob));
      } catch (err) {
        console.warn(`skin: failed to decode ${f.name}`, err);
      }
    }));
    return new Skin(images, menuBlobs);
  }

  // True when the skin ships any song-select art worth applying.
  get hasMenu() { return this._menuBlobs.size > 0; }

  // Song-select art as object URLs for CSS custom properties. Each slot is a
  // blob: URL string or null. URLs are cached until dispose().
  getMenuUrls() {
    const urlOf = (...names) => {
      for (const n of names) {
        const cached = this._menuUrls.get(n);
        if (cached) return cached;
        const blob = this._menuBlobs.get(n);
        if (!blob) continue;
        const url = URL.createObjectURL(blob);
        this._menuUrls.set(n, url);
        return url;
      }
      return null;
    };
    const out = {};
    for (const [slot, names] of Object.entries(MENU_SLOTS)) out[slot] = urlOf(...names);
    return out;
  }

  _get(...names) {
    for (const n of names) {
      const bmp = this.img.get(n);
      if (bmp) return bmp;
    }
    return null;
  }

  get bg() { return this._get('7_background.jpg', '7_background.png'); }
  get hitBar() { return this._get('screenplaydrums hit-bar.png'); }

  // Global chip animation clock (NX: CCounter(0, 7, 70ms)).
  chipFrame(nowMs) { return this.chipFrames ? Math.floor(nowMs / 70) % this.chipFrames : 0; }

  // Source rects for a note chip, by NOTE_TYPES key: sy is the static chip
  // row, patternSy the animated row drawn underneath it (null if none).
  chipSprite(key, frame) {
    const bmp = this.img.get(CHIP_SHEET);
    const col = CHIP_COLS[key];
    if (!bmp || !col || col.sx + col.sw > bmp.width) return null;
    return {
      bmp, sx: col.sx, sw: col.sw, sh: 64, sy: 0,
      patternSy: this.chipFrames ? 128 + frame * 64 : null,
    };
  }

  // Lane background panel column, by lane id. preferDark picks the skin's
  // dark-lane variant first; either file falls back to the other.
  paret(laneId, preferDark = false) {
    const bmp = preferDark
      ? this._get('7_paret_dark.png', '7_paret.png')
      : this._get('7_paret.png', '7_paret_dark.png');
    const col = PARET_COLS[laneId];
    if (!bmp || !col || col.sx + col.sw > bmp.width) return null;
    return { bmp, sx: col.sx, sw: col.sw };
  }

  // Whole-image lane hit flash, by lane id.
  flush(laneId, reverse) {
    const n = FLUSH_NAME[laneId];
    if (!n) return null;
    const suffix = reverse ? ' reverse' : '';
    const names = [`screenplaydrums lane flush ${n}${suffix}.png`];
    if (n === 'leftpedal') names.push(`screenplaydrums lane flush left pedal${suffix}.png`);
    if (reverse) names.push(...names.map((x) => x.replace(' reverse', ''))); // fall back to non-reverse art
    return this._get(...names);
  }

  // Hit explosion image, by note type key (OH -> HH, LBD -> LP, like NX).
  fire(key) {
    const k = key === 'OH' ? 'HH' : key === 'LBD' ? 'LP' : key;
    if (!FIRE_KEYS.includes(k)) return null;
    return this._get(`screenplaydrums chip fire_${k.toLowerCase()}.png`);
  }

  // Hit wave ring (whole image), or null.
  wave() { return this._get('screenplaydrums chip wave.png'); }

  // Hit star sparkle by note type key (OH -> HH, LBD -> LP); per-lane art
  // falls back to the generic star.
  star(key) {
    const k = key === 'OH' ? 'HH' : key === 'LBD' ? 'LP' : key;
    const names = FIRE_KEYS.includes(k) ? [`screenplaydrums chip star_${k.toLowerCase()}.png`] : [];
    return this._get(...names, 'screenplaydrums chip star.png');
  }

  // BPM side rail, 'L' or 'R'.
  bpmRail(side) { return side === 'R' ? this._get('7_bpmbarr.png') : this._get('7_bpmbarl.png'); }

  get gaugeFrame() { return this._get('7_gauge.png'); }
  get gaugeBar() { return this._get('7_gauge_bar.png'); }
  get gaugeMask() { return this._get('7_gauge_mask.png'); }
  get progressBg() { return this._get('7_drum_progress_bg.png'); }
  get skillPanel() { return this._get('7_skillpanel.png'); }
  get jacketPanel() { return this._get('7_jacketpanel.png'); }

  // Sudden/Hidden shutter image (whole bitmap, stretched by the player), or null.
  shutter() { return this._get(...SHUTTER_FILES); }

  // Drum pad / lit pad 96x96 cell, by lane id.
  pad(laneId) { return this._padCell('7_pads.png', laneId); }
  padFlush(laneId) { return this._padCell('screenplaydrums pads flush.png', laneId); }

  _padCell(name, laneId) {
    const bmp = this._get(name);
    const cell = PAD_CELLS[laneId];
    if (!bmp || !cell || cell[0] + 96 > bmp.width || cell[1] + 96 > bmp.height) return null;
    return { bmp, sx: cell[0], sy: cell[1], s: 96 };
  }

  dispose() {
    for (const bmp of this.img.values()) bmp.close?.();
    this.img.clear();
    for (const url of this._menuUrls.values()) URL.revokeObjectURL(url);
    this._menuUrls.clear();
    this._menuBlobs.clear();
  }
}
