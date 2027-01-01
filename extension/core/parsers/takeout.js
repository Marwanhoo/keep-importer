// @ts-check
/**
 * Google Takeout export of Google Keep.
 *
 * Takeout writes every note twice - `Note.html` and `Note.json` - next to the
 * note's attachments and a `Labels.txt`. The JSON file is the complete one and
 * is what this importer reads.
 */
import { makeNote } from '../model.js';
import { blocksToText, hasFormatting, parseHtml } from '../richtext.js';

export const FORMAT = 'takeout';

const NOTE_KEYS = ['textContent', 'listContent', 'title', 'attachments'];
const STATE_KEYS = ['isTrashed', 'isArchived', 'isPinned', 'color', 'createdTimestampUsec', 'userEditedTimestampUsec'];

/**
 * Does this parsed JSON value look like a Keep note from Takeout?
 * @param {unknown} value
 */
export function isTakeoutNote(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return NOTE_KEYS.some((key) => key in record) && STATE_KEYS.filter((key) => key in record).length >= 2;
}

/** Microseconds since the epoch -> milliseconds. */
const fromUsec = (value) => (typeof value === 'number' && value > 0 ? Math.round(value / 1000) : null);

/**
 * Takeout sometimes names an attachment `.jpeg` in the JSON while the file in
 * the archive ends in `.jpg` (and the other way round).
 * @param {string} name
 * @returns {string[]} names to try, most likely first
 */
export function attachmentNameCandidates(name) {
  const candidates = [name];
  if (/\.jpeg$/i.test(name)) candidates.push(name.replace(/\.jpeg$/i, '.jpg'));
  else if (/\.jpg$/i.test(name)) candidates.push(name.replace(/\.jpg$/i, '.jpeg'));
  return candidates;
}

/**
 * @param {Record<string, any>} json parsed Takeout note
 * @param {{ path: string, resolve?: (name: string) => import('../model.js').Attachment | null }} context
 *   `resolve` finds a sibling file of the note by name
 * @returns {import('../model.js').Note}
 */
export function parseTakeoutNote(json, { path, resolve }) {
  const text = typeof json.textContent === 'string' ? json.textContent : '';

  // Formatting is only kept when it can be trusted: the formatted version must
  // say exactly what the plain one says.
  let blocks = null;
  if (typeof json.textContentHtml === 'string' && json.textContentHtml && text) {
    const parsed = parseHtml(json.textContentHtml);
    if (hasFormatting(parsed) && sameText(blocksToText(parsed), text)) blocks = parsed;
  }

  const items = Array.isArray(json.listContent)
    ? json.listContent.map((item) => ({ text: typeof item?.text === 'string' ? item.text : '', checked: item?.isChecked === true }))
    : null;

  /** @type {import('../model.js').Attachment[]} */
  const attachments = [];
  /** @type {string[]} */
  const missing = [];
  for (const entry of Array.isArray(json.attachments) ? json.attachments : []) {
    const name = typeof entry?.filePath === 'string' ? entry.filePath : '';
    if (!name) continue;
    let found = null;
    for (const candidate of attachmentNameCandidates(name)) {
      found = resolve ? resolve(candidate) : null;
      if (found) break;
    }
    if (found) attachments.push({ ...found, type: typeof entry.mimetype === 'string' && entry.mimetype ? entry.mimetype : found.type });
    else missing.push(name);
  }

  const created = fromUsec(json.createdTimestampUsec);
  return makeNote({
    title: typeof json.title === 'string' ? json.title : '',
    text,
    blocks,
    items,
    labels: Array.isArray(json.labels) ? json.labels.map((label) => label?.name) : [],
    color: json.color,
    pinned: json.isPinned === true,
    archived: json.isArchived === true,
    trashed: json.isTrashed === true,
    created,
    edited: fromUsec(json.userEditedTimestampUsec) ?? created,
    attachments,
    missing,
    source: path,
    format: FORMAT,
  });
}

/** Compare texts ignoring the differences Keep itself does not preserve. */
function sameText(a, b) {
  const clean = (s) => s.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
  return clean(a) === clean(b);
}
