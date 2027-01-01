// @ts-check
/**
 * HTML files.
 *
 * Two kinds are understood:
 *  - the page Google Takeout writes for every Keep note, next to its JSON
 *    file. Reading it means an export still works when only the `.html`
 *    files are at hand;
 *  - any other HTML document - a saved web page, a note exported by another
 *    app - which becomes one note.
 */
import { COLORS, makeNote } from '../model.js';
import { blocksToText, decodeEntities, hasFormatting, parseHtml } from '../richtext.js';
import { titleFromPath } from './plaintext.js';
import { attachmentNameCandidates, FORMAT as TAKEOUT } from './takeout.js';

export const FORMAT = 'html';

/** A web page can reference dozens of images; a note takes the first few. */
const IMAGES_PER_PAGE = 10;

/** @typedef {import('../model.js').Attachment} Attachment */

const stripTags = (html) => html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
const squash = (text) => text.replace(/[\s\u00a0]+/g, ' ').trim();

/**
 * The inside of the first `<div class="name …">`, matched to its own closing tag.
 * @param {string} html
 * @param {string} className
 * @returns {{ inner: string, tag: string, end: number } | null}
 */
function section(html, className) {
  const opening = new RegExp(`<div class="${className}(?:\\s[^"]*)?"[^>]*>`).exec(html);
  if (!opening) return null;
  const start = opening.index + opening[0].length;
  const tags = /<(\/?)div\b[^>]*>/g;
  tags.lastIndex = start;
  let depth = 1;
  for (let tag; (tag = tags.exec(html)); ) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return { inner: html.slice(start, tag.index), tag: opening[0], end: tags.lastIndex };
  }
  return { inner: html.slice(start), tag: opening[0], end: html.length };
}

/**
 * An image written into the page itself (`src="data:image/png;base64,…"`).
 * @param {string} source
 * @param {number} index
 * @returns {Attachment | null}
 */
export function embeddedImage(source, index) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(source);
  if (!match) return null;
  const type = match[1].toLowerCase();
  const data = match[2].replace(/\s+/g, '');
  const extension = type === 'image/jpeg' ? 'jpg' : type.split('/')[1].replace(/\+.*/, '');
  return {
    name: `image-${index + 1}.${extension}`,
    type,
    size: Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0),
    read: async () => {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type });
    },
  };
}

const sources = (html) => Array.from(html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi), (m) => decodeEntities(m[1] ?? m[2] ?? ''));

const decodePath = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Is this one of the per-note pages of a Google Takeout export of Keep? */
export function isTakeoutHtml(html) {
  return /<div class="note(?:\s[^"]*)?">/.test(html) && html.includes('<div class="heading">') && html.includes('<div class="content">');
}

/**
 * @param {string} html
 * @param {{ path: string, resolve?: (name: string) => Attachment | null }} context
 *   `resolve` finds a file next to the page by name
 * @returns {import('../model.js').Note}
 */
export function parseTakeoutHtml(html, { path, resolve }) {
  const note = section(html, 'note');
  const body = note ? note.inner : html;
  const colour = (/class="note\s+([A-Z_]+)"/.exec(note ? note.tag : '') || [])[1];

  const heading = section(body, 'heading');
  const icons = heading ? section(heading.inner, 'meta-icons') : null;
  const flags = icons ? icons.inner : '';
  // "Jan 5, 2024, 9:41:07 PM", with a narrow no-break space before AM/PM.
  const when = heading ? squash(decodeEntities(stripTags(heading.inner.slice(icons ? icons.end : 0))).replace(/\u202f/g, ' ')) : '';
  const created = when ? Date.parse(when) : NaN;

  const titleSection = section(body, 'title');
  const content = section(body, 'content');
  const contentHtml = content ? content.inner : '';

  /** @type {{ text: string, checked: boolean }[] | null} */
  let items = null;
  let text = '';
  let blocks = null;
  if (/<li class="listitem/.test(contentHtml)) {
    items = Array.from(contentHtml.matchAll(/<li class="listitem[^"]*">\s*<span class="bullet">([\s\S]*?)<\/span>\s*<div class="text">([\s\S]*?)<\/div>\s*<\/li>/g), (m) => ({
      text: blocksToText(parseHtml(m[2])),
      checked: /[\u2611\u2612\u2713\u2714]/.test(decodeEntities(m[1])),
    }));
  } else {
    const parsed = parseHtml(contentHtml);
    text = blocksToText(parsed);
    if (hasFormatting(parsed)) blocks = parsed;
  }

  /** @type {Attachment[]} */
  const attachments = [];
  /** @type {string[]} */
  const missing = [];
  const attached = section(body, 'attachments');
  sources(attached ? attached.inner : '').forEach((source, index) => {
    const embedded = embeddedImage(source, index);
    if (embedded) return void attachments.push(embedded);
    if (/^(https?:|data:)/i.test(source)) return;
    const name = decodePath(source);
    const found = attachmentNameCandidates(name).map((candidate) => (resolve ? resolve(candidate) : null)).find(Boolean);
    if (found) attachments.push(found);
    else missing.push(name);
  });

  return makeNote({
    title: titleSection ? decodeEntities(stripTags(titleSection.inner)).trim() : '',
    text,
    blocks,
    items,
    labels: Array.from(body.matchAll(/<span class="label-name">([\s\S]*?)<\/span>/g), (m) => decodeEntities(stripTags(m[1]))),
    color: colour && /** @type {readonly string[]} */ (COLORS).includes(colour) ? colour : 'DEFAULT',
    pinned: /class="pinned"/.test(flags),
    archived: /class="archived"/.test(flags),
    trashed: /class="trashed"/.test(flags),
    created: Number.isNaN(created) ? null : created,
    edited: Number.isNaN(created) ? null : created,
    attachments,
    missing,
    source: path,
    format: TAKEOUT,
  });
}

/**
 * Any other HTML document, as one note.
 * @param {string} html
 * @param {{ path: string, modified?: number | null, resolve?: (target: string) => Attachment | null }} context
 *   `resolve` finds an image the page refers to among the chosen files
 * @returns {import('../model.js').Note}
 */
export function parseHtmlFile(html, { path, modified = null, resolve }) {
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const bodyTag = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html) || /<body[^>]*>([\s\S]*)$/i.exec(html);
  /** @type {string[]} */
  const images = [];
  let blocks = tidy(parseHtml(bodyTag ? bodyTag[1] : html, { images }));

  let title = titleTag ? squash(decodeEntities(stripTags(titleTag[1]))) : '';
  const first = blocks[0];
  if (first && first.type === 'h1') {
    const heading = squash(first.runs.map((run) => run.text).join(''));
    // A page usually repeats its title as the first heading; say it once.
    if (!title || title.toLowerCase().startsWith(heading.toLowerCase()) || heading.toLowerCase().startsWith(title.toLowerCase())) {
      title = title || heading;
      blocks = tidy(blocks.slice(1));
    }
  }

  /** @type {Attachment[]} */
  const attachments = [];
  for (const [index, source] of images.entries()) {
    if (attachments.length === IMAGES_PER_PAGE) break;
    const found = embeddedImage(source, index) || (/^(https?:|data:|\/\/)/i.test(source) || !resolve ? null : resolve(decodePath(source.replace(/[?#].*$/, ''))));
    if (found && !attachments.some((a) => a.name === found.name && a.size === found.size)) attachments.push(found);
  }

  return makeNote({
    title: title || titleFromPath(path),
    text: blocksToText(blocks),
    blocks: hasFormatting(blocks) ? blocks : null,
    created: modified,
    attachments,
    source: path,
    format: FORMAT,
  });
}

/**
 * Pages are full of spacing: drop blank lines at both ends and never keep
 * more than one in a row.
 * @param {import('../richtext.js').Block[]} blocks
 */
function tidy(blocks) {
  /** @type {import('../richtext.js').Block[]} */
  const out = [];
  for (const block of blocks) {
    if (block.type === 'blank' && (out.length === 0 || out[out.length - 1].type === 'blank')) continue;
    out.push(block);
  }
  while (out.length && out[out.length - 1].type === 'blank') out.pop();
  return out;
}
