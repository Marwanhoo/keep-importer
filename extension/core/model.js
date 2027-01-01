// @ts-check
/**
 * The note model every importer produces and the rest of the extension consumes.
 */

/**
 * @typedef {Object} ListItem
 * @property {string} text
 * @property {boolean} checked
 */

/**
 * @typedef {Object} Attachment
 * @property {string} name   file name shown in reports
 * @property {string} type   MIME type
 * @property {number} size   bytes (0 when unknown)
 * @property {() => Promise<Blob>} read  loads the bytes on demand
 */

/**
 * @typedef {Object} Note
 * @property {string} key            stable identity, used to avoid importing a note twice
 * @property {string} title
 * @property {string} text           plain-text body ('' for checklists)
 * @property {import('./richtext.js').Block[] | null} blocks  formatted body, when the source has formatting
 * @property {ListItem[] | null} items  checklist items, or null for a text note
 * @property {string[]} labels
 * @property {string} color          one of COLORS
 * @property {boolean} pinned
 * @property {boolean} archived
 * @property {boolean} trashed
 * @property {number | null} created  epoch milliseconds
 * @property {number | null} edited   epoch milliseconds
 * @property {Attachment[]} attachments
 * @property {string[]} missing      attachments the source mentions but does not contain
 * @property {string} source         path of the file the note came from
 * @property {string} format         id of the importer that produced it
 */

/** Google Keep's colour ids, as used in Takeout exports. */
export const COLORS = /** @type {const} */ ([
  'DEFAULT',
  'RED',
  'ORANGE',
  'YELLOW',
  'GREEN',
  'TEAL',
  'BLUE',
  'CERULEAN',
  'PURPLE',
  'PINK',
  'BROWN',
  'GRAY',
]);

/** Friendly names people use for colours, mapped to Keep's ids. */
const COLOR_ALIASES = {
  white: 'DEFAULT',
  none: 'DEFAULT',
  coral: 'RED',
  peach: 'ORANGE',
  sand: 'YELLOW',
  mint: 'GREEN',
  sage: 'TEAL',
  fog: 'BLUE',
  storm: 'CERULEAN',
  darkblue: 'CERULEAN',
  dusk: 'PURPLE',
  blossom: 'PINK',
  clay: 'BROWN',
  chalk: 'GRAY',
  grey: 'GRAY',
};

/** Limits enforced by Google Keep itself. */
export const KEEP_LIMITS = Object.freeze({
  title: 999,
  text: 19999,
  labelName: 50,
  labelsPerNote: 50,
  imageBytes: 10 * 1024 * 1024,
});

/** Image types Google Keep accepts. */
export const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * A fast, well-distributed 53-bit string hash (cyrb53), rendered in base 36.
 * @param {string} text
 * @param {number} [seed]
 */
export function hash(text, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * @param {unknown} value
 * @returns {string} a Keep colour id ('DEFAULT' when unrecognised)
 */
export function normalizeColor(value) {
  if (typeof value !== 'string') return 'DEFAULT';
  const upper = value.trim().toUpperCase();
  if (/** @type {readonly string[]} */ (COLORS).includes(upper)) return upper;
  return COLOR_ALIASES[value.trim().toLowerCase().replace(/[\s_-]+/g, '')] || 'DEFAULT';
}

/** Line endings as Keep stores them, without characters it cannot hold. */
export function cleanText(value) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u2028\u2029]/g, (ch) => (ch === '\u000b' || ch === '\u2028' || ch === '\u2029' ? '\n' : ''));
}

/**
 * @param {unknown} value
 * @returns {string[]} trimmed, de-duplicated (case-insensitively) label names
 */
export function cleanLabels(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;\n]/) : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const name = item.replace(/\s+/g, ' ').trim().replace(/^#/, '').slice(0, KEEP_LIMITS.labelName);
    const id = name.toLowerCase();
    if (!name || seen.has(id)) continue;
    seen.add(id);
    out.push(name);
    if (out.length === KEEP_LIMITS.labelsPerNote) break;
  }
  return out;
}

/**
 * @param {unknown} value a Date, epoch milliseconds, or a date string
 * @returns {number | null}
 */
export function toTimestamp(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    if (/^\d{9,}$/.test(value.trim())) {
      // A bare number: seconds, milliseconds or microseconds since the epoch.
      const n = Number(value.trim());
      return n > 1e14 ? Math.round(n / 1000) : n > 1e11 ? n : n * 1000;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Build a Note, filling in defaults and normalising every field.
 * @param {Partial<Note> & { source: string, format: string }} fields
 * @returns {Note}
 */
export function makeNote(fields) {
  const title = cleanText(fields.title).replace(/^\s+|\s+$/g, '');
  const items = Array.isArray(fields.items)
    ? fields.items.map((item) => ({ text: cleanText(item && item.text), checked: !!(item && item.checked) }))
    : null;
  const text = items ? '' : cleanText(fields.text);
  const note = {
    key: '',
    title,
    text,
    blocks: items ? null : fields.blocks || null,
    items: items && items.length ? items : null,
    labels: cleanLabels(fields.labels),
    color: normalizeColor(fields.color),
    pinned: !!fields.pinned,
    archived: !!fields.archived,
    trashed: !!fields.trashed,
    created: toTimestamp(fields.created),
    edited: toTimestamp(fields.edited),
    attachments: fields.attachments || [],
    missing: fields.missing || [],
    source: fields.source,
    format: fields.format,
  };
  const content = note.items ? note.items.map((item) => `${item.checked ? 'x' : '-'}${item.text}`).join('\n') : note.text;
  note.key = fields.key || `${note.format}:${note.created ?? ''}:${hash(`${note.title}\n${content}\n${note.attachments.map((a) => a.name).join('|')}`)}`;
  return note;
}

/** @param {Note} note */
export function hasContent(note) {
  return note.title !== '' || note.text !== '' || !!note.items || note.attachments.length > 0;
}

/** A short human label for a note, for progress lines and reports. */
export function describeNote(note) {
  const firstLine = (note.title || note.text || (note.items && note.items[0] && note.items[0].text) || '').split('\n')[0].trim();
  if (firstLine) return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
  return note.attachments.length ? note.attachments[0].name : note.source.split('/').pop() || '';
}
