import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cleanLabels, cleanText, hash, makeNote, normalizeColor, toTimestamp } from '../extension/core/model.js';
import { attachmentNameCandidates, isTakeoutNote, parseTakeoutNote } from '../extension/core/parsers/takeout.js';
import { parsePlainText } from '../extension/core/parsers/plaintext.js';
import { parseMarkdown, parseMarkdownBody, splitFrontMatter } from '../extension/core/parsers/markdown.js';
import { detectDelimiter, parseCsv, parseDelimited, parseJsonNotes } from '../extension/core/parsers/table.js';

/* ------------------------------ model ------------------------------ */

test('model: colours, labels, text and dates are normalised', () => {
  assert.equal(normalizeColor('red'), 'RED');
  assert.equal(normalizeColor('Dark Blue'), 'CERULEAN');
  assert.equal(normalizeColor('chalk'), 'GRAY');
  assert.equal(normalizeColor('magenta'), 'DEFAULT');
  assert.equal(normalizeColor(undefined), 'DEFAULT');

  assert.deepEqual(cleanLabels(['  Work ', 'work', '#Ideas', '', null, 'a  b']), ['Work', 'Ideas', 'a b']);
  assert.deepEqual(cleanLabels('home; travel, home'), ['home', 'travel']);
  assert.equal(cleanLabels(['x'.repeat(80)])[0].length, 50);

  assert.equal(cleanText('a\r\nb\rc\u000bd\u0000e'), 'a\nb\nc\nde');
  assert.equal(cleanText(null), '');

  assert.equal(toTimestamp('2024-03-05T10:00:00Z'), Date.UTC(2024, 2, 5, 10));
  assert.equal(toTimestamp(1700000000000), 1700000000000);
  assert.equal(toTimestamp('1700000000'), 1700000000000);
  assert.equal(toTimestamp('not a date'), null);
  assert.equal(toTimestamp(''), null);
});

test('model: keys are stable and distinguish notes', () => {
  const a = makeNote({ title: 'T', text: 'body', created: 1, source: 'a.txt', format: 'text' });
  const again = makeNote({ title: 'T', text: 'body', created: 1, source: 'elsewhere.txt', format: 'text' });
  const other = makeNote({ title: 'T', text: 'body!', created: 1, source: 'a.txt', format: 'text' });
  assert.equal(a.key, again.key, 'the key does not depend on where the file is');
  assert.notEqual(a.key, other.key);
  assert.equal(hash('abc'), hash('abc'));
  assert.notEqual(hash('abc'), hash('abd'));
});

test('model: a checklist has no body text', () => {
  const note = makeNote({ title: 'L', text: 'ignored', items: [{ text: 'a', checked: 1 }, { text: 'b' }], source: 's', format: 'f' });
  assert.equal(note.text, '');
  assert.deepEqual(note.items, [{ text: 'a', checked: true }, { text: 'b', checked: false }]);
  assert.equal(makeNote({ items: [], source: 's', format: 'f' }).items, null);
});

/* ----------------------------- takeout ----------------------------- */

const takeoutNote = (extra = {}) => ({
  color: 'DEFAULT',
  isTrashed: false,
  isPinned: false,
  isArchived: false,
  textContent: 'Hello\nWorld',
  title: 'Greeting',
  userEditedTimestampUsec: 1700000100000000,
  createdTimestampUsec: 1700000000000123,
  labels: [{ name: 'Personal' }],
  ...extra,
});

test('takeout: recognises Keep notes and nothing else', () => {
  assert.equal(isTakeoutNote(takeoutNote()), true);
  assert.equal(isTakeoutNote({ listContent: [], isTrashed: false, color: 'RED' }), true);
  assert.equal(isTakeoutNote({ title: 'x', text: 'y' }), false);
  assert.equal(isTakeoutNote([takeoutNote()]), false);
  assert.equal(isTakeoutNote({ photoTakenTime: {}, title: 'IMG.jpg', description: '' }), false, 'a Google Photos sidecar is not a note');
  assert.equal(isTakeoutNote(null), false);
});

test('takeout: reads a text note', () => {
  const note = parseTakeoutNote(takeoutNote({ color: 'TEAL', isPinned: true }), { path: 'Takeout/Keep/Greeting.json' });
  assert.equal(note.title, 'Greeting');
  assert.equal(note.text, 'Hello\nWorld');
  assert.deepEqual(note.labels, ['Personal']);
  assert.equal(note.color, 'TEAL');
  assert.equal(note.pinned, true);
  assert.equal(note.created, 1700000000000);
  assert.equal(note.edited, 1700000100000);
  assert.match(note.key, /^takeout:1700000000000:[0-9a-z]+$/, 'creation time plus a fingerprint of the content');
  const edited = parseTakeoutNote(takeoutNote({ textContent: 'Hello\nWorld, edited' }), { path: 'elsewhere/Greeting.json' });
  const same = parseTakeoutNote(takeoutNote(), { path: 'elsewhere/Greeting.json' });
  assert.equal(same.key, note.key, 'the same note exported again is recognised');
  assert.notEqual(edited.key, note.key, 'a note that changed since is treated as new');
  assert.equal(note.format, 'takeout');
  assert.equal(note.items, null);
  assert.equal(note.blocks, null);
});

test('takeout: reads a checklist', () => {
  const note = parseTakeoutNote(
    takeoutNote({ textContent: undefined, listContent: [{ text: 'Milk', isChecked: true, textHtml: '<p>Milk</p>' }, { text: 'Eggs', isChecked: false }] }),
    { path: 'x.json' },
  );
  assert.deepEqual(note.items, [{ text: 'Milk', checked: true }, { text: 'Eggs', checked: false }]);
  assert.equal(note.text, '');
});

test('takeout: keeps formatting only when it matches the plain text', () => {
  const html = '<p dir="ltr"><span style="font-weight:700">Hello</span></p><p dir="ltr"><span style="font-weight:400">World</span></p>';
  const good = parseTakeoutNote(takeoutNote({ textContentHtml: html }), { path: 'x.json' });
  assert.ok(good.blocks, 'formatting kept');
  assert.equal(good.blocks[0].runs[0].bold, true);

  const plain = parseTakeoutNote(takeoutNote({ textContentHtml: '<p dir="ltr"><span>Hello</span></p><p dir="ltr"><span>World</span></p>' }), { path: 'x.json' });
  assert.equal(plain.blocks, null, 'no formatting, nothing to keep');

  const mismatch = parseTakeoutNote(takeoutNote({ textContentHtml: '<p dir="ltr"><b>Something else</b></p>' }), { path: 'x.json' });
  assert.equal(mismatch.blocks, null, 'untrusted formatting is dropped');
  assert.equal(mismatch.text, 'Hello\nWorld');
});

test('takeout: resolves attachments, including the .jpeg/.jpg mix-up', () => {
  assert.deepEqual(attachmentNameCandidates('a.jpeg'), ['a.jpeg', 'a.jpg']);
  assert.deepEqual(attachmentNameCandidates('a.JPG'), ['a.JPG', 'a.jpeg']);
  assert.deepEqual(attachmentNameCandidates('a.png'), ['a.png']);

  const files = { 'photo.jpg': 10, 'shot.png': 20 };
  const resolve = (name) => (name in files ? { name, type: 'image/x', size: files[name], read: async () => new Blob(['x']) } : null);
  const note = parseTakeoutNote(
    takeoutNote({
      attachments: [
        { filePath: 'photo.jpeg', mimetype: 'image/jpeg' },
        { filePath: 'shot.png', mimetype: 'image/png' },
        { filePath: 'gone.png', mimetype: 'image/png' },
      ],
    }),
    { path: 'x.json', resolve },
  );
  assert.deepEqual(note.attachments.map((a) => [a.name, a.type, a.size]), [['photo.jpg', 'image/jpeg', 10], ['shot.png', 'image/png', 20]]);
  assert.deepEqual(note.missing, ['gone.png']);
});

test('takeout: tolerates odd or missing fields', () => {
  const note = parseTakeoutNote({ isTrashed: true, isArchived: true, title: null, textContent: 5, labels: [{}, { name: 'ok' }], color: 'NOPE' }, { path: 'weird.json' });
  assert.equal(note.title, '');
  assert.equal(note.text, '');
  assert.deepEqual(note.labels, ['ok']);
  assert.equal(note.color, 'DEFAULT');
  assert.equal(note.trashed && note.archived, true);
  assert.equal(note.created, null);
  assert.ok(note.key.startsWith('takeout:'));
});

/* ---------------------------- plain text --------------------------- */

test('plain text: the file name becomes the title', () => {
  const note = parsePlainText('\uFEFFfirst line\r\nsecond line\n\n\n', { path: 'notes/Shopping list.txt', modified: 123456789000 });
  assert.equal(note.title, 'Shopping list');
  assert.equal(note.text, 'first line\nsecond line');
  assert.equal(note.created, 123456789000);
});

/* ----------------------------- markdown ---------------------------- */

test('markdown: front matter', () => {
  const { meta, body } = splitFrontMatter('---\ntitle: "My note"\ntags: [work, ideas]\npinned: true\naliases:\n  - one\n  - two\n---\nBody here');
  assert.deepEqual(meta, { title: 'My note', tags: ['work', 'ideas'], pinned: 'true', aliases: ['one', 'two'] });
  assert.equal(body, 'Body here');
  assert.deepEqual(splitFrontMatter('No front matter\n---\nstill body').meta, {});
});

test('markdown: title, labels and formatting', () => {
  const note = parseMarkdown(
    '---\ntags:\n  - Work\n  - ideas\ncolor: yellow\npinned: yes\ncreated: 2024-01-02T03:04:05Z\n---\n# Project plan\n\nSome **bold**, *italic*, ***both***, __also bold__ and `code`.\n\n## Next steps\n- first\n- second with [a link](https://example.com)\n1. numbered\n> quoted\n\nsnake_case_word stays, 2*3*4 stays.',
    { path: 'vault/plan.md' },
  );
  assert.equal(note.title, 'Project plan');
  assert.deepEqual(note.labels, ['Work', 'ideas']);
  assert.equal(note.color, 'YELLOW');
  assert.equal(note.pinned, true);
  assert.equal(note.created, Date.UTC(2024, 0, 2, 3, 4, 5));
  assert.equal(
    note.text,
    'Some bold, italic, both, also bold and code.\n\nNext steps\n• first\n• second with a link (https://example.com)\n1. numbered\n│ quoted\n\nsnake_case_word stays, 2*3*4 stays.',
  );
  assert.ok(note.blocks, 'formatting is kept');
  const first = note.blocks[0].runs;
  assert.deepEqual(first.filter((r) => r.bold).map((r) => r.text), ['bold', 'both', 'also bold']);
  assert.deepEqual(first.filter((r) => r.italic).map((r) => r.text), ['italic', 'both']);
  assert.equal(note.blocks.find((b) => b.type === 'h2').runs[0].text, 'Next steps');
});

test('markdown: a file of tasks becomes a checklist', () => {
  const note = parseMarkdown('- [ ] Buy milk\n- [x] Call **mum**\n* [X] Pay rent\n', { path: 'todo.md' });
  assert.equal(note.title, 'todo');
  assert.deepEqual(note.items, [
    { text: 'Buy milk', checked: false },
    { text: 'Call mum', checked: true },
    { text: 'Pay rent', checked: true },
  ]);
  assert.equal(note.text, '');
});

test('markdown: tasks mixed with prose stay as text', () => {
  const note = parseMarkdown('Remember:\n- [ ] one\n- [x] two', { path: 'mixed.md' });
  assert.equal(note.items, null);
  assert.equal(note.text, 'Remember:\n☐ one\n☑ two');
});

test('markdown: code fences, rules, setext headings and escapes', () => {
  const { blocks } = parseMarkdownBody('Title\n=====\n\n```js\nconst a = **not bold**;\n```\n\n---\n\nSub\n---\n\\*literal\\* and ~~gone~~ <u>under</u> <https://x.y>');
  const lines = blocks.map((b) => (b.type === 'blank' ? '' : `${b.type}:${b.runs.map((r) => r.text).join('')}`));
  assert.deepEqual(lines, ['h1:Title', '', 'p:const a = **not bold**;', '', 'p:———', '', 'h2:Sub', 'p:*literal* and gone under https://x.y']);
  const last = blocks[blocks.length - 1];
  assert.equal(last.type !== 'blank' && last.runs.find((r) => r.text === 'under').underline, true);
});

test('markdown: images become attachments, wiki links become text', () => {
  const available = { 'img/photo one.png': 1, 'diagram.png': 2 };
  const resolve = (target) => (target in available ? { name: target.split('/').pop(), type: 'image/png', size: available[target], read: async () => new Blob(['x']) } : null);
  const note = parseMarkdown('See ![alt](img/photo%20one.png) and ![[diagram.png]] and ![](missing.png) and ![web](https://example.com/a.png).\n[[Other note|that note]] / [[Plain]]', {
    path: 'n.md',
    resolve,
  });
  assert.deepEqual(note.attachments.map((a) => a.name), ['photo one.png', 'diagram.png']);
  assert.deepEqual(note.missing, ['missing.png']);
  assert.equal(note.text, 'See  and  and  and .\nthat note / Plain');
});

test('markdown: Arabic text gets right-to-left blocks', () => {
  const note = parseMarkdown('# عنوان\n\n**غامق** نص', { path: 'ar.md' });
  assert.equal(note.title, 'عنوان');
  assert.equal(note.blocks[0].dir, 'rtl');
});

/* ------------------------------- csv ------------------------------- */

test('csv: quoted fields, embedded newlines and delimiters', () => {
  assert.deepEqual(parseDelimited('a,b,c\r\n"1,5","he said ""hi""","line1\nline2"\n,,\n\nx,y,z'), [
    ['a', 'b', 'c'],
    ['1,5', 'he said "hi"', 'line1\nline2'],
    ['', '', ''],
    ['x', 'y', 'z'],
  ]);
  assert.equal(detectDelimiter('title;text;tags\n'), ';');
  assert.equal(detectDelimiter('title\ttext\n'), '\t');
  assert.equal(detectDelimiter('"a,b";c;d\n'), ';');
  assert.deepEqual(parseDelimited('\uFEFFa;b\n1;2'), [['a', 'b'], ['1', '2']]);
});

test('csv: columns are matched by name', () => {
  const { notes, problem } = parseCsv(
    'Title,Content,Tags,Colour,Pinned,Archived,Created At\nFirst,"Body, with comma","work; home",blue,yes,,2024-05-01T00:00:00Z\n,Only text,,,,TRUE,\n,,,,,,\n',
    { path: 'export.csv' },
  );
  assert.equal(problem, undefined);
  assert.equal(notes.length, 2, 'the empty row is ignored');
  assert.deepEqual(
    [notes[0].title, notes[0].text, notes[0].labels, notes[0].color, notes[0].pinned, notes[0].created],
    ['First', 'Body, with comma', ['work', 'home'], 'BLUE', true, Date.UTC(2024, 4, 1)],
  );
  assert.equal(notes[1].archived, true);
  assert.equal(notes[1].source, 'export.csv#2');
});

test('csv: explains what is wrong with an unusable file', () => {
  assert.equal(parseCsv('foo,bar\n1,2\n', { path: 'x.csv' }).problem, 'csv-no-columns');
  assert.equal(parseCsv('title,text\n', { path: 'x.csv' }).problem, 'csv-empty');
});

/* ------------------------------- json ------------------------------ */

test('json: arrays, wrapped arrays and single notes', () => {
  const fromArray = parseJsonNotes([{ title: 'A', text: 'a' }, { Name: 'B', Body: 'b', Tags: ['x', { name: 'y' }] }, { nothing: 1 }, 'junk'], { path: 'n.json' });
  assert.deepEqual(fromArray.map((n) => [n.title, n.text, n.labels]), [['A', 'a', []], ['B', 'b', ['x', 'y']]]);
  assert.equal(parseJsonNotes({ notes: [{ title: 'W' }] }, { path: 'n.json' })[0].title, 'W');
  assert.equal(parseJsonNotes({ title: 'Single', content: 'one note' }, { path: 'n.json' })[0].text, 'one note');
  assert.deepEqual(parseJsonNotes(42, { path: 'n.json' }), []);
});

test('json: checklists and timestamps in several units', () => {
  const [note] = parseJsonNotes([{ title: 'L', items: ['a', { text: 'b', done: true }, { name: 'c', isChecked: 'yes' }, 7], created: 1700000000 }], { path: 'n.json' });
  assert.deepEqual(note.items, [{ text: 'a', checked: false }, { text: 'b', checked: true }, { text: 'c', checked: true }]);
  assert.equal(note.created, 1700000000000);
  assert.equal(parseJsonNotes([{ title: 'ms', created: 1700000000000 }], { path: 'n.json' })[0].created, 1700000000000);
  assert.equal(parseJsonNotes([{ title: 'us', created: 1700000000000000 }], { path: 'n.json' })[0].created, 1700000000000);
});

test('json: Simplenote export', () => {
  const notes = parseJsonNotes(
    {
      activeNotes: [{ id: '1', content: 'Title line\r\n\r\nBody line 1\r\nBody line 2', creationDate: '2023-06-01T10:00:00.000Z', tags: ['a'], pinned: true }, { id: '2', content: 'Only a title' }],
      trashedNotes: [{ id: '3', content: 'Old\nnote' }],
    },
    { path: 'notes.json' },
  );
  assert.deepEqual(notes.map((n) => [n.title, n.text, n.trashed]), [
    ['Title line', 'Body line 1\nBody line 2', false],
    ['Only a title', '', false],
    ['Old', 'note', true],
  ]);
  assert.equal(notes[0].pinned, true);
  assert.deepEqual(notes[0].labels, ['a']);
  assert.equal(notes[0].created, Date.UTC(2023, 5, 1, 10));
});
