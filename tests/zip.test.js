import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { crc32, looksLikeZip, readZip, ZipError } from '../extension/core/zip.js';
import { createZip } from '../scripts/lib/zip-writer.mjs';

const blobOf = (buffer) => new Blob([buffer]);
const big = 'The quick brown fox jumps over the lazy dog. '.repeat(2000);

test('reads stored and deflated entries', async () => {
  const zip = createZip([
    { name: 'Takeout/Keep/', data: '' },
    { name: 'Takeout/Keep/a.json', data: '{"title":"A"}', store: true },
    { name: 'Takeout/Keep/long.txt', data: big },
    { name: 'Takeout/Keep/empty.txt', data: '' },
  ]);
  const entries = await readZip(blobOf(zip));
  assert.deepEqual(
    entries.map((e) => [e.name, e.isDirectory, e.method, e.size]),
    [
      ['Takeout/Keep/', true, 0, 0],
      ['Takeout/Keep/a.json', false, 0, 13],
      ['Takeout/Keep/long.txt', false, 8, big.length],
      ['Takeout/Keep/empty.txt', false, 0, 0],
    ],
  );
  assert.equal(await entries[1].text(), '{"title":"A"}');
  assert.equal(await entries[2].text(), big);
  assert.equal(await entries[3].text(), '');
  assert.ok(entries[2].compressedSize < entries[2].size / 10, 'deflate actually compressed the entry');
});

test('keeps binary data intact and applies the requested MIME type', async () => {
  const bytes = Uint8Array.from({ length: 70000 }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
  const [entry] = await readZip(blobOf(createZip([{ name: 'image.png', data: bytes }])));
  const blob = await entry.blob({ type: 'image/png' });
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
});

test('decodes UTF-8 names, with and without the UTF-8 flag', async () => {
  const names = ['ملاحظة عربية.json', 'emoji 😀 note.json', 'Ünïcödé/naïve.txt'];
  const flagged = await readZip(blobOf(createZip(names.map((name) => ({ name, data: 'x' })))));
  assert.deepEqual(flagged.map((e) => e.name), names);
  const unflagged = await readZip(blobOf(createZip(names.map((name) => ({ name, data: 'x', utf8Flag: false })))));
  assert.deepEqual(unflagged.map((e) => e.name), names);
});

test('falls back to code page 437 for legacy names', async () => {
  // "Übung é.txt" in CP437: Ü=0x9A, é=0x82
  const nameBytes = Uint8Array.from([0x9a, 0x62, 0x75, 0x6e, 0x67, 0x20, 0x82, 0x2e, 0x74, 0x78, 0x74]);
  const [entry] = await readZip(blobOf(createZip([{ name: 'x', nameBytes, utf8Flag: false, data: 'legacy' }])));
  assert.equal(entry.name, 'Übung é.txt');
  assert.equal(await entry.text(), 'legacy');
});

test('normalises backslashes in entry names', async () => {
  const [entry] = await readZip(blobOf(createZip([{ name: 'Takeout\\Keep\\note.json', data: '{}' }])));
  assert.equal(entry.name, 'Takeout/Keep/note.json');
});

test('reads ZIP64 archives', async () => {
  const zip = createZip(
    [
      { name: 'Takeout/Keep/one.json', data: '{"n":1}' },
      { name: 'Takeout/Keep/two.txt', data: big },
    ],
    { zip64: true },
  );
  const entries = await readZip(blobOf(zip));
  assert.deepEqual(entries.map((e) => [e.name, e.size]), [
    ['Takeout/Keep/one.json', 7],
    ['Takeout/Keep/two.txt', big.length],
  ]);
  assert.equal(await entries[0].text(), '{"n":1}');
  assert.equal(await entries[1].text(), big);
});

test('tolerates an archive comment and data in front of the archive', async () => {
  const entriesIn = [{ name: 'a.txt', data: 'alpha' }, { name: 'b.txt', data: big }];
  const commented = await readZip(blobOf(createZip(entriesIn, { comment: 'exported by a tool — with a comment' })));
  assert.equal(await commented[1].text(), big);
  const prefixed = await readZip(blobOf(createZip(entriesIn, { prefix: new Uint8Array(777).fill(0x41) })));
  assert.equal(await prefixed[0].text(), 'alpha');
  assert.equal(await prefixed[1].text(), big);
});

test('reads many entries', async () => {
  const input = Array.from({ length: 3000 }, (_, i) => ({ name: `Keep/note-${i}.json`, data: `{"i":${i}}` }));
  const entries = await readZip(blobOf(createZip(input)));
  assert.equal(entries.length, 3000);
  assert.equal(await entries[2999].text(), '{"i":2999}');
  assert.equal(await entries[1234].text(), '{"i":1234}');
});

test('reads archives made by the system zip tool', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'note one.json'), '{"title":"one"}');
  writeFileSync(join(dir, 'ملاحظة.txt'), big);
  try {
    execFileSync('zip', ['-q', '-r', 'out.zip', 'note one.json', 'ملاحظة.txt'], { cwd: dir });
  } catch {
    t.skip('the zip command is not available');
    return;
  }
  const entries = await readZip(blobOf(readFileSync(join(dir, 'out.zip'))));
  const byName = Object.fromEntries(entries.map((e) => [e.name.normalize('NFC'), e]));
  assert.equal(await byName['note one.json'].text(), '{"title":"one"}');
  assert.equal(await byName['ملاحظة.txt'].text(), big);
});

test('reports files that are not ZIP archives', async () => {
  await assert.rejects(readZip(blobOf(Buffer.from('just some text, definitely not an archive'))), (e) => e instanceof ZipError && e.code === 'not-zip');
  await assert.rejects(readZip(blobOf(Buffer.alloc(5))), (e) => e instanceof ZipError && e.code === 'not-zip');
  assert.equal(await looksLikeZip(blobOf(Buffer.from('plain text file with enough bytes'))), false);
  assert.equal(await looksLikeZip(blobOf(createZip([{ name: 'a', data: 'a' }]))), true);
});

test('reports a truncated download', async () => {
  const zip = createZip([{ name: 'a.txt', data: big }, { name: 'b.txt', data: big }]);
  await assert.rejects(readZip(blobOf(zip.subarray(0, zip.length - 40))), (e) => e instanceof ZipError && e.code === 'truncated');
});

test('detects corrupted entry data', async () => {
  const zip = Buffer.from(createZip([{ name: 'a.txt', data: 'hello world, this is stored', store: true }]));
  zip[30 + 5 + 3] ^= 0xff; // flip a byte inside the stored data
  const [entry] = await readZip(blobOf(zip));
  await assert.rejects(entry.text(), (e) => e instanceof ZipError && e.code === 'corrupt');
  assert.equal((await entry.blob({ verify: false })).size, 27, 'verification can be turned off');
});

test('refuses encrypted entries with a clear error', async () => {
  const zip = Buffer.from(createZip([{ name: 'secret.txt', data: 'hidden', store: true }]));
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt16LE(zip.readUInt16LE(central + 8) | 1, central + 8);
  const [entry] = await readZip(blobOf(zip));
  assert.equal(entry.encrypted, true);
  await assert.rejects(entry.blob(), (e) => e instanceof ZipError && e.code === 'encrypted');
});

test('crc32 matches known values', () => {
  assert.equal(crc32(new TextEncoder().encode('')), 0);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});
