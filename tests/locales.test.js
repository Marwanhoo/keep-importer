import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../extension/', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const locales = readdirSync(new URL('_locales/', root)).filter((name) => !name.startsWith('.'));
const messages = Object.fromEntries(locales.map((locale) => [locale, JSON.parse(read(`_locales/${locale}/messages.json`))]));
const placeholders = (text) => [...new Set(text.match(/\$\d/g) || [])].sort().join(',');

test('every locale has the same messages as English', () => {
  const english = Object.keys(messages.en).sort();
  for (const locale of locales) assert.deepEqual(Object.keys(messages[locale]).sort(), english, `_locales/${locale}`);
});

test('translations keep the placeholders of the English text', () => {
  for (const locale of locales) {
    for (const [key, { message }] of Object.entries(messages[locale])) {
      assert.ok(typeof message === 'string' && message.trim() !== '', `${locale}:${key} is empty`);
      assert.equal(placeholders(message), placeholders(messages.en[key].message), `${locale}:${key}`);
    }
  }
});

test('the store description fits the Chrome Web Store limit', () => {
  for (const locale of locales) assert.ok([...messages[locale].extDescription.message].length <= 132, `${locale} description is too long`);
});

test('every message the panel asks for exists', () => {
  const sources = ['panel/panel.html', 'panel/app.js', 'panel/i18n.js'].map(read).join('\n');
  const used = new Set();
  for (const match of sources.matchAll(/data-i18n="([\w@]+)"/g)) used.add(match[1]);
  for (const match of sources.matchAll(/\bt\(\s*'([\w@]+)'/g)) used.add(match[1]);
  used.delete('@@bidi_dir');
  const missing = [...used].filter((key) => !(key in messages.en));
  assert.deepEqual(missing, []);
});

test('every speed has its explanation', () => {
  const app = read('panel/app.js');
  const speeds = /const SPEEDS = \{([^}]*)\}/.exec(app)[1].split(',').map((entry) => entry.split(':')[0].trim());
  const notes = Object.fromEntries(Array.from(/const SPEED_NOTES = \{([^}]*)\}/.exec(app)[1].matchAll(/(\w+):\s*'(\w+)'/g), (m) => [m[1], m[2]]));
  assert.deepEqual(Object.keys(notes).sort(), speeds.sort());
  for (const key of [...Object.values(notes), 'speedEstimate', 'speedHint']) {
    for (const locale of locales) assert.ok(messages[locale][key] && messages[locale][key].message, `${locale}:${key}`);
  }
});

test('the manifest refers to messages and files that exist', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  for (const value of [manifest.name, manifest.short_name, manifest.description, manifest.action.default_title]) {
    const key = /^__MSG_(\w+)__$/.exec(value);
    assert.ok(key && key[1] in messages.en, `${value} is not a known message`);
  }
  const files = [manifest.background.service_worker, manifest.side_panel.default_path, ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)];
  for (const file of files) assert.doesNotThrow(() => readFileSync(new URL(file, root)), `${file} is missing`);
  assert.deepEqual(manifest.permissions.sort(), ['scripting', 'sidePanel', 'storage']);
  assert.deepEqual(manifest.host_permissions, ['https://keep.google.com/*'], 'the extension may only touch Google Keep');
});
