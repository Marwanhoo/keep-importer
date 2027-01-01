// @ts-check
/**
 * Formatted note text.
 *
 * Google Keep supports a small set of formatting: two heading levels, bold,
 * italic and underline. A formatted body is a list of blocks; each block is
 * one line of the note.
 *
 * This module converts between that model, the HTML that Google Takeout
 * exports (`textContentHtml`) and the HTML that Keep's editor accepts when it
 * is pasted. It is deliberately free of DOM APIs so it runs anywhere.
 */

/**
 * @typedef {Object} Run
 * @property {string} text  may contain `\n` for a line break inside the block
 * @property {boolean} [bold]
 * @property {boolean} [italic]
 * @property {boolean} [underline]
 */

/**
 * @typedef {{ type: 'p' | 'h1' | 'h2', dir: 'ltr' | 'rtl', runs: Run[] }} TextBlock
 * @typedef {{ type: 'blank' }} BlankBlock
 * @typedef {TextBlock | BlankBlock} Block
 */

const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const LETTER = /\p{L}/u;

/**
 * Writing direction of a line, decided by its first strongly directional
 * character (the same rule browsers apply for `dir="auto"`).
 * @param {string} text
 * @returns {'ltr' | 'rtl'}
 */
export function direction(text) {
  for (const ch of text) {
    if (RTL_CHAR.test(ch)) return 'rtl';
    if (LETTER.test(ch)) return 'ltr';
  }
  return 'ltr';
}

/** The HTML 4 named character references, which is what exporters emit. */
const NAMED_ENTITIES = (() => {
  /** @type {Record<string, string>} */
  const table = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const sequence = (first, names) => names.split(' ').forEach((name, i) => name !== '-' && (table[name] = String.fromCodePoint(first + i)));
  // U+00A0 - U+00FF, in order
  sequence(
    160,
    'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
      'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
      'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml',
  );
  // Greek, U+0391 - U+03A9 and U+03B1 - U+03C9
  sequence(913, 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega');
  sequence(945, 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega');
  const single = {
    OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
    ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, lrm: 8206, rlm: 8207,
    ndash: 8211, mdash: 8212, lsquo: 8216, rsquo: 8217, sbquo: 8218, ldquo: 8220, rdquo: 8221, bdquo: 8222,
    dagger: 8224, Dagger: 8225, bull: 8226, hellip: 8230, permil: 8240, prime: 8242, Prime: 8243,
    lsaquo: 8249, rsaquo: 8250, oline: 8254, frasl: 8260, euro: 8364, trade: 8482,
    larr: 8592, uarr: 8593, rarr: 8594, darr: 8595, harr: 8596, rArr: 8658, hArr: 8660,
    minus: 8722, radic: 8730, infin: 8734, asymp: 8776, ne: 8800, equiv: 8801, le: 8804, ge: 8805,
    loz: 9674, spades: 9824, clubs: 9827, hearts: 9829, diams: 9830,
  };
  for (const [name, code] of Object.entries(single)) table[name] = String.fromCodePoint(code);
  return table;
})();

/** @param {string} text */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** @param {string} text */
export function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const BLOCK_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'li', 'blockquote', 'pre', 'tr',
  'section', 'article', 'header', 'footer', 'main', 'aside', 'figure', 'figcaption', 'dt', 'dd', 'address', 'caption',
]);
/** Blocks that may contain another block of the same kind. */
const NESTABLE_BLOCKS = new Set(['div', 'blockquote', 'section', 'article', 'li', 'figure', 'main', 'aside', 'header', 'footer']);
const SKIPPED_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'svg', 'iframe', 'object']);
const VOID_TAGS = new Set(['img', 'hr', 'input', 'meta', 'link', 'wbr', 'col', 'source', 'area', 'base', 'embed', 'param', 'track']);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>|([^<]+)|</g;

/**
 * @param {string} attributes raw attribute text of a tag
 * @param {string} name
 * @returns {string | null}
 */
function attribute(attributes, name) {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attributes);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : null;
}

/**
 * @typedef {{ bold: boolean, italic: boolean, underline: boolean, pre: boolean }} Format
 *   `pre`: white space is significant (CSS `white-space: pre*`, or inside <pre>)
 */

/**
 * @param {string | null} style inline CSS
 * @param {Format} inherited
 * @returns {Format}
 */
function applyStyle(style, inherited) {
  const next = { ...inherited };
  if (!style) return next;
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim().toLowerCase();
    if (property === 'font-weight') next.bold = value === 'bold' || value === 'bolder' || Number(value) >= 600;
    else if (property === 'font-style') next.italic = value === 'italic' || value === 'oblique';
    else if (property === 'text-decoration' || property === 'text-decoration-line') {
      if (value.includes('underline')) next.underline = true;
      else if (value.startsWith('none')) next.underline = false;
    } else if (property === 'white-space') next.pre = /^(pre|break-spaces)/.test(value);
  }
  return next;
}

/** A link target worth showing next to its text. */
const isWebLink = (href) => /^(https?:|mailto:)/i.test(href || '');
const bareLink = (value) => value.trim().toLowerCase().replace(/^(https?:\/\/|mailto:)/, '').replace(/\/$/, '');

/**
 * Parse HTML into blocks: Google Takeout's note markup, or any ordinary page.
 *
 * What Keep cannot show is turned into readable text rather than dropped:
 * list items get a bullet or their number, table cells are separated by
 * bars, check boxes become ☐ / ☑, and a link keeps its address.
 *
 * @param {string} html
 * @param {{ images?: string[] }} [collect] `images` receives the `src` of every <img>, in order
 * @returns {Block[]}
 */
export function parseHtml(html, { images } = {}) {
  /** @typedef {Run & { pre?: boolean, marker?: boolean, br?: boolean }} Piece */
  /** @type {Block[]} */
  const blocks = [];
  /** @type {{ type: 'p' | 'h1' | 'h2', dir: 'ltr' | 'rtl', dirKnown: boolean, implicit: boolean, item: boolean, runs: Piece[] } | null} */
  let block = null;
  /** @type {{ tag: string, format: Format, href?: string | null, at?: number, in?: object | null }[]} */
  const stack = [];
  /** @type {{ ordered: boolean, index: number }[]} */
  const lists = [];
  /** @type {Format} */
  const plain = { bold: false, italic: false, underline: false, pre: false };
  let skipping = '';
  const format = () => (stack.length ? stack[stack.length - 1].format : plain);
  const written = () => (block ? block.runs.reduce((sum, run) => sum + run.text.length, 0) : 0);

  const close = () => {
    if (!block) return;
    const runs = block.runs;
    block.runs = [];
    const finished = block;
    block = null;
    // In ordinary (not preformatted) text a block does not end with a line
    // break or a space.
    for (;;) {
      const last = runs[runs.length - 1];
      if (!last || last.marker) break;
      if (last.br && runs.some((run) => !run.br && !run.pre)) runs.pop();
      else if (!last.pre && last.text.endsWith(' ')) {
        last.text = last.text.replace(/ +$/, '');
        if (last.text === '') runs.pop();
      } else break;
    }
    const merged = mergeRuns(runs);
    if (merged.length === 0 || runs.every((run) => run.marker)) return; // an empty element is not a line
    if (merged.every((run) => /^\n+$/.test(run.text))) {
      blocks.push({ type: 'blank' }); // <p><br></p>
      return;
    }
    const dir = finished.dirKnown ? finished.dir : direction(merged.map((run) => run.text).join(''));
    blocks.push({ type: finished.type, dir, runs: merged });
  };

  /**
   * @param {'p' | 'h1' | 'h2'} type
   * @param {'ltr' | 'rtl' | null} dir
   * @param {{ implicit?: boolean, item?: boolean }} [kind]
   */
  const open = (type, dir, { implicit = false, item = false } = {}) => {
    // A paragraph directly inside a list item continues the item's own line.
    if (!item && block && block.item && block.runs.every((run) => run.marker)) {
      if (type !== 'p') block.type = type;
      return;
    }
    close();
    block = { type, dir: dir || 'ltr', dirKnown: !!dir, implicit, item, runs: [] };
  };

  /**
   * @param {string} raw
   * @param {{ pre?: boolean, marker?: boolean, br?: boolean }} [as]
   */
  const addText = (raw, { pre = format().pre, marker = false, br = false } = {}) => {
    let text = raw;
    if (!pre) {
      text = text.replace(/[ \t\r\n\f]+/g, ' ');
      const last = block && block.runs[block.runs.length - 1];
      if (!last || /[ \n]$/.test(last.text)) text = text.replace(/^ /, '');
      if (text === '') return;
    }
    if (!block) {
      if (text.trim() === '') return; // white space between blocks
      open('p', null, { implicit: true });
    }
    const f = format();
    /** @type {any} */ (block).runs.push({ text, bold: f.bold, italic: f.italic, underline: f.underline, pre, marker, br });
  };

  TOKEN.lastIndex = 0;
  for (let match; (match = TOKEN.exec(html)); ) {
    const [whole, closing, rawName, attributes, text] = match;
    if (skipping) {
      if (closing && rawName && rawName.toLowerCase() === skipping) skipping = '';
      continue;
    }
    if (text !== undefined) {
      addText(decodeEntities(text));
      continue;
    }
    if (!rawName) {
      if (whole === '<') addText('<');
      continue; // comment
    }
    const name = rawName.toLowerCase();
    const selfClosed = /\/\s*$/.test(attributes);

    if (name === 'br') {
      if (block && !block.implicit) addText('\n', { pre: true, br: true });
      else if (block) close();
      else blocks.push({ type: 'blank' });
      continue;
    }
    if (SKIPPED_TAGS.has(name)) {
      if (!closing && !selfClosed) skipping = name;
      continue;
    }
    if (name === 'ul' || name === 'ol') {
      close();
      if (closing) lists.pop();
      else lists.push({ ordered: name === 'ol', index: 0 });
      continue;
    }
    if (BLOCK_TAGS.has(name)) {
      // Whatever formatting was opened inside this element ends with it. The
      // same goes for a paragraph-like element that was never closed.
      if (closing || !NESTABLE_BLOCKS.has(name)) {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].tag === name) {
            stack.length = i;
            break;
          }
        }
      }
      if (closing) {
        close();
        continue;
      }
      const dirValue = (attribute(attributes, 'dir') || '').toLowerCase();
      const dir = dirValue === 'rtl' || dirValue === 'ltr' ? dirValue : null;
      // A block can carry formatting of its own, e.g. `white-space: pre-wrap`.
      const own = applyStyle(attribute(attributes, 'style'), format());
      if (name === 'pre') own.pre = true;
      if (name === 'li') {
        const list = lists[lists.length - 1];
        open('p', dir, { item: true });
        addText(`${'  '.repeat(Math.max(0, lists.length - 1))}${list && list.ordered ? `${++list.index}. ` : '• '}`, { pre: true, marker: true });
      } else {
        open(name === 'h1' ? 'h1' : /^h[2-6]$/.test(name) ? 'h2' : 'p', dir);
      }
      if (!selfClosed) stack.push({ tag: name, format: own });
      continue;
    }
    if (name === 'td' || name === 'th') {
      if (!closing && block && block.runs.length) addText(' | ', { pre: true });
      continue;
    }
    if (name === 'hr') {
      close();
      blocks.push({ type: 'p', dir: 'ltr', runs: [{ text: '———', bold: false, italic: false, underline: false }] });
      continue;
    }
    if (name === 'img') {
      const src = attribute(attributes, 'src');
      if (src && images) images.push(src);
      continue;
    }
    if (name === 'input') {
      if ((attribute(attributes, 'type') || '').toLowerCase() === 'checkbox') addText(/(^|\s)checked(\s|=|$)/i.test(attributes) ? '☑ ' : '☐ ', { pre: true });
      continue;
    }
    if (VOID_TAGS.has(name)) continue;

    // Inline element: remember the formatting it carries until it closes.
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag !== name) continue;
        const entry = stack[i];
        stack.length = i;
        if (name === 'a' && isWebLink(entry.href) && block && entry.in === block) {
          const shown = block.runs.map((run) => run.text).join('').slice(entry.at);
          const href = /** @type {string} */ (entry.href);
          if (shown.trim() === '') addText(href, { pre: true });
          else if (bareLink(shown) !== bareLink(href)) addText(` (${href})`, { pre: true });
        }
        break;
      }
      continue;
    }
    if (selfClosed) continue;
    const next = applyStyle(attribute(attributes, 'style'), format());
    if (name === 'b' || name === 'strong') next.bold = true;
    else if (name === 'i' || name === 'em') next.italic = true;
    else if (name === 'u' || name === 'ins') next.underline = true;
    else if (name === 'textarea') next.pre = true;
    if (name === 'a') {
      if (!block) open('p', null, { implicit: true });
      stack.push({ tag: name, format: next, href: attribute(attributes, 'href'), at: written(), in: block });
    } else {
      stack.push({ tag: name, format: next });
    }
  }
  close();
  return blocks;
}

/**
 * Join neighbouring runs that share the same formatting and drop empty ones.
 * @param {Run[]} runs
 * @returns {Run[]}
 */
export function mergeRuns(runs) {
  /** @type {Run[]} */
  const out = [];
  for (const run of runs) {
    if (run.text === '') continue;
    const last = out[out.length - 1];
    if (last && !!last.bold === !!run.bold && !!last.italic === !!run.italic && !!last.underline === !!run.underline) last.text += run.text;
    else out.push({ text: run.text, bold: !!run.bold, italic: !!run.italic, underline: !!run.underline });
  }
  return out;
}

/**
 * @param {Block[]} blocks
 * @returns {string} the plain text of the blocks, one line per block
 */
export function blocksToText(blocks) {
  return blocks.map((block) => (block.type === 'blank' ? '' : block.runs.map((run) => run.text).join(''))).join('\n');
}

/**
 * Plain text as blocks, one per line.
 * @param {string} text
 * @returns {Block[]}
 */
export function textToBlocks(text) {
  return text.split('\n').map((line) => (line === '' ? { type: 'blank' } : { type: 'p', dir: direction(line), runs: [{ text: line }] }));
}

/** @param {Block[] | null | undefined} blocks */
export function hasFormatting(blocks) {
  return !!blocks && blocks.some((block) => block.type !== 'blank' && (block.type !== 'p' || block.runs.some((run) => run.bold || run.italic || run.underline)));
}

const BLOCK_STYLE = 'line-height:1.38;margin-top:0.0pt;margin-bottom:0.0pt;';

/** @param {Run} run */
function runToHtml(run) {
  const style =
    `font-weight:${run.bold ? 700 : 400};font-style:${run.italic ? 'italic' : 'normal'};` +
    `text-decoration:${run.underline ? 'underline' : 'none'};white-space:pre;white-space:pre-wrap;`;
  const span = (inner) => `<span style="${style}">${inner}</span>`;
  return run.text
    .split('\n')
    .map((part) => (part === '' ? '' : span(escapeHtml(part))))
    .join(span('<br />'));
}

/**
 * HTML in the dialect Google Keep's editor understands on paste. Every block
 * carries an explicit direction: without one, Keep lets a heading's style
 * bleed into the paragraphs before it.
 * @param {Block[]} blocks
 */
export function blocksToHtml(blocks) {
  return blocks
    .map((block) => {
      if (block.type === 'blank') return '<br />';
      const align = block.dir === 'rtl' ? 'text-align: right;' : '';
      return `<${block.type} dir="${block.dir}" style="${BLOCK_STYLE}${align}">${block.runs.map(runToHtml).join('')}</${block.type}>`;
    })
    .join('');
}
