// App-shell completeness: every asset the app loads up front must be in
// sw.js SHELL (so it works offline), every SHELL entry must exist, and the
// intentionally lazy assets must stay out of SHELL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, posix } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// Lazily cached by sw.js into their own caches; must never be precached.
const LAZY = [
  /^js\/vendor\/onnxruntime\/[^/]+\.wasm$/,
  /^js\/vendor\/libarchive\//,
  /^js\/data\/cjk-readings\.json$/,
];
const isLazy = (p) => LAZY.some((re) => re.test(p));

const SW = read('sw.js');
const SHELL = (() => {
  const m = SW.match(/const SHELL = \[([\s\S]*?)\];/);
  assert.ok(m, 'sw.js has a SHELL array');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
})();
const toRel = (p) => posix.normalize(p.replace(/^\.\//, ''));
const SHELL_SET = new Set(SHELL.map(toRel));

const isLocal = (u) => u && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|blob:)/i.test(u);

// Local assets referenced by index.html (stylesheets, scripts, icons,
// manifest, sprite <use> refs), as root-relative paths.
function htmlAssets() {
  const html = read('index.html');
  const out = new Set();
  for (const m of html.matchAll(/<(?:link|script|img|use|source)\b[^>]*?\s(?:href|src)="([^"]+)"/gi)) {
    const url = m[1].split('#')[0].split('?')[0];
    if (isLocal(url) && url) out.add(toRel(url));
  }
  return out;
}

function moduleEntries() {
  const html = read('index.html');
  return [...html.matchAll(/<script\b[^>]*type="module"[^>]*src="([^"]+)"/gi)].map((m) => toRel(m[1]));
}

// Static + literal dynamic imports and new URL(..., import.meta.url) refs,
// followed recursively through first-party modules (vendor files are
// required to be in SHELL but not parsed).
function moduleGraph(entries) {
  const seen = new Set();
  const stack = [...entries];
  const specRe = [
    /\bimport\s+(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
  ];
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (rel.startsWith('js/vendor/') || !/\.m?js$/.test(rel)) continue;
    const src = read(rel).replace(/^\s*\/\/.*$/gm, '');
    for (const re of specRe) {
      for (const m of src.matchAll(re)) {
        const spec = m[1];
        if (!spec.startsWith('.') || spec.endsWith('/')) continue;
        const dep = toRel(posix.join(posix.dirname(rel), spec));
        if (!seen.has(dep)) stack.push(dep);
      }
    }
  }
  return seen;
}

test('every SHELL entry exists on disk', () => {
  for (const p of SHELL) {
    const rel = toRel(p);
    if (rel === '.' || rel === '') continue; // './' (navigation root)
    const abs = normalize(join(ROOT, rel));
    assert.ok(existsSync(abs) && statSync(abs).isFile(), `SHELL entry missing: ${p}`);
  }
});

test('SHELL has no duplicates and includes the root + index.html', () => {
  assert.equal(new Set(SHELL).size, SHELL.length, 'duplicate SHELL entries');
  assert.ok(SHELL.includes('./'));
  assert.ok(SHELL_SET.has('index.html'));
});

test('index.html assets are all precached', () => {
  const assets = htmlAssets();
  assert.ok(assets.size > 0);
  for (const a of assets) {
    if (isLazy(a)) continue;
    assert.ok(existsSync(join(ROOT, a)), `index.html references missing file ${a}`);
    assert.ok(SHELL_SET.has(a), `index.html asset not in sw.js SHELL: ${a}`);
  }
});

test('the static module graph from index.html is fully precached', () => {
  const entries = moduleEntries();
  assert.ok(entries.length >= 1, 'index.html has a module entry');
  const graph = moduleGraph(entries);
  assert.ok(graph.size > 5);
  for (const dep of graph) {
    if (isLazy(dep)) continue;
    assert.ok(existsSync(join(ROOT, dep)), `imported file missing: ${dep}`);
    assert.ok(SHELL_SET.has(dep), `module not in sw.js SHELL: ${dep}`);
  }
});

test('lazy assets are not precached', () => {
  for (const p of SHELL_SET) assert.ok(!isLazy(p), `lazy asset precached in SHELL: ${p}`);
  assert.ok(!SHELL.some((p) => p.endsWith('.wasm')), 'no .wasm in SHELL');
});

test('design-system files are precached and VERSION bumped', () => {
  for (const f of [
    'icons/sprite.svg', 'js/ui/theme.js', 'js/ui/icons.js', 'js/ui/dialogs.js', 'js/ui/shell.js',
    'js/ui/library-views.js', 'css/tokens.css', 'css/themes/aesthetics.css', 'css/themes/modes.css',
    'css/base.css', 'css/components.css',
    'css/screens/library.css', 'css/screens/catalog.css',
    'css/screens/player.css', 'css/screens/settings.css',
  ]) {
    assert.ok(existsSync(join(ROOT, f)), `${f} exists`);
    assert.ok(SHELL_SET.has(f), `${f} in SHELL`);
  }
  assert.match(SW, /const VERSION = 'dtx-shell-v72';/);
  for (const f of [
    'assets/arcade-dark-bg.webp', 'assets/arcade-light-bg.webp', 'assets/default-jacket.webp',
    'fonts/barlow-condensed-600.woff2', 'fonts/barlow-condensed-700.woff2',
  ]) {
    assert.ok(SHELL_SET.has(f), `${f} in SHELL`);
  }
  assert.ok(SHELL.includes('./js/ui/library-views.js'), 'library views are precached');
  assert.ok(!SHELL_SET.has('css/style.css'), 'legacy css/style.css is no longer precached');
});

test('CSS files use cascade layers and tokens.css declares the order first', () => {
  const tokens = read('css/tokens.css');
  const order = tokens.match(/^@layer ([\w\s,-]+);/m);
  assert.ok(order, 'tokens.css declares @layer order');
  const layers = order[1].split(',').map((s) => s.trim());
  for (const l of ['reset', 'tokens', 'themes', 'base', 'components', 'screens', 'personality', 'utilities']) {
    assert.ok(layers.includes(l), `layer ${l} declared`);
  }
  for (const f of SHELL_SET) {
    if (!f.endsWith('.css') || f === 'css/style.css') continue;
    const css = read(f);
    assert.match(css, /@layer\s+[\w-]+\s*\{/, `${f} wraps rules in @layer`);
    for (const m of css.matchAll(/@layer\s+([\w-]+)\s*\{/g)) {
      assert.ok(layers.includes(m[1]), `${f} uses undeclared layer ${m[1]}`);
    }
    // Balanced braces (cheap syntax sanity check, comments stripped).
    const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const open = (body.match(/\{/g) || []).length;
    const close = (body.match(/\}/g) || []).length;
    assert.equal(open, close, `${f} has unbalanced braces`);
  }
});

test('modes.css defines all 6 aesthetic × mode matrices with color-scheme', () => {
  const css = read('css/themes/modes.css');
  for (const a of ['modern', 'studio', 'arcade']) {
    for (const m of ['dark', 'light']) {
      const re = new RegExp(`\\[data-style="${a}"\\]\\[data-mode="${m}"\\][^{]*\\{([^}]*)\\}`);
      const block = css.match(re);
      assert.ok(block, `${a}/${m} block`);
      assert.match(block[1], new RegExp(`color-scheme:\\s*${m}`), `${a}/${m} color-scheme`);
      assert.match(block[1], /--bg:/, `${a}/${m} --bg`);
    }
  }
});

test('icon sprite has every required symbol with Lucide stroke attributes', () => {
  const svg = read('icons/sprite.svg');
  const ids = [
    'library', 'catalog', 'stage', 'settings', 'import', 'folder', 'folder-plus', 'link', 'search',
    'filter', 'grid', 'list', 'play', 'pause', 'restart', 'loop', 'music', 'sliders', 'maximize',
    'minimize', 'sun', 'moon', 'download', 'check', 'x', 'chevron-down', 'chevron-right',
    'arrow-left', 'more', 'trash', 'export', 'database', 'refresh', 'image', 'file-text', 'youtube',
    'volume', 'sparkles', 'dock',
  ];
  const symbols = [...svg.matchAll(/<symbol\b([^>]*)>/g)].map((m) => m[1]);
  const found = new Set(symbols.map((a) => a.match(/\bid="([^"]+)"/)?.[1]));
  for (const id of ids) assert.ok(found.has(`i-${id}`), `missing #i-${id}`);
  for (const attrs of symbols) {
    assert.match(attrs, /viewBox="0 0 24 24"/);
    assert.match(attrs, /fill="none"/);
    assert.match(attrs, /stroke="currentColor"/);
    assert.match(attrs, /stroke-width="1.85"/);
    assert.match(attrs, /stroke-linecap="round"/);
    assert.match(attrs, /stroke-linejoin="round"/);
  }
  assert.equal(found.size, symbols.length, 'duplicate symbol ids');
  assert.equal((svg.match(/<symbol\b/g) || []).length, (svg.match(/<\/symbol>/g) || []).length);
});

test('dialogs size to their content in Safari (no 0% flex basis)', () => {
  const css = read('css/components.css');
  for (const sel of ['.modal-body', '.modal-form']) {
    const rule = css.match(new RegExp(`^  \\${sel} \\{([^}]*)\\}`, 'm'));
    assert.ok(rule, `${sel} rule exists`);
    assert.match(rule[1], /flex: 1 1 auto;/, sel);
    assert.match(rule[1], /min-height: 0;/, `${sel} can still shrink, so long lists scroll`);
  }
});
