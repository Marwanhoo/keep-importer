import { test } from 'node:test';
import assert from 'node:assert/strict';

import { embeddedImage, isTakeoutHtml, parseHtmlFile, parseTakeoutHtml } from '../extension/core/parsers/html.js';
import { blocksToText, parseHtml } from '../extension/core/richtext.js';

const text = (html) => blocksToText(parseHtml(html));

/* ------------------------- ordinary HTML -> blocks ------------------------- */

test('white space is collapsed the way a browser does', () => {
  assert.equal(text('<p>\n   Hello,\n   <b>big</b>\n   world.\n</p>\n<p>  Second   paragraph  </p>'), 'Hello, big world.\nSecond paragraph');
  assert.equal(text('<div>one</div>\n\n<div>two</div>'), 'one\ntwo');
});

test('preformatted text keeps its spacing', () => {
  assert.equal(text('<pre>line 1\n  indented\n\ttabbed</pre>'), 'line 1\n  indented\n\ttabbed');
  assert.equal(text('<p style="white-space: pre-wrap">a   b</p>'), 'a   b');
  assert.equal(text('<div style="white-space:pre-wrap">line one\nline two\n\nafter a gap</div><p>back   to   normal</p>'), 'line one\nline two\n\nafter a gap\nback to normal');
  assert.equal(text('<pre>kept   as   is</pre><p>not   kept</p>'), 'kept   as   is\nnot kept', 'preformatting ends with its element');
});

test('formatting set on a block applies to its text only', () => {
  const blocks = parseHtml('<p style="font-weight:bold">strong paragraph<p>next one is plain</p><div style="font-style:italic">slanted <b>both</b></div>after');
  assert.deepEqual(
    blocks.map((b) => b.runs.map((r) => `${r.text}|${r.bold ? 'B' : ''}${r.italic ? 'I' : ''}`)),
    [['strong paragraph|B'], ['next one is plain|'], ['slanted |I', 'both|BI'], ['after|']],
  );
});

test('wrappers and empty elements do not leave blank lines', () => {
  assert.equal(text('<div><div><section><p>only line</p></section></div></div><div></div><p></p>'), 'only line');
  assert.equal(text('<p>a</p><p><br></p><p>b</p>'), 'a\n\nb', 'an editor-style empty paragraph is one blank line');
  assert.equal(text('<p>ends with a break<br></p><p>next</p>'), 'ends with a break\nnext');
});

test('lists get bullets and numbers, nested lists are indented', () => {
  assert.equal(text('<ul><li>milk</li><li><p>eggs</p></li><li>bread <b>now</b></li></ul>'), '• milk\n• eggs\n• bread now');
  assert.equal(text('<ol><li>first</li><li>second<ul><li>inner</li></ul></li><li>third</li></ol>'), '1. first\n2. second\n  • inner\n3. third');
  assert.equal(text('<ul><li></li><li>kept</li></ul>'), '• kept', 'an empty item is dropped');
});

test('tables, rules, check boxes and links stay readable', () => {
  assert.equal(text('<table><tr><th>Name</th><th>Qty</th></tr><tr><td>Tea</td><td>2</td></tr></table>'), 'Name | Qty\nTea | 2');
  assert.equal(text('<p>above</p><hr><p>below</p>'), 'above\n———\nbelow');
  assert.equal(text('<div><input type="checkbox" checked> done</div><div><input type="checkbox"> open</div>'), '☑ done\n☐ open');
  assert.equal(text('<p>See <a href="https://example.com/docs">the docs</a> and <a href="https://example.com">example.com</a>.</p>'), 'See the docs (https://example.com/docs) and example.com.');
  assert.equal(text('<p><a href="https://example.com/x"></a></p>'), 'https://example.com/x');
  assert.equal(text('<p><a href="#top">jump</a> <a href="javascript:void(0)">click</a></p>'), 'jump click', 'only real web addresses are spelled out');
});

test('scripts, styles and other non-content are ignored; images are collected', () => {
  const images = [];
  const blocks = parseHtml('<style>p{color:red}</style><p>shown</p><script>document.write("<p>no</p>")</script><noscript>no</noscript><svg><text>no</text></svg><img src="a.png"><p><img src="pics/b%20c.jpg" alt="x">after</p>', { images });
  assert.equal(blocksToText(blocks), 'shown\nafter');
  assert.deepEqual(images, ['a.png', 'pics/b%20c.jpg']);
});

/* ------------------------------ an HTML file ------------------------------ */

test('an HTML document becomes one note', () => {
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>  Trip plan &amp; ideas </title><style>body{margin:0}</style></head>
  <body>
    <h1>Trip plan &amp; ideas</h1>
    <p>We leave on <b>Friday</b>.</p>
    <h2>To pack</h2>
    <ul><li>Passport</li><li>Charger</li></ul>
    <p dir="rtl">ملاحظة عربية</p>
  </body></html>`;
  const note = parseHtmlFile(page, { path: 'docs/trip.html', modified: 1700000000000 });
  assert.equal(note.title, 'Trip plan & ideas');
  assert.equal(note.text, 'We leave on Friday.\nTo pack\n• Passport\n• Charger\nملاحظة عربية');
  assert.equal(note.format, 'html');
  assert.equal(note.created, 1700000000000);
  assert.ok(note.blocks, 'formatting is kept');
  assert.deepEqual(note.blocks.map((b) => b.type), ['p', 'h2', 'p', 'p', 'p']);
  assert.equal(note.blocks[0].runs.find((r) => r.text === 'Friday').bold, true);
  assert.equal(note.blocks[4].dir, 'rtl');
});

test('the title falls back to the first heading, then to the file name', () => {
  assert.equal(parseHtmlFile('<h1>From the heading</h1><p>body</p>', { path: 'a.html' }).title, 'From the heading');
  assert.equal(parseHtmlFile('<h1>From the heading</h1><p>body</p>', { path: 'a.html' }).text, 'body');
  const noHeading = parseHtmlFile('<p>just a fragment</p>', { path: 'folder/My note.htm' });
  assert.deepEqual([noHeading.title, noHeading.text, noHeading.blocks], ['My note', 'just a fragment', null]);
  const different = parseHtmlFile('<title>Site name</title><h1>Article</h1><p>x</p>', { path: 'a.html' });
  assert.deepEqual([different.title, different.text], ['Site name', 'Article\nx'], 'a heading that is not the title stays in the text');
});

test('images of a page: embedded ones and files next to it, not remote ones', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const files = { 'pics/photo one.jpg': { name: 'photo one.jpg', type: 'image/jpeg', size: 10, read: async () => new Blob(['x']) } };
  const page = `<p>text</p><img src="data:image/png;base64,${png}"><img src="pics/photo%20one.jpg?v=2"><img src="https://example.com/remote.png"><img src="missing.png"><img src="pics/photo%20one.jpg">`;
  const note = parseHtmlFile(page, { path: 'page.html', resolve: (target) => files[target] || null });
  assert.deepEqual(note.attachments.map((a) => [a.name, a.type]), [['image-1.png', 'image/png'], ['photo one.jpg', 'image/jpeg']]);
  assert.deepEqual(note.missing, [], 'images a page cannot find are simply left out');
  const bytes = new Uint8Array(await (await note.attachments[0].read()).arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'the embedded image decodes to a real PNG');
  assert.equal(note.attachments[0].size, bytes.length);
});

test('embeddedImage only accepts base64 images', () => {
  assert.equal(embeddedImage('data:text/html;base64,AAAA', 0), null);
  assert.equal(embeddedImage('data:image/svg+xml,%3Csvg%3E', 0), null);
  assert.equal(embeddedImage('photo.png', 0), null);
  assert.equal(embeddedImage('data:image/jpeg;base64,/9j/4AAQ', 2).name, 'image-3.jpg');
});

/* --------------------------- Google Takeout HTML --------------------------- */

const SPAN = 'style="font-size:11.0pt;font-family:&#39;Google Sans Text&#39;;color:#000000;background-color:transparent;font-weight:400;font-style:normal;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;white-space:pre-wrap"';
const BOLD = SPAN.replace('font-weight:400', 'font-weight:700');
const P = 'style="line-height:1.38;margin-top:0.0pt;margin-bottom:0.0pt"';
const takeoutPage = ({ noteClass = 'note', icons = '', date = 'Jan 5, 2024, 9:41:07&#8239;PM', title = '<div class="title">Shopping &amp; errands</div>', content, rest = '' }) =>
  `<?xml version="1.0" ?>\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />\n<title>Shopping</title>\n<style type="text/css">.note{}</style></head>\n` +
  `<body><div class="${noteClass}"><div class="heading"><div class="meta-icons">${icons}\n\n</div>${date}</div>\n${title}\n<div class="content">${content}</div>\n${rest}</div></body></html>`;

test('recognises a Takeout note page', () => {
  assert.equal(isTakeoutHtml(takeoutPage({ content: '' })), true);
  assert.equal(isTakeoutHtml('<html><body><div class="note">x</div></body></html>'), false);
  assert.equal(isTakeoutHtml('<html><body><h1>Any page</h1></body></html>'), false);
});

test('reads a Takeout text note page', () => {
  const page = takeoutPage({
    noteClass: 'note TEAL',
    icons: '<span class="pinned" title="Note pinned"></span>',
    content: `<p dir="ltr" ${P}><span ${BOLD}>Milk</span><span ${SPAN}> and  eggs</span></p><br><br><p dir="rtl" ${P.replace('line-height:1.38;', 'line-height:1.38;text-align:right;')}><span ${SPAN}>خبز</span></p>`,
    rest:
      '<div class="chips"><span class="chip label"><span class="label-name">Home &amp; family</span></span> <span class="chip label"><span class="label-name">Errands</span></span>' +
      '<span class="chip annotation WEBLINK"><a title="A shop" href="https://example.com"><span class="chip-icon"></span><span class="annotation-text">example.com</span></a></span></div>\n' +
      '<div class="attachments"><ul><li><img alt="" src="1699378033776.1234.jpeg" /></li><li><img alt="" src="gone.png" /></li></ul></div>',
  });
  const files = { '1699378033776.1234.jpg': { name: '1699378033776.1234.jpg', type: 'image/jpeg', size: 99, read: async () => new Blob(['x']) } };
  const note = parseTakeoutHtml(page, { path: 'Takeout/Keep/Shopping.html', resolve: (name) => files[name] || null });
  assert.equal(note.title, 'Shopping & errands');
  assert.equal(note.text, 'Milk and  eggs\n\n\nخبز');
  assert.equal(note.blocks[0].runs[0].bold, true);
  assert.equal(note.blocks[3].dir, 'rtl');
  assert.deepEqual(note.labels, ['Home & family', 'Errands']);
  assert.equal(note.color, 'TEAL');
  assert.deepEqual([note.pinned, note.archived, note.trashed], [true, false, false]);
  assert.equal(note.created, new Date(2024, 0, 5, 21, 41, 7).getTime());
  assert.deepEqual(note.attachments.map((a) => a.name), ['1699378033776.1234.jpg'], 'the .jpeg / .jpg mix-up is handled here too');
  assert.deepEqual(note.missing, ['gone.png']);
  assert.equal(note.format, 'takeout');
  assert.equal(note.items, null);
});

test('reads a Takeout checklist page', () => {
  const item = (mark, body) => `<li class="listitem"><span class="bullet">${mark}</span>\n<div class="text">${body}</div>\n</li>`;
  const page = takeoutPage({
    title: '',
    icons: '<span class="archived" title="Note archived"></span>',
    content: `<ul class="list">${item('&#9744;', `<p dir="ltr" ${P}><span ${SPAN}>Passport</span></p>`)}${item('&#9745;', `<p dir="ltr" ${P}><span ${SPAN}>Tickets</span></p>`)}${item('&#9744;', `<p dir="ltr" ${P}><span ${SPAN}>line one</span></p><p dir="ltr" ${P}><span ${SPAN}>line two</span></p>`)}</ul>`,
  });
  const note = parseTakeoutHtml(page, { path: 'Takeout/Keep/2024-01-05T21_41_07.html' });
  assert.equal(note.title, '');
  assert.deepEqual(note.items, [
    { text: 'Passport', checked: false },
    { text: 'Tickets', checked: true },
    { text: 'line one\nline two', checked: false },
  ]);
  assert.equal(note.archived, true);
  assert.equal(note.text, '');
});

test('a Takeout page with an empty body or an embedded image', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const note = parseTakeoutHtml(takeoutPage({ title: '', content: '', rest: `<div class="attachments"><ul><li><img alt="" src="data:image/png;base64,${png}" /></li></ul></div>` }), { path: 'x.html' });
  assert.deepEqual([note.title, note.text, note.items], ['', '', null]);
  assert.deepEqual(note.attachments.map((a) => [a.name, a.type]), [['image-1.png', 'image/png']]);
});
