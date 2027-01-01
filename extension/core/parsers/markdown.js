// @ts-check
/**
 * Markdown files (Obsidian, Bear, Joplin, Notion exports, plain `.md` notes):
 * one note per file.
 *
 * Google Keep has no Markdown, so the text is converted to what Keep can
 * show: headings, bold, italic and underline stay formatting; lists, quotes
 * and links become readable plain text. A file that is nothing but a task
 * list becomes a real Keep checklist.
 */
import { makeNote } from '../model.js';
import { blocksToText, direction, hasFormatting, mergeRuns } from '../richtext.js';
import { titleFromPath } from './plaintext.js';

export const FORMAT = 'markdown';

/** @typedef {import('../richtext.js').Run} Run */
/** @typedef {import('../richtext.js').Block} Block */

/**
 * Split off a YAML front-matter block and read the handful of simple fields
 * note apps write into it.
 * @param {string} source
 * @returns {{ meta: Record<string, string | string[]>, body: string }}
 */
export function splitFrontMatter(source) {
  const match = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
  if (!match) return { meta: {}, body: source };
  /** @type {Record<string, string | string[]>} */
  const meta = {};
  const unquote = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  let listKey = '';
  for (const line of match[1].split('\n')) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      /** @type {string[]} */ (meta[listKey]).push(unquote(item[1]));
      continue;
    }
    const pair = /^([A-Za-z][\w -]*?)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1].trim().toLowerCase();
    const value = pair[2].trim();
    listKey = '';
    if (value === '') {
      meta[key] = [];
      listKey = key;
    } else if (/^\[.*\]$/.test(value)) {
      meta[key] = value.slice(1, -1).split(',').map(unquote).filter(Boolean);
    } else {
      meta[key] = unquote(value);
    }
  }
  for (const key of Object.keys(meta)) if (Array.isArray(meta[key]) && meta[key].length === 0) delete meta[key];
  return { meta, body: source.slice(match[0].length) };
}

const INLINE = new RegExp(
  [
    '(\\*\\*\\*|___)(?=\\S)(.+?)(?<=\\S)\\1', // 1,2  bold + italic
    '(\\*\\*|__)(?=\\S)(.+?)(?<=\\S)\\3', // 3,4  bold
    '(?<![\\w*])(\\*|_)(?=\\S)(.+?)(?<=\\S)\\5(?![\\w*])', // 5,6  italic
    '`([^`\\n]+)`', // 7    code
    '!\\[\\[([^\\]|]+)(?:\\|[^\\]]*)?\\]\\]', // 8    ![[embed]]
    '!\\[([^\\]]*)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+["\'][^"\']*["\'])?\\s*\\)', // 9,10 image
    '\\[\\[([^\\]|]+)(?:\\|([^\\]]*))?\\]\\]', // 11,12 [[wiki link|alias]]
    '\\[([^\\]]+)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+["\'][^"\']*["\'])?\\s*\\)', // 13,14 link
    '<u>(.+?)</u>', // 15   underline
    '~~(?=\\S)(.+?)(?<=\\S)~~', // 16   strikethrough
    '<((?:https?|mailto):[^>\\s]+)>', // 17   autolink
    '\\\\([\\\\`*_{}\\[\\]()#+\\-.!>~|])', // 18   escaped character
  ].join('|'),
  'g',
);

/**
 * @param {string} text one line of Markdown
 * @param {{ bold?: boolean, italic?: boolean, underline?: boolean }} format inherited formatting
 * @param {string[]} images collects the targets of embedded images
 * @returns {Run[]}
 */
function inline(text, format, images) {
  /** @type {Run[]} */
  const runs = [];
  const push = (value, extra = {}) => value && runs.push({ text: value, ...format, ...extra });
  let last = 0;
  INLINE.lastIndex = 0;
  for (let m; (m = INLINE.exec(text)); ) {
    push(text.slice(last, m.index));
    last = m.index + m[0].length;
    const resume = INLINE.lastIndex;
    if (m[1]) runs.push(...inline(m[2], { ...format, bold: true, italic: true }, images));
    else if (m[3]) runs.push(...inline(m[4], { ...format, bold: true }, images));
    else if (m[5]) runs.push(...inline(m[6], { ...format, italic: true }, images));
    else if (m[7] !== undefined) push(m[7]);
    else if (m[8] !== undefined) images.push(m[8].trim());
    else if (m[10] !== undefined) images.push(m[10]);
    else if (m[11] !== undefined) push((m[12] || m[11]).trim());
    else if (m[13] !== undefined) push(m[13] === m[14] || /^(https?:|mailto:)/.test(m[13]) ? m[14] : `${m[13]} (${m[14]})`);
    else if (m[15] !== undefined) runs.push(...inline(m[15], { ...format, underline: true }, images));
    else if (m[16] !== undefined) runs.push(...inline(m[16], format, images));
    else if (m[17] !== undefined) push(m[17]);
    else if (m[18] !== undefined) push(m[18]);
    INLINE.lastIndex = resume; // the recursive calls above moved it
  }
  push(text.slice(last));
  return runs;
}

/**
 * @param {string} body Markdown without front matter
 * @returns {{ blocks: Block[], tasks: { text: string, checked: boolean }[], onlyTasks: boolean, images: string[] }}
 */
export function parseMarkdownBody(body) {
  const lines = body.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  /** @type {Block[]} */
  const blocks = [];
  /** @type {{ text: string, checked: boolean }[]} */
  const tasks = [];
  /** @type {string[]} */
  const images = [];
  let otherContent = false;
  let fence = '';

  const addBlock = (type, runs) => {
    const merged = mergeRuns(runs);
    if (merged.length === 0) return blocks.push({ type: 'blank' });
    return blocks.push({ type, dir: direction(merged.map((r) => r.text).join('')), runs: merged });
  };
  const addLine = (text, format = {}) => addBlock('p', inline(text, format, images));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');
    const fenceMark = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      if (fenceMark && fenceMark[1] === fence) fence = '';
      else addBlock('p', [{ text: lines[i] }]);
      continue;
    }
    if (fenceMark) {
      fence = fenceMark[1];
      otherContent = true;
      continue;
    }
    if (line.trim() === '') {
      blocks.push({ type: 'blank' });
      continue;
    }

    const task = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
    if (task) {
      const runs = inline(task[3], {}, images);
      tasks.push({ text: runs.map((r) => r.text).join(''), checked: task[2] !== ' ' });
      addBlock('p', [{ text: `${task[1]}${task[2] === ' ' ? '☐' : '☑'} ` }, ...runs]);
      continue;
    }
    otherContent = true;

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      addBlock(heading[1].length === 1 ? 'h1' : 'h2', inline(heading[2], {}, images));
      continue;
    }
    const next = lines[i + 1] || '';
    if (/^=+\s*$/.test(next) || (/^-{2,}\s*$/.test(next) && !/^\s*[-*+>]/.test(line))) {
      addBlock(next[0] === '=' ? 'h1' : 'h2', inline(line.trim(), {}, images));
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      addBlock('p', [{ text: '———' }]);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      addBlock('p', [{ text: `${bullet[1]}• ` }, ...inline(bullet[2], {}, images)]);
      continue;
    }
    const ordered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      addBlock('p', [{ text: `${ordered[1]}${ordered[2]}. ` }, ...inline(ordered[3], {}, images)]);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      addBlock('p', [{ text: '│ ' }, ...inline(quote[1], {}, images)]);
      continue;
    }
    addLine(line);
  }

  // Trim blank lines at both ends and collapse runs of them (Markdown treats
  // any number of blank lines as one paragraph break).
  /** @type {Block[]} */
  const tidy = [];
  for (const block of blocks) {
    if (block.type === 'blank' && (tidy.length === 0 || tidy[tidy.length - 1].type === 'blank')) continue;
    tidy.push(block);
  }
  while (tidy.length && tidy[tidy.length - 1].type === 'blank') tidy.pop();

  return { blocks: tidy, tasks, onlyTasks: tasks.length > 0 && !otherContent, images };
}

const truthy = (value) => /^(true|yes|1|on)$/i.test(String(value ?? '').trim());
const list = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;]/) : []);

/**
 * @param {string} content
 * @param {{ path: string, modified?: number | null, resolve?: (target: string) => import('../model.js').Attachment | null }} context
 * @returns {import('../model.js').Note}
 */
export function parseMarkdown(content, { path, modified = null, resolve }) {
  const { meta, body } = splitFrontMatter(content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  const parsed = parseMarkdownBody(body);
  let { blocks } = parsed;

  let title = typeof meta.title === 'string' ? meta.title : '';
  if (!title && blocks[0] && blocks[0].type === 'h1') {
    title = blocks[0].runs.map((r) => r.text).join('');
    blocks = blocks.slice(1);
    while (blocks.length && blocks[0].type === 'blank') blocks = blocks.slice(1);
  }
  if (!title) title = titleFromPath(path);

  /** @type {import('../model.js').Attachment[]} */
  const attachments = [];
  /** @type {string[]} */
  const missing = [];
  for (const target of parsed.images) {
    if (/^(https?:|data:)/i.test(target)) continue;
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      /* keep the raw target */
    }
    const found = resolve ? resolve(decoded) : null;
    if (found) attachments.push(found);
    else missing.push(decoded);
  }

  return makeNote({
    title,
    text: parsed.onlyTasks ? '' : blocksToText(blocks),
    blocks: parsed.onlyTasks || !hasFormatting(blocks) ? null : blocks,
    items: parsed.onlyTasks ? parsed.tasks : null,
    labels: [...list(meta.tags), ...list(meta.labels), ...list(meta.keywords), ...list(meta.categories), ...list(meta.category)],
    color: typeof meta.color === 'string' ? meta.color : undefined,
    pinned: truthy(meta.pinned) || truthy(meta.favorite) || truthy(meta.starred),
    archived: truthy(meta.archived),
    created: /** @type {any} */ (meta.created || meta.date || meta['created-at'] || meta.created_at || modified),
    edited: /** @type {any} */ (meta.updated || meta.modified || meta['updated-at'] || modified),
    attachments,
    missing,
    source: path,
    format: FORMAT,
  });
}
