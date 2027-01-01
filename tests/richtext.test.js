import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  blocksToHtml,
  blocksToText,
  decodeEntities,
  direction,
  escapeHtml,
  hasFormatting,
  mergeRuns,
  parseHtml,
  textToBlocks,
} from '../extension/core/richtext.js';

// The markup Google Takeout writes into `textContentHtml`.
const P = 'style="line-height:1.38;margin-top:0.0pt;margin-bottom:0.0pt;"';
const PR = 'style="line-height:1.38;text-align: right;margin-top:0.0pt;margin-bottom:0.0pt;"';
const span = (text, { bold = false, italic = false, underline = false, size = '11.0pt' } = {}) =>
  `<span style="font-size:${size};font-family:'Google Sans Text';color:#000000;background-color:transparent;font-weight:${bold ? 700 : 400};` +
  `font-style:${italic ? 'italic' : 'normal'};font-variant:normal;text-decoration:${underline ? 'underline' : 'none'};vertical-align:baseline;white-space:pre;white-space:pre-wrap;">${text}</span>`;

test('direction follows the first strong character', () => {
  assert.equal(direction('Hello'), 'ltr');
  assert.equal(direction('مرحبا'), 'rtl');
  assert.equal(direction('שלום'), 'rtl');
  assert.equal(direction('123 - مرحبا'), 'rtl');
  assert.equal(direction('… "Hello" مرحبا'), 'ltr');
  assert.equal(direction('12345 !?'), 'ltr');
  assert.equal(direction(''), 'ltr');
});

test('decodes entities', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry &lt;3 &quot;x&quot; &#39;y&#39; &#x1F600; &nbsp;|'), 'Tom & Jerry <3 "x" \'y\' 😀 \u00a0|');
  assert.equal(decodeEntities('it&rsquo;s &ldquo;here&rdquo; &mdash; caf&eacute; &Uuml;ber &euro;5 &omega;'), 'it’s “here” — café Über €5 ω');
  assert.equal(decodeEntities('&unknown; &#0; &amp;amp;'), '&unknown; &#0; &amp;');
});

test('escapeHtml and decodeEntities round-trip', () => {
  const nasty = `<script>alert("x & y")</script> 'q' > <`;
  assert.equal(decodeEntities(escapeHtml(nasty)), nasty);
});

test('parses Takeout paragraphs, blank lines and direction', () => {
  const html = `<p dir="ltr" ${P}>${span('First')}</p><p dir="ltr" ${P}>${span('Second')}</p><br /><br /><p dir="rtl" ${PR}>${span('سطر عربي')}</p>`;
  const blocks = parseHtml(html);
  assert.deepEqual(blocks.map((b) => b.type), ['p', 'p', 'blank', 'blank', 'p']);
  assert.equal(blocks[4].dir, 'rtl');
  assert.equal(blocksToText(blocks), 'First\nSecond\n\n\nسطر عربي');
  assert.equal(hasFormatting(blocks), false);
});

test('parses bold, italic, underline and headings', () => {
  const html =
    `<p dir="ltr" ${P}>${span('Bold', { bold: true })}${span(' and ')}${span('italic', { italic: true })}${span(' and ')}${span('under', { underline: true })}</p>` +
    `<h1 dir="ltr" ${P}>${span('Heading', { size: '15.0pt' })}</h1>`;
  const blocks = parseHtml(html);
  assert.deepEqual(blocks[0].runs, [
    { text: 'Bold', bold: true, italic: false, underline: false },
    { text: ' and ', bold: false, italic: false, underline: false },
    { text: 'italic', bold: false, italic: true, underline: false },
    { text: ' and ', bold: false, italic: false, underline: false },
    { text: 'under', bold: false, italic: false, underline: true },
  ]);
  assert.equal(blocks[1].type, 'h1');
  assert.equal(hasFormatting(blocks), true);
  assert.equal(blocksToText(blocks), 'Bold and italic and under\nHeading');
});

test('keeps a line break inside a paragraph', () => {
  const blocks = parseHtml(`<p dir="ltr" ${P}>${span('one')}${span('<br />')}${span('two')}</p>`);
  assert.equal(blocks.length, 1);
  assert.equal(blocksToText(blocks), 'one\ntwo');
});

test('leading blank lines and escaped text survive', () => {
  const blocks = parseHtml(`<br /><p dir="ltr" ${P}>${span('a &lt;b&gt; &amp; c  two spaces\ttab')}</p>`);
  assert.equal(blocksToText(blocks), '\na <b> & c  two spaces\ttab');
});

test('understands semantic tags and nested formatting', () => {
  const blocks = parseHtml('<p><b>bold <i>both</i></b> plain <u>under</u> <strong>strong</strong> <em>em</em></p><h2>Two</h2><h4>Four</h4>');
  assert.deepEqual(
    blocks[0].runs.map((r) => [r.text, r.bold, r.italic, r.underline]),
    [
      ['bold ', true, false, false],
      ['both', true, true, false],
      [' plain ', false, false, false],
      ['under', false, false, true],
      [' ', false, false, false],
      ['strong', true, false, false],
      [' ', false, false, false],
      ['em', false, true, false],
    ],
  );
  assert.deepEqual(blocks.slice(1).map((b) => b.type), ['h2', 'h2']);
});

test('handles loose HTML: text without paragraphs, comments, scripts', () => {
  const blocks = parseHtml('<!-- c -->first<br>second<br><br>fourth<script>var a = "<p>no</p>";</script><style>p{}</style>');
  assert.equal(blocksToText(blocks), 'first\nsecond\n\nfourth');
  assert.equal(blocksToText(parseHtml('a < b and c > d')), 'a < b and c > d');
  assert.equal(blocksToText(parseHtml('')), '');
});

test('infers direction when the markup does not state it', () => {
  const blocks = parseHtml('<p>English</p><p>عربي</p>');
  assert.deepEqual(blocks.map((b) => b.dir), ['ltr', 'rtl']);
});

test('mergeRuns joins equal neighbours and drops empty runs', () => {
  assert.deepEqual(mergeRuns([{ text: 'a' }, { text: '' }, { text: 'b' }, { text: 'c', bold: true }, { text: 'd', bold: true }]), [
    { text: 'ab', bold: false, italic: false, underline: false },
    { text: 'cd', bold: true, italic: false, underline: false },
  ]);
});

test('textToBlocks mirrors blocksToText', () => {
  const text = 'one\n\nثلاثة\n  indented\n';
  assert.equal(blocksToText(textToBlocks(text)), text);
  assert.deepEqual(textToBlocks(text).map((b) => (b.type === 'blank' ? '-' : b.dir)), ['ltr', '-', 'rtl', 'ltr', '-']);
});

test('blocksToHtml writes what Keep expects', () => {
  const html = blocksToHtml([
    { type: 'p', dir: 'ltr', runs: [{ text: 'a <b> & "c"', bold: true }, { text: ' x\ny' }] },
    { type: 'blank' },
    { type: 'h1', dir: 'rtl', runs: [{ text: 'عنوان', italic: true, underline: true }] },
  ]);
  // every block states its direction (Keep mis-styles blocks without one)
  assert.equal((html.match(/<(p|h1) dir="(ltr|rtl)"/g) || []).length, 2);
  assert.ok(html.includes('<br />'), 'blank lines are top-level breaks');
  assert.ok(html.includes('a &lt;b&gt; &amp; &quot;c&quot;'), 'text is escaped');
  assert.ok(html.includes('font-weight:700'), 'bold');
  assert.ok(html.includes('font-style:italic') && html.includes('text-decoration:underline'), 'italic + underline');
  assert.ok(html.includes('white-space:pre-wrap'), 'spaces are preserved');
  assert.ok(html.includes('text-align: right'), 'right-to-left blocks are aligned');
});

test('HTML written by blocksToHtml parses back to the same blocks', () => {
  const blocks = [
    { type: 'h1', dir: 'ltr', runs: [{ text: 'Title', bold: false, italic: false, underline: false }] },
    { type: 'p', dir: 'ltr', runs: [{ text: 'plain ', bold: false, italic: false, underline: false }, { text: 'bold\nnext line', bold: true, italic: false, underline: false }] },
    { type: 'blank' },
    { type: 'p', dir: 'rtl', runs: [{ text: 'نص  بمسافتين <&>', bold: false, italic: true, underline: true }] },
    { type: 'h2', dir: 'ltr', runs: [{ text: 'Sub', bold: false, italic: false, underline: false }] },
  ];
  assert.deepEqual(parseHtml(blocksToHtml(blocks)), blocks);
});
