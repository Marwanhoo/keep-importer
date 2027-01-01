// @ts-check
/**
 * Notes kept as records: CSV / TSV spreadsheets and JSON files.
 *
 * These are the "bring anything" formats. Columns and properties are matched
 * by name (case, spaces, dashes and underscores do not matter), so an export
 * from almost any app works after at most renaming a column.
 */
import { makeNote } from '../model.js';

export const CSV_FORMAT = 'csv';
export const JSON_FORMAT = 'json';

/** Accepted names for each note field. */
export const FIELD_NAMES = Object.freeze({
  title: ['title', 'name', 'subject', 'heading'],
  text: ['text', 'content', 'body', 'note', 'notes', 'description', 'textcontent'],
  labels: ['labels', 'label', 'tags', 'tag', 'categories', 'category', 'folder', 'notebook'],
  color: ['color', 'colour'],
  pinned: ['pinned', 'ispinned', 'pin', 'favorite', 'favourite', 'starred'],
  archived: ['archived', 'isarchived', 'archive'],
  trashed: ['trashed', 'istrashed', 'deleted', 'trash'],
  created: ['created', 'createdat', 'creationdate', 'datecreated', 'date', 'createdtimestampusec', 'timestamp'],
  edited: ['edited', 'updated', 'updatedat', 'modified', 'modifiedat', 'lastmodified', 'usereditedtimestampusec'],
  items: ['items', 'checklist', 'list', 'todos', 'listcontent'],
});

const normalizeKey = (key) => String(key).toLowerCase().replace(/[\s_-]+/g, '');
const isTrue = (value) => value === true || value === 1 || /^(true|yes|y|1|x|on)$/i.test(String(value ?? '').trim());

/** @param {unknown} value */
function toTime(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value > 1e14 ? Math.round(value / 1000) : value > 1e11 ? value : value * 1000;
  }
  return /** @type {any} */ (value ?? null);
}

/**
 * @param {Record<string, unknown>} record
 * @returns {Record<keyof typeof FIELD_NAMES, unknown>}
 */
function readFields(record) {
  const byName = new Map(Object.entries(record).map(([key, value]) => [normalizeKey(key), value]));
  const out = /** @type {any} */ ({});
  for (const [field, names] of Object.entries(FIELD_NAMES)) {
    const name = names.find((candidate) => byName.has(candidate) && byName.get(candidate) != null && byName.get(candidate) !== '');
    out[field] = name ? byName.get(name) : undefined;
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {{ text: string, checked: boolean }[] | null}
 */
function toItems(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items = value
    .map((entry) => {
      if (typeof entry === 'string') return { text: entry, checked: false };
      if (!entry || typeof entry !== 'object') return null;
      const fields = new Map(Object.entries(entry).map(([key, v]) => [normalizeKey(key), v]));
      const text = ['text', 'title', 'name', 'content', 'label'].map((k) => fields.get(k)).find((v) => typeof v === 'string');
      const checked = ['checked', 'ischecked', 'done', 'completed', 'iscompleted'].some((k) => isTrue(fields.get(k)));
      return typeof text === 'string' ? { text, checked } : null;
    })
    .filter(Boolean);
  return items.length ? /** @type {any} */ (items) : null;
}

/** @param {unknown} value */
function toLabels(value) {
  if (Array.isArray(value)) return value.map((entry) => (entry && typeof entry === 'object' ? /** @type {any} */ (entry).name ?? /** @type {any} */ (entry).title : entry));
  return /** @type {any} */ (value);
}

/**
 * @param {Record<string, unknown>} record
 * @param {{ path: string, index: number, format: string, defaults?: Partial<import('../model.js').Note> }} context
 * @returns {import('../model.js').Note | null} null when the record holds no note content
 */
export function recordToNote(record, { path, index, format, defaults = {} }) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const f = readFields(record);
  const items = toItems(f.items);
  const title = typeof f.title === 'string' || typeof f.title === 'number' ? String(f.title) : '';
  const text = typeof f.text === 'string' || typeof f.text === 'number' ? String(f.text) : '';
  if (!title && !text && !items) return null;
  return makeNote({
    title,
    text,
    items,
    labels: toLabels(f.labels),
    color: /** @type {any} */ (f.color),
    pinned: isTrue(f.pinned),
    archived: isTrue(f.archived),
    trashed: isTrue(f.trashed),
    created: toTime(f.created),
    edited: toTime(f.edited),
    ...defaults,
    source: `${path}#${index + 1}`,
    format,
  });
}

/* ------------------------------------------------------------------ *
 * CSV / TSV
 * ------------------------------------------------------------------ */

/** @param {string} text */
export function detectDelimiter(text) {
  const firstLine = text.slice(0, 4000).split(/\r?\n/)[0] || '';
  let best = ',';
  let bestCount = 0;
  for (const candidate of [',', ';', '\t', '|']) {
    let count = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === candidate && !quoted) count++;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/**
 * RFC 4180 parser: quoted fields may contain the delimiter, doubled quotes
 * and line breaks.
 * @param {string} text
 * @param {string} [delimiter]
 * @returns {string[][]}
 */
export function parseDelimited(text, delimiter = detectDelimiter(text)) {
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  const source = text.replace(/^\uFEFF/, '');
  const endField = () => {
    row.push(field);
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '' && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
    } else if (ch === delimiter) endField();
    else if (ch === '\n') endRow();
    else if (ch === '\r') {
      if (source[i + 1] === '\n') i++;
      endRow();
    } else field += ch;
  }
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

/**
 * @param {string} content
 * @param {{ path: string }} context
 * @returns {{ notes: import('../model.js').Note[], problem?: string }}
 */
export function parseCsv(content, { path }) {
  const rows = parseDelimited(content);
  if (rows.length < 2) return { notes: [], problem: 'csv-empty' };
  const header = rows[0].map((cell) => cell.trim());
  const known = new Set([...FIELD_NAMES.title, ...FIELD_NAMES.text]);
  if (!header.some((name) => known.has(normalizeKey(name)))) return { notes: [], problem: 'csv-no-columns' };
  /** @type {import('../model.js').Note[]} */
  const notes = [];
  rows.slice(1).forEach((cells, index) => {
    const record = Object.fromEntries(header.map((name, column) => [name, cells[column] ?? '']));
    const note = recordToNote(record, { path, index, format: CSV_FORMAT });
    if (note) notes.push(note);
  });
  return { notes };
}

/* ------------------------------------------------------------------ *
 * JSON
 * ------------------------------------------------------------------ */

/** Simplenote keeps the title as the first line of `content`. */
function fromSimplenote(entry, trashed) {
  const content = typeof entry?.content === 'string' ? entry.content.replace(/\r\n?/g, '\n') : '';
  const newline = content.indexOf('\n');
  return {
    title: newline < 0 ? content : content.slice(0, newline),
    text: newline < 0 ? '' : content.slice(newline + 1).replace(/^\n+/, ''),
    tags: entry?.tags,
    pinned: entry?.pinned,
    created: entry?.creationDate,
    edited: entry?.lastModified,
    trashed,
  };
}

/**
 * @param {unknown} value parsed JSON
 * @param {{ path: string }} context
 * @returns {import('../model.js').Note[]}
 */
export function parseJsonNotes(value, { path }) {
  /** @type {unknown[]} */
  let records = [];
  if (Array.isArray(value)) records = value;
  else if (value && typeof value === 'object') {
    const object = /** @type {Record<string, any>} */ (value);
    if (Array.isArray(object.activeNotes)) {
      records = [...object.activeNotes.map((n) => fromSimplenote(n, false)), ...(Array.isArray(object.trashedNotes) ? object.trashedNotes.map((n) => fromSimplenote(n, true)) : [])];
    } else {
      const holder = ['notes', 'items', 'data', 'entries', 'records'].find((key) => Array.isArray(object[key]));
      records = holder ? object[holder] : [object];
    }
  }
  /** @type {import('../model.js').Note[]} */
  const notes = [];
  records.forEach((record, index) => {
    const note = recordToNote(/** @type {any} */ (record), { path, index, format: JSON_FORMAT });
    if (note) notes.push(note);
  });
  return notes;
}
