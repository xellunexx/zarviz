// Panel/window resizing and fluid review rows: the shell lets normal windows resize and remember their bounds,
// and the panel's rows/tabs reflow instead of overlapping or clipping. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const css = read('../../../panel/panel.css');
const main = read('../../src-tauri/src/main.rs');

const block = (src, start, end = '\n}') => {
  const i = src.indexOf(start);
  assert.notEqual(i, -1, `missing ${start}`);
  return src.slice(i, src.indexOf(end, i) + end.length);
};

// The tray panel is a real resizable window, with room for the sidebar plus usable content.
const panelBuild = main.slice(main.indexOf('WebviewWindowBuilder::new(app, PANEL_LABEL'), main.indexOf('match b.build()', main.indexOf('WebviewWindowBuilder::new(app, PANEL_LABEL')));
assert.match(panelBuild, /\.resizable\(true\)/, 'panel window is resizable');
assert.match(panelBuild, /\.maximizable\(true\)/, 'panel window can maximize');
assert.match(panelBuild, /\.min_inner_size\(PANEL_MIN_W, PANEL_MIN_H\)/, 'panel has a sensible minimum size');
assert.match(main, /const PANEL_MIN_W: f64 = 560\.0;/, 'minimum width keeps the header controls reachable');
assert.match(main, /const PANEL_MIN_H: f64 = 480\.0;/, 'minimum height keeps a wrapped review row visible');

// The setup guide is a normal resizable window too; the click-through overlay HUDs intentionally stay fixed.
const guideBuild = main.slice(main.indexOf('WebviewWindowBuilder::new(app, ONBOARDING_LABEL'), main.indexOf('match b.build()', main.indexOf('WebviewWindowBuilder::new(app, ONBOARDING_LABEL')));
assert.match(guideBuild, /\.resizable\(true\)/, 'setup guide is resizable');
assert.match(guideBuild, /\.maximizable\(true\)/, 'setup guide can maximize');
assert.match(guideBuild, /\.min_inner_size\(ONBOARDING_MIN_W, ONBOARDING_MIN_H\)/, 'setup guide has a sensible minimum size');

// Bounds persist per window, from both resize and move events, in Jarvis-owned data.
assert.match(main, /windows-state\.json/, 'window bounds are persisted');
assert.match(main, /WindowEvent::Resized/, 'resize events are captured');
assert.match(main, /WindowEvent::Moved/, 'move events are captured');
assert.match(main, /write_window_placement/, 'bounds are written');
assert.match(main, /read_window_placement/, 'bounds are read back');

// Tab rows wrap inside their header instead of drawing over one another at narrow widths.
const mhead = block(css, '.mhead {');
assert.match(mhead, /flex-wrap:\s*wrap/, 'memory/settings header wraps');
const tabs = block(css, '.tabs {');
assert.match(tabs, /flex-wrap:\s*wrap/, 'tabs wrap');
assert.match(tabs, /min-width:\s*0/, 'tab row can shrink before wrapping');
assert.match(tabs, /max-width:\s*100%/, 'tab row stays inside the page');

// Memory/review rows are a layout mechanism, not a one-off string fix: text wraps, buttons live in their own grid lane,
// and below the narrow breakpoint the buttons move under the text instead of covering it.
const mem = block(css, '.item.mem {');
assert.match(mem, /align-items:\s*start/, 'row buttons align to the top of wrapped text');
assert.match(css, /\.item\.mem \.text \{[^}]*white-space:\s*normal/s, 'memory/review text wraps instead of ellipsizing');
assert.match(css, /\.item\.mem \.text small[^}]*white-space:\s*normal/s, 'review detail lines wrap too');
assert.match(css, /@media \(max-width: 520px\)[^}]*\.item\.mem \{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s, 'narrow rows stack buttons under text');
assert.match(css, /\.item\.mem \.row-btns \{[^}]*flex-wrap:\s*wrap/s, 'row buttons wrap within their own lane');

// The browser preview can seed the proof case directly: eight long review rows, no live memory involved.
const panelJs = read('../../../panel/panel.js');
assert.match(panelJs, /review8/, 'preview has an eight-long-review-items proof fixture');
assert.match(panelJs, /Math\.max\(1, base/, 'a very small or very tall list can page down to one row');
assert.doesNotMatch(panelJs, /Math\.max\(3, base/, 'paging does not force three tall rows into a short box');
assert.match(css, /\.pagebox \{[^}]*overflow-y:\s*auto/s, 'a single row taller than its box remains reachable by scrolling');

console.log('panel layout tests: passed');
