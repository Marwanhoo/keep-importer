import { test } from 'node:test';
import assert from 'node:assert/strict';

import { collectNotes } from '../extension/core/collect.js';
import { expandArchives, extension, fromFiles, sourceFile, typeFromName } from '../extension/core/sources.js';
import { createZip } from '../scripts/lib/zip-writer.mjs';

/** An in-memory file, as the collector sees files from a folder or an archive. */
const file = (path, content = '', modified = null) => {
  const blob = new Blob([content]);
  return sourceFile(path, blob.size, async () => blob, modified);
};

const keepNote = (fields) =>
  JSON.stringify({ color: 'DEFAULT', isTrashed: false, isPinned: false, isArchived: false, title: '', textContent: '', userEditedTimestampUsec: 0, createdTimestampUsec: 0, ...fields });

test('sources: helpers', () => {
  assert.equal(extension('a/b/Photo.JPEG'), 'jpeg');
  assert.equal(extension('no-extension'), '');
  assert.equal(extension('.hidden'), 'hidden');
  assert.equal(typeFromName('x.PNG'), 'image/png');
  assert.equal(typeFromName('x.jpg'), 'image/jpeg');
  assert.equal(typeFromName('x.json'), '');
  const f = sourceFile('\\Takeout\\Keep\\n.json', 3, async () => new Blob());
  assert.deepEqual([f.path, f.dir, f.name], ['Takeout/Keep/n.json', 'Takeout/Keep', 'n.json']);
  assert.deepEqual([sourceFile('top.txt', 0, async () => new Blob()).dir], ['']);
});

test('sources: files from a folder picker keep their relative path', async () => {
  const picked = new File(['hello'], 'note.txt', { type: 'text/plain', lastModified: 1700000000000 });
  Object.defineProperty(picked, 'webkitRelativePath', { value: 'Keep/sub/note.txt' });
  const [f] = fromFiles([picked]);
  assert.deepEqual([f.path, f.dir, f.size, f.modified], ['Keep/sub/note.txt', 'Keep/sub', 5, 1700000000000]);
  assert.equal(await (await f.read()).text(), 'hello');
  assert.equal((await f.read('image/png')).type, 'image/png');
});

test('takeout folder: JSON notes are read, their twins and Labels.txt are not', async () => {
  const files = [
    file('Takeout/Keep/Second.json', keepNote({ title: 'Second', textContent: 'two', createdTimestampUsec: 2_000_000_000_000_000, labels: [{ name: 'B' }] })),
    file('Takeout/Keep/Second.html', '<html>twin</html>'),
    file('Takeout/Keep/First.json', keepNote({ title: 'First', textContent: 'one', createdTimestampUsec: 1_000_000_000_000_000, attachments: [{ filePath: 'pic.jpeg', mimetype: 'image/jpeg' }] })),
    file('Takeout/Keep/First.html', '<html>twin</html>'),
    file('Takeout/Keep/pic.jpg', 'JPEGDATA'),
    file('Takeout/Keep/Labels.txt', 'A\nB\n'),
    file('Takeout/archive_browser.html', '<html>index</html>'),
    file('Takeout/Keep/.DS_Store', 'junk'),
    file('__MACOSX/Takeout/Keep/._First.json', 'junk'),
  ];
  const result = await collectNotes(files);
  assert.deepEqual(result.notes.map((n) => n.title), ['First', 'Second'], 'oldest first');
  assert.deepEqual(result.formats, { takeout: 2 });
  assert.deepEqual(result.notes[0].attachments.map((a) => [a.name, a.type, a.size]), [['pic.jpg', 'image/jpeg', 8]]);
  assert.equal(await (await result.notes[0].attachments[0].read()).text(), 'JPEGDATA');
  assert.deepEqual(result.skipped, [], 'nothing to report for a clean Takeout export, including its index page');
});

test('reports progress for every note file', async () => {
  const files = Array.from({ length: 40 }, (_, i) => file(`Keep/n${i}.json`, keepNote({ title: `n${i}`, createdTimestampUsec: (i + 1) * 1e15 })));
  const seen = [];
  const result = await collectNotes(files, { onProgress: (done, total) => seen.push([done, total]) });
  assert.equal(result.notes.length, 40);
  assert.equal(seen.length, 40);
  assert.deepEqual(seen.at(-1), [40, 40]);
});

test('mixed formats in one selection', async () => {
  const files = [
    file('notes/idea.md', '# Idea\n\nSome **text** ![p](images/p.png)', 1_700_000_000_000),
    file('notes/images/p.png', 'PNG'),
    file('notes/plain.txt', 'just text', 1_600_000_000_000),
    file('notes/blank.txt', '   \n'),
    file('notes/table.csv', 'title,text\nRow one,alpha\nRow two,beta\n'),
    file('notes/list.json', JSON.stringify([{ title: 'From JSON', text: 'x' }])),
    file('notes/settings.json', JSON.stringify({ theme: 'dark' })),
    file('notes/broken.json', '{ not json'),
    file('notes/page.html', '<title>A page</title><p>hi <b>there</b></p><img src="shot.png">'),
    file('notes/shot.png', 'PNG'),
    file('notes/empty.html', '<html><body>  </body></html>'),
    file('notes/evernote.enex', '<en-export/>'),
    file('notes/data.bin', 'binary'),
    file('notes/loose-photo.jpg', 'JPG'),
    file('notes/scan.bmp', 'BMP'),
    file('notes/voice.mp3', 'MP3'),
  ];
  const result = await collectNotes(files);
  assert.deepEqual(result.formats, { markdown: 1, text: 1, csv: 2, json: 1, html: 1, image: 1 });
  const byTitle = Object.fromEntries(result.notes.map((n) => [n.title, n]));
  assert.deepEqual(byTitle.Idea.attachments.map((a) => a.name), ['p.png']);
  assert.equal(byTitle.plain.text, 'just text');
  assert.deepEqual([byTitle['A page'].text, byTitle['A page'].attachments.map((a) => a.name)], ['hi there', ['shot.png']]);
  assert.deepEqual([byTitle['loose-photo'].text, byTitle['loose-photo'].attachments.map((a) => [a.name, a.type])], ['', [['loose-photo.jpg', 'image/jpeg']]]);
  assert.deepEqual(
    result.skipped,
    [
      { path: 'notes/blank.txt', reason: 'empty' },
      { path: 'notes/broken.json', reason: 'invalid-json' },
      { path: 'notes/data.bin', reason: 'unsupported' },
      { path: 'notes/empty.html', reason: 'empty' },
      { path: 'notes/evernote.enex', reason: 'enex' },
      { path: 'notes/scan.bmp', reason: 'image-type' },
      { path: 'notes/settings.json', reason: 'no-notes' },
      { path: 'notes/voice.mp3', reason: 'unsupported' },
    ],
    'everything that was not imported is explained',
  );
  // dated notes first (oldest first), undated ones after, in the order given
  assert.deepEqual(result.notes.map((n) => n.title), ['plain', 'Idea', 'Row one', 'Row two', 'From JSON', 'A page', 'loose-photo']);
});

test('pictures: each one that no note uses becomes a note of its own', async () => {
  const result = await collectNotes([
    file('Holiday/IMG_0001.JPG', 'a', 3000),
    file('Holiday/beach day.png', 'b', 1000),
    file('Holiday/clip.gif', 'c', 2000),
    file('Holiday/anim.webp', 'd', 4000),
    file('Holiday/raw.heic', 'e'),
  ]);
  assert.deepEqual(result.notes.map((n) => [n.title, n.format, n.attachments[0].type]), [
    ['beach day', 'image', 'image/png'],
    ['clip', 'image', 'image/gif'],
    ['IMG_0001', 'image', 'image/jpeg'],
    ['anim', 'image', 'image/webp'],
  ]);
  assert.deepEqual(result.skipped, [{ path: 'Holiday/raw.heic', reason: 'image-type' }]);
  assert.equal(new Set(result.notes.map((n) => n.key)).size, 4);
});

test('files picked directly are imported when they turn out to be text', async () => {
  const result = await collectNotes([
    file('todo.log', 'first line\nsecond line'),
    file('config.yaml', 'name: demo\n'),
    file('data.json', JSON.stringify({ theme: 'dark', size: 3 })),
    file('photo.bin', new Uint8Array([0, 1, 2, 3, 0, 255])),
    file('latin1.dat', new Uint8Array([0xe9, 0xe8, 0xff, 0x41])),
    file('empty.xyz', ''),
    file('sub/notes.log', 'inside a folder: not guessed'),
  ]);
  assert.deepEqual(result.notes.map((n) => [n.title, n.text, n.format]).sort(), [
    ['config', 'name: demo', 'text'],
    ['data', '{"theme":"dark","size":3}', 'text'],
    ['todo', 'first line\nsecond line', 'text'],
  ]);
  assert.deepEqual(result.skipped, [
    { path: 'empty.xyz', reason: 'unsupported' },
    { path: 'latin1.dat', reason: 'unsupported' },
    { path: 'photo.bin', reason: 'unsupported' },
    { path: 'sub/notes.log', reason: 'unsupported' },
  ]);
});

test('Takeout pages are read when the JSON files are missing', async () => {
  const page = (title, body, extra = '') =>
    `<html><body><div class="note"><div class="heading"><div class="meta-icons">\n</div>Mar 3, 2025, 8:00:0${title.length % 10}&#8239;AM</div>\n<div class="title">${title}</div>\n<div class="content">${body}</div>\n${extra}</div></body></html>`;
  const result = await collectNotes([
    file('Takeout/Keep/One.html', page('One', '<p dir="ltr"><span>first</span></p>', '<div class="chips"><span class="chip label"><span class="label-name">Work</span></span></div><div class="attachments"><ul><li><img alt="" src="pic.png" /></li></ul></div>')),
    file('Takeout/Keep/Two.html', page('Two!', '<p dir="ltr"><span>second</span></p>')),
    file('Takeout/Keep/pic.png', 'PNG'),
    file('Takeout/Keep/1699378033776.5550123.png', 'PNG'),
    file('Takeout/Keep/1699378033999.777.3gp', 'AUDIO'),
    file('Takeout/Keep/Labels.txt', 'Work\n'),
    file('Takeout/archive_browser.html', '<html><body><h1>Archive</h1></body></html>'),
  ]);
  assert.deepEqual(result.notes.map((n) => [n.title, n.text, n.labels, n.attachments.map((a) => a.name), n.format]), [
    ['One', 'first', ['Work'], ['pic.png'], 'takeout'],
    ['Two!', 'second', [], [], 'takeout'],
  ]);
  assert.deepEqual(result.skipped, [], 'the label list, the index page and leftover attachments of an export are not notes');
});

test('your own files next to Takeout notes are still imported', async () => {
  // everything picked loose, in one go: export files and personal files side by side
  const result = await collectNotes([
    file('Note.json', keepNote({ title: 'From Keep', textContent: 'x', createdTimestampUsec: 5e15, attachments: [{ filePath: '1700000000000.111.png', mimetype: 'image/png' }] })),
    file('Note.html', '<html><body><div class="note"><div class="heading"><div class="meta-icons"></div>Jan 1, 2024, 1:00:00 PM</div><div class="content"></div></div></body></html>'),
    file('1700000000000.111.png', 'PNG'),
    file('1700000000000.222.png', 'PNG'),
    file('Labels.txt', 'Work'),
    file('holiday.jpg', 'JPG'),
    file('ideas.txt', 'my own text file'),
    file('page.html', '<p>my own page</p>'),
  ]);
  assert.deepEqual(result.notes.map((n) => [n.title, n.format]).sort(), [['From Keep', 'takeout'], ['holiday', 'image'], ['ideas', 'text'], ['page', 'html']]);
  assert.deepEqual(result.skipped, []);
});

test('text files inside a Takeout folder are not notes, elsewhere they are', async () => {
  const result = await collectNotes([
    file('Takeout/Keep/A.json', keepNote({ title: 'A' })),
    file('Takeout/Keep/Labels.txt', 'Work'),
    file('Other/readme.txt', 'hello'),
  ]);
  assert.deepEqual(result.notes.map((n) => n.title).sort(), ['A', 'readme']);
  assert.deepEqual(result.skipped, []);
});

test('archives: a Takeout zip gives the same notes as the folder', async () => {
  const entries = [
    { name: 'Takeout/Keep/One.json', data: keepNote({ title: 'One', textContent: 'نص عربي\nline 2', createdTimestampUsec: 1e15, attachments: [{ filePath: 'img.png', mimetype: 'image/png' }] }) },
    { name: 'Takeout/Keep/One.html', data: '<html></html>' },
    { name: 'Takeout/Keep/img.png', data: Uint8Array.from({ length: 5000 }, (_, i) => i & 0xff) },
    { name: 'Takeout/Keep/Labels.txt', data: 'x' },
  ];
  const zipBlob = new Blob([createZip(entries)]);
  const { files, problems } = await expandArchives([sourceFile('takeout-001.zip', zipBlob.size, async () => zipBlob)]);
  assert.deepEqual(problems, []);
  assert.deepEqual(files.map((f) => f.path), entries.map((e) => e.name));
  const fromZip = await collectNotes(files);
  const fromFolder = await collectNotes(entries.map((e) => file(e.name, e.data)));
  assert.deepEqual(
    fromZip.notes.map((n) => [n.key, n.title, n.text, n.attachments.map((a) => [a.name, a.size, a.type])]),
    fromFolder.notes.map((n) => [n.key, n.title, n.text, n.attachments.map((a) => [a.name, a.size, a.type])]),
  );
  const image = await fromZip.notes[0].attachments[0].read();
  assert.equal(image.type, 'image/png');
  assert.equal(image.size, 5000);
});

test('archives: split exports are merged, duplicates dropped, problems reported', async () => {
  const part1 = new Blob([createZip([{ name: 'Takeout/Keep/A.json', data: keepNote({ title: 'A' }) }])]);
  const part2 = new Blob([createZip([{ name: 'Takeout/Keep/A.json', data: keepNote({ title: 'A again' }) }, { name: 'Takeout/Keep/B.json', data: keepNote({ title: 'B' }) }])]);
  const notZip = new Blob(['this is not an archive at all, just text']);
  const { files, problems } = await expandArchives([
    sourceFile('takeout-001.zip', part1.size, async () => part1),
    sourceFile('takeout-002.zip', part2.size, async () => part2),
    sourceFile('fake.zip', notZip.size, async () => notZip),
    sourceFile('export.tgz', 10, async () => new Blob(['x'])),
    file('loose.txt', 'stays'),
  ]);
  assert.deepEqual(files.map((f) => f.path), ['Takeout/Keep/A.json', 'Takeout/Keep/B.json', 'loose.txt']);
  assert.deepEqual(problems, [
    { path: 'fake.zip', reason: 'not-zip' },
    { path: 'export.tgz', reason: 'tgz' },
  ]);
  const { notes } = await collectNotes(files);
  assert.deepEqual(notes.map((n) => n.title).sort(), ['A', 'B', 'loose']);
});
