import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeNote, KEEP_LIMITS } from '../extension/core/model.js';
import { DEFAULT_OPTIONS, estimateSeconds, planImport, splitText } from '../extension/core/plan.js';
import { blocksToText, parseHtml } from '../extension/core/richtext.js';

const note = (fields) => makeNote({ source: 'test', format: 'test', ...fields });
const image = (name, type = 'image/png', size = 1000) => ({ name, type, size, read: async () => new Blob(['x']) });
const options = (overrides = {}) => ({ ...DEFAULT_OPTIONS, ...overrides });

test('a plain note becomes one job with everything on by default', () => {
  const n = note({ title: 'T', text: 'body', labels: ['a', 'b'], color: 'BLUE', pinned: true, attachments: [image('p.png')] });
  const { jobs, excluded } = planImport([n], options());
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].payload, { labels: ['a', 'b'], color: 'BLUE', pinned: true, archived: false, title: 'T', text: 'body', html: null });
  assert.deepEqual(jobs[0].images.map((i) => i.name), ['p.png']);
  assert.equal(jobs[0].key, n.key);
  assert.equal(jobs[0].label, 'T');
  assert.deepEqual(excluded, { archived: 0, trashed: 0, imported: 0, empty: 0, filtered: 0 });
});

test('each option switches its feature off', () => {
  const n = note({ title: 'T', text: 'body', labels: ['a'], color: 'RED', pinned: true, attachments: [image('p.png')] });
  const { jobs } = planImport([n], options({ labels: false, colors: false, pinned: false, images: false }));
  assert.deepEqual(jobs[0].payload, { labels: [], color: 'DEFAULT', pinned: false, archived: false, title: 'T', text: 'body', html: null });
  assert.deepEqual(jobs[0].images, []);
  assert.deepEqual(jobs[0].notices, []);
});

test('archived, trashed, already-imported and empty notes', () => {
  const notes = [
    note({ title: 'live' }),
    note({ title: 'archived', archived: true, pinned: true }),
    note({ title: 'trashed', trashed: true }),
    note({ title: 'done before' }),
    note({}),
  ];
  const imported = new Set([notes[3].key]);
  const all = planImport(notes, options(), { imported });
  assert.deepEqual(all.jobs.map((j) => j.payload.title), ['live', 'archived']);
  assert.deepEqual(all.excluded, { archived: 0, trashed: 1, imported: 1, empty: 1, filtered: 0 });
  assert.equal(all.jobs[1].payload.archived, true);
  assert.equal(all.jobs[1].payload.pinned, false, 'an archived note cannot stay pinned');

  const strict = planImport(notes, options({ includeArchived: false, includeTrashed: true, skipImported: false }), { imported });
  assert.deepEqual(strict.jobs.map((j) => j.payload.title), ['live', 'trashed', 'done before']);
  assert.equal(strict.excluded.archived, 1);
});

test('label filter, including notes without a label', () => {
  const notes = [note({ title: 'w', labels: ['Work'] }), note({ title: 'h', labels: ['Home', 'Work'] }), note({ title: 'none' }), note({ title: 'x', labels: ['Other'] })];
  assert.deepEqual(planImport(notes, options({ onlyLabels: ['work'] })).jobs.map((j) => j.payload.title), ['w', 'h']);
  assert.deepEqual(planImport(notes, options({ onlyLabels: ['', 'Other'] })).jobs.map((j) => j.payload.title), ['none', 'x']);
  assert.equal(planImport(notes, options({ onlyLabels: ['Home'] })).excluded.filtered, 3);
});

test('only images Keep accepts are attached; the rest is reported', () => {
  const n = note({
    title: 'media',
    attachments: [image('a.png'), image('voice.3gp', 'audio/3gpp'), image('huge.jpg', 'image/jpeg', KEEP_LIMITS.imageBytes + 1), image('b.webp', 'image/webp')],
    missing: ['lost.png'],
  });
  const [job] = planImport([n], options()).jobs;
  assert.deepEqual(job.images.map((i) => i.name), ['a.png', 'b.webp']);
  assert.deepEqual(job.notices, [
    { code: 'attachment-unsupported', detail: 'voice.3gp' },
    { code: 'attachment-too-large', detail: 'huge.jpg' },
    { code: 'attachment-missing', detail: 'lost.png' },
  ]);
});

test('a note that only had an unsupported attachment is left out', () => {
  const { jobs, excluded } = planImport([note({ attachments: [image('voice.3gp', 'audio/3gpp')] })], options());
  assert.equal(jobs.length, 0);
  assert.equal(excluded.empty, 1);
});

test('formatting travels as HTML only when there is some and it is wanted', () => {
  const blocks = parseHtml('<p dir="ltr"><b>Bold</b> text</p><p dir="ltr">second</p>');
  const rich = note({ title: 'R', text: blocksToText(blocks), blocks });
  const [withFormat] = planImport([rich], options()).jobs;
  assert.ok(withFormat.payload.html.includes('font-weight:700'));
  assert.equal(withFormat.payload.text, 'Bold text\nsecond');
  assert.equal(planImport([rich], options({ formatting: false })).jobs[0].payload.html, null);

  const plainBlocks = parseHtml('<p dir="ltr">no formatting</p>');
  assert.equal(planImport([note({ text: 'no formatting', blocks: plainBlocks })], options()).jobs[0].payload.html, null);
});

test('checklists: items, and HTML only for items with line breaks', () => {
  const simple = note({ title: 'L', items: [{ text: 'a', checked: true }, { text: 'b', checked: false }], labels: ['x'] });
  const [job] = planImport([simple], options()).jobs;
  assert.deepEqual(job.payload.items, [{ text: 'a', checked: true }, { text: 'b', checked: false }]);
  assert.equal(job.payload.itemsHtml, null);
  assert.equal('text' in job.payload, false);

  const multi = note({ title: 'L2', items: [{ text: 'line1\nline2', checked: false }, { text: '', checked: false }, { text: 'عربي', checked: false }] });
  const html = planImport([multi], options()).jobs[0].payload.itemsHtml;
  assert.ok(html.includes('<br />'));
  assert.ok(html.includes('dir="rtl"'));
});

test('splitText keeps every part within the limit and loses nothing', () => {
  assert.deepEqual(splitText('short', 100), ['short']);
  const lines = Array.from({ length: 300 }, (_, i) => `line number ${i} with some words`).join('\n');
  const parts = splitText(lines, 1000);
  assert.ok(parts.length > 5);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('\n'), lines, 'splitting at line ends loses nothing');

  const noBreaks = 'x'.repeat(2500);
  assert.deepEqual(splitText(noBreaks, 1000).map((p) => p.length), [1000, 1000, 500]);

  const emoji = '😀'.repeat(600); // 1200 UTF-16 units
  const emojiParts = splitText(emoji, 999);
  assert.ok(emojiParts.every((p) => !/^[\uDC00-\uDFFF]/.test(p) && !/[\uD800-\uDBFF]$/.test(p)), 'no surrogate pair is cut in half');
  assert.equal(emojiParts.join(''), emoji);
});

test('an over-long note is split into numbered parts', () => {
  const text = Array.from({ length: 2500 }, (_, i) => `row ${i} ${'abcdefghij'.repeat(2)}`).join('\n');
  assert.ok(text.length > KEEP_LIMITS.text * 2);
  const n = note({ title: 'Big', text, labels: ['keep'], attachments: [image('p.png')] });
  const { jobs } = planImport([n], options());
  assert.ok(jobs.length >= 3);
  assert.ok(jobs.every((j) => j.payload.text.length <= KEEP_LIMITS.text));
  assert.equal(jobs.map((j) => j.payload.text).join('\n'), text);
  assert.equal(jobs[0].payload.title, `Big (1/${jobs.length})`);
  assert.deepEqual(jobs.map((j) => j.key), jobs.map((_, i) => `${n.key}#${i + 1}`));
  assert.equal(jobs[0].images.length, 1);
  assert.equal(jobs[1].images.length, 0, 'attachments go on the first part only');
  assert.ok(jobs.every((j) => j.payload.labels[0] === 'keep'));
  assert.deepEqual(jobs[0].notices, [{ code: 'note-split', detail: String(jobs.length) }]);

  const imported = new Set([`${n.key}#1`]);
  const resumed = planImport([n], options(), { imported });
  assert.equal(resumed.jobs.length, jobs.length - 1, 'already imported parts are skipped on resume');
});

test('identical notes keep separate identities', () => {
  const twin = () => note({ title: 'Same', text: 'same words' });
  const notes = [twin(), twin(), note({ title: 'Other' }), twin()];
  assert.equal(new Set(notes.map((n) => n.key)).size, 2, 'the three twins start out with one key');
  const { jobs } = planImport(notes, options());
  assert.deepEqual(jobs.map((j) => j.key), [notes[0].key, `${notes[0].key}~2`, notes[2].key, `${notes[0].key}~3`]);
  // after the first twin was imported, a second run still brings the others
  const again = planImport(notes, options(), { imported: new Set([notes[0].key]) });
  assert.deepEqual(again.jobs.map((j) => j.payload.title), ['Same', 'Other', 'Same']);
});

test('titles are cut to what Keep allows', () => {
  const [job] = planImport([note({ title: 'T'.repeat(1500), text: 'x' })], options()).jobs;
  assert.equal(job.payload.title.length, KEEP_LIMITS.title);
  assert.deepEqual(job.notices, [{ code: 'title-truncated' }]);
});

test('the creation date can be added as a last line', () => {
  const dateLabel = (timestamp) => `Created ${new Date(timestamp).toISOString().slice(0, 10)}`;
  const created = Date.UTC(2023, 4, 6);
  const [plain] = planImport([note({ title: 'T', text: 'body', created })], options({ dateFooter: true }), { dateLabel }).jobs;
  assert.equal(plain.payload.text, 'body\n\nCreated 2023-05-06');
  const [titleOnly] = planImport([note({ title: 'T', created })], options({ dateFooter: true }), { dateLabel }).jobs;
  assert.equal(titleOnly.payload.text, 'Created 2023-05-06');
  const [undated] = planImport([note({ title: 'T', text: 'body' })], options({ dateFooter: true }), { dateLabel }).jobs;
  assert.equal(undated.payload.text, 'body');
  const full = note({ title: 'T', text: 'x'.repeat(KEEP_LIMITS.text), created });
  assert.equal(planImport([full], options({ dateFooter: true }), { dateLabel }).jobs[0].payload.text.length, KEEP_LIMITS.text, 'no footer when it would not fit');

  const blocks = parseHtml('<p dir="ltr"><b>Bold</b></p>');
  const [rich] = planImport([note({ text: 'Bold', blocks, created })], options({ dateFooter: true }), { dateLabel }).jobs;
  assert.equal(rich.payload.text, 'Bold\n\nCreated 2023-05-06');
  assert.ok(rich.payload.html.endsWith('</p>') && rich.payload.html.includes('Created 2023-05-06'));
});

test('estimateSeconds grows with notes, pauses and images', () => {
  const jobs = planImport([note({ title: 'a' }), note({ title: 'b', attachments: [image('p.png')] })], options()).jobs;
  assert.ok(estimateSeconds(jobs, 1000) > estimateSeconds(jobs, 200));
  assert.ok(estimateSeconds(jobs, 500) > estimateSeconds(jobs.slice(0, 1), 500) * 2);
});
