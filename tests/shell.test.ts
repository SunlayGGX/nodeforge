import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App, incrementName, mergePrefs, PREF_DEFAULTS, prefs } from '../src/app.ts';
import { Scene } from '../src/core/scene.ts';
import { eventKey, keyConflicts, normKey } from '../src/ui/dom.ts';
import { isNewer } from '../src/ui/update.ts';

const ev = (key: string, code: string, mods: { ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {}) =>
  ({ key, code, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta, altKey: !!mods.alt, shiftKey: !!mods.shift });

test('normKey orders modifiers, names keys and is idempotent', () => {
  assert.equal(normKey('shift+ctrl+s'), 'Ctrl+Shift+S');
  assert.equal(normKey('Alt+Shift+s'), 'Alt+Shift+S');
  assert.equal(normKey('cmd+o'), 'Ctrl+O');
  assert.equal(normKey('esc'), 'Escape');
  assert.equal(normKey('arrowright'), 'ArrowRight');
  assert.equal(normKey('f5'), 'F5');
  assert.equal(normKey('Ctrl++'), 'Ctrl++');
  assert.equal(normKey(' '), 'Space');
  assert.equal(normKey('Ctrl'), '', 'a bare modifier is not a key');
  assert.equal(normKey(''), '');
  for (const k of ['Ctrl+Shift+S', 'Alt+Shift+S', 'Shift+C', 'ArrowUp', 'Ctrl++', 'Space', 'F12']) assert.equal(normKey(normKey(k)), k);
});

test('eventKey serializes key events like normKey', () => {
  assert.equal(eventKey(ev('s', 'KeyS', { ctrl: true, shift: true })), 'Ctrl+Shift+S');
  assert.equal(eventKey(ev('S', 'KeyS', { alt: true, shift: true })), 'Alt+Shift+S');
  assert.equal(eventKey(ev('Í', 'KeyS', { alt: true, shift: true })), 'Alt+Shift+S', 'Option-modified letters fall back to the physical key');
  assert.equal(eventKey(ev('!', 'Digit1', { shift: true })), 'Shift+1');
  assert.equal(eventKey(ev('o', 'KeyO', { meta: true })), 'Ctrl+O', 'Cmd counts as Ctrl');
  assert.equal(eventKey(ev(' ', 'Space')), 'Space');
  assert.equal(eventKey(ev('ArrowRight', 'ArrowRight')), 'ArrowRight');
  assert.equal(eventKey(ev('Control', 'ControlLeft', { ctrl: true })), '');
  assert.equal(eventKey(ev('Shift', 'ShiftLeft', { shift: true })), '');
  for (const e of [ev('z', 'KeyZ', { ctrl: true }), ev('+', 'Equal', { ctrl: true, shift: true }), ev('F5', 'F5', { alt: true })]) assert.equal(normKey(eventKey(e)), eventKey(e));
});

test('keyConflicts lists keys bound to several commands', () => {
  const c = keyConflicts({ 'file.save': 'Ctrl+S', 'my.save': 'Ctrl+S', 'file.open': 'Ctrl+O', a: '', b: '' });
  assert.deepEqual([...c], [['Ctrl+S', ['file.save', 'my.save']]]);
  assert.equal(keyConflicts({ a: 'X', b: 'Y' }).size, 0);
});

test('incrementName bumps the version or adds _v002', () => {
  assert.equal(incrementName('shot_v001.nfscene'), 'shot_v002.nfscene');
  assert.equal(incrementName('shot.nfscene'), 'shot_v002.nfscene');
  assert.equal(incrementName('untitled.nfscene'), 'untitled_v002.nfscene');
  assert.equal(incrementName('shot_v009.nfscene'), 'shot_v010.nfscene');
  assert.equal(incrementName('shot_v999.nfscene'), 'shot_v1000.nfscene');
  assert.equal(incrementName('take3.json'), 'take4.json');
  assert.equal(incrementName('noext'), 'noext_v002');
  assert.equal(incrementName(incrementName('a.nfscene')), 'a_v003.nfscene');
});

test('mergePrefs keeps well-typed saved values and drops the rest', () => {
  assert.deepEqual(mergePrefs(undefined), PREF_DEFAULTS);
  assert.deepEqual(mergePrefs('garbage'), PREF_DEFAULTS);
  const m = mergePrefs({ 'general.fontSize': 14, 'general.scheme': 5, 'network.grid': 'Dots', bogus: 1 });
  assert.equal(m['general.fontSize'], 14);
  assert.equal(m['general.scheme'], PREF_DEFAULTS['general.scheme'], 'wrong type falls back to the default');
  assert.equal(m['network.grid'], 'Dots');
  assert.ok(!('bogus' in m));
  m['general.fontSize'] = 99;
  assert.equal(PREF_DEFAULTS['general.fontSize'], 12, 'merge returns a copy');
});

test('prefs get/set/onChange/reset', () => {
  const seen: [string, unknown][] = [];
  const off = prefs.onChange((k, v) => seen.push([k, v]));
  prefs.set('general.fontSize', 15);
  prefs.set('general.fontSize', 15); // unchanged: no event
  assert.equal(prefs.get('general.fontSize'), 15);
  off();
  prefs.set('general.fontSize', 13);
  assert.deepEqual(seen, [['general.fontSize', 15]]);
  prefs.reset();
  assert.equal(prefs.get('general.fontSize'), PREF_DEFAULTS['general.fontSize']);
});

test('dirty flag follows edits, undo back to the saved state, and saves', () => {
  const app = new App();
  let events = 0;
  app.on('dirty', () => events++);
  assert.equal(app.dirty, false, 'a fresh app has nothing to save');
  app.load(new Scene().toJSON(), '', 'shot_v001.nfscene');
  assert.equal(app.dirty, false, 'a loaded scene counts as saved');
  assert.equal(app.fileName, 'shot_v001.nfscene');
  app.scene.range = [1, 100];
  app.changed();
  assert.equal(app.dirty, true);
  assert.ok(events > 0);
  app.undo();
  assert.equal(app.dirty, false, 'undo back to the saved state is clean');
  app.redo();
  assert.equal(app.dirty, true);
  app.markClean();
  assert.equal(app.dirty, false);
  app.load(new Scene().toJSON());
  assert.equal(app.fileName, 'untitled.nfscene', 'load without a name is untitled');
});

test('undo levels come from the preferences', () => {
  prefs.set('general.undoLevels', 10);
  const app = new App();
  app.load(new Scene().toJSON());
  for (let i = 0; i < 25; i++) {
    app.scene.range = [1, 100 + i];
    app.changed();
  }
  let undos = 0;
  while (app.canUndo()) app.undo(), undos++;
  assert.equal(undos, 10);
  prefs.reset();
});

test('status history and progress events', () => {
  const app = new App();
  app.status('first');
  app.status('');
  app.status('careful', 'warn');
  assert.deepEqual(app.statusLog.map((m) => [m.msg, m.level]), [['first', 'info'], ['careful', 'warn']]);
  const got: unknown[] = [];
  app.on('progress', (p) => got.push(p));
  app.progress('Render', 0.5);
  app.progress('Cook');
  app.progress(null);
  assert.deepEqual(got, [{ label: 'Render', fraction: 0.5 }, { label: 'Cook', fraction: undefined }, null]);
});

test('update check compares release tags with the app version', () => {
  assert.ok(isNewer('v0.0.3', '0.0.2'));
  assert.ok(isNewer('v0.1.0', '0.0.9'));
  assert.ok(isNewer('1.0', '0.9.9'));
  assert.ok(!isNewer('v0.0.2', '0.0.2'));
  assert.ok(!isNewer('v0.0.10-beta', '0.0.10'));
  assert.ok(!isNewer('v0.0.1', '0.0.2'));
});
