// @ts-check
/**
 * Reads a set of files and returns every note found in them, whatever mix of
 * formats they are in.
 *
 * What becomes a note:
 *  - Google Takeout notes (`.json`, or the `.html` pages when the JSON is absent);
 *  - JSON and CSV / TSV files that list notes;
 *  - Markdown, plain-text and HTML files - one note each;
 *  - images that no note refers to - one note each, with the picture attached;
 *  - any other file that turns out to be text, when it was picked directly.
 */
import { IMAGE_TYPES, makeNote } from './model.js';
import { extension, typeFromName } from './sources.js';
import { isTakeoutHtml, parseHtmlFile, parseTakeoutHtml } from './parsers/html.js';
import { parseMarkdown } from './parsers/markdown.js';
import { parsePlainText, titleFromPath } from './parsers/plaintext.js';
import { parseCsv, parseJsonNotes } from './parsers/table.js';
import { isTakeoutNote, parseTakeoutNote, FORMAT as TAKEOUT } from './parsers/takeout.js';

/** @typedef {import('./sources.js').SourceFile} SourceFile */
/** @typedef {import('./model.js').Note} Note */

/**
 * @typedef {Object} Collection
 * @property {Note[]} notes      oldest first
 * @property {{ path: string, reason: string }[]} skipped  files that were not imported, and why
 * @property {Record<string, number>} formats  number of notes per source format
 * @property {number} filesRead
 */

export const IMAGE_FORMAT = 'image';

const JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$|\._[^/]*$)/;
const TEXT_EXTENSIONS = new Set(['txt', 'text']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd']);
const TABLE_EXTENSIONS = new Set(['csv', 'tsv']);
const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
/** Google Takeout's own index page - never a note. */
const TAKEOUT_INDEX = /(^|\/)archive_browser\.html$/i;
/** The list of labels Takeout writes next to the notes. */
const TAKEOUT_LABELS = /^labels\.txt$/i;
/** How Takeout names the attachments of Keep notes: "1699378033776.1234567.jpg". */
const TAKEOUT_BLOB = /^\d{10,}[._-]/;
const MAX_NOTE_FILE_BYTES = 64 * 1024 * 1024;
/** A file of an unknown type is only read to see whether it is text if it is this small. */
const MAX_GUESSED_TEXT_BYTES = 2 * 1024 * 1024;
const PARALLEL_READS = 16;

/**
 * Run `worker` over `items`, a few at a time.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} worker
 */
async function inParallel(items, limit, worker) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await worker(items[index], index);
      }
    }),
  );
}

/**
 * Resolve a path relative to a directory, understanding `./` and `../`.
 * @param {string} dir
 * @param {string} relative
 */
function joinPath(dir, relative) {
  const parts = dir ? dir.split('/') : [];
  for (const part of relative.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/**
 * The text of a file, or null when it is not text (binary data, or not UTF-8).
 * @param {SourceFile} file
 */
async function readAsText(file) {
  const bytes = new Uint8Array(await (await file.read()).arrayBuffer());
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * @param {SourceFile[]} files
 * @param {{ onProgress?: (done: number, total: number) => void }} [options]
 * @returns {Promise<Collection>}
 */
export async function collectNotes(files, { onProgress } = {}) {
  const usable = files.filter((file) => !JUNK.test(file.path));
  /** @type {Map<string, SourceFile>} */
  const byPath = new Map();
  /** @type {Map<string, SourceFile>} */
  const byName = new Map();
  for (const file of usable) {
    byPath.set(file.path.toLowerCase(), file);
    if (!byName.has(file.name.toLowerCase())) byName.set(file.name.toLowerCase(), file);
  }

  /** Files that ended up inside a note, as an attachment. */
  const attached = new Set();
  /** @param {SourceFile} file @returns {import('./model.js').Attachment} */
  const asAttachment = (file) => {
    attached.add(file);
    return { name: file.name, type: typeFromName(file.name), size: file.size, read: () => file.read(typeFromName(file.name)) };
  };
  /** A file next to the note (Takeout keeps attachments beside the note). */
  const sibling = (dir) => (name) => {
    const found = byPath.get(joinPath(dir, name).toLowerCase());
    return found ? asAttachment(found) : null;
  };
  /** An image a document links to: by relative path first, then anywhere by file name. */
  const linked = (dir) => (target) => {
    const found = byPath.get(joinPath(dir, target).toLowerCase()) || byPath.get(target.replace(/^\/+/, '').toLowerCase()) || byName.get((target.split('/').pop() || '').toLowerCase());
    return found && typeFromName(found.name).startsWith('image/') ? asAttachment(found) : null;
  };

  /** @type {Note[]} */
  const notes = [];
  /** @type {{ path: string, reason: string }[]} */
  const skipped = [];
  const skip = (file, reason) => void skipped.push({ path: file.path, reason });
  /** Folders that hold a Google Takeout export. */
  const takeoutDirs = new Set();
  /**
   * Files that belong to a Takeout export without being notes: its list of
   * labels, and attachments that no note refers to any more.
   */
  const companion = (file) => takeoutDirs.has(file.dir) && (TAKEOUT_LABELS.test(file.name) || (typeFromName(file.name) !== '' && TAKEOUT_BLOB.test(file.name)));

  const kind = (file) => {
    const ext = extension(file.name);
    if (ext === 'json') return 'json';
    if (HTML_EXTENSIONS.has(ext)) return 'html';
    if (TEXT_EXTENSIONS.has(ext)) return 'text';
    if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
    if (TABLE_EXTENSIONS.has(ext)) return 'table';
    return '';
  };
  const candidates = usable.filter(kind);
  const total = candidates.length;
  let done = 0;
  /** @type {(file: SourceFile, work: (content: string) => void | Promise<void>) => Promise<void>} */
  const process = async (file, work) => {
    try {
      if (file.size > MAX_NOTE_FILE_BYTES) return skip(file, 'too-large');
      await work(await (await file.read()).text());
    } catch {
      skip(file, 'unreadable');
    } finally {
      onProgress?.(++done, total);
    }
  };

  // Pass 1 - JSON. It also shows which folders are Takeout exports, so that
  // the files that come with an export are not mistaken for notes.
  await inParallel(candidates.filter((file) => kind(file) === 'json'), PARALLEL_READS, (file) =>
    process(file, (content) => {
      let value;
      try {
        value = JSON.parse(content);
      } catch {
        return skip(file, 'invalid-json');
      }
      if (isTakeoutNote(value)) {
        takeoutDirs.add(file.dir);
        notes.push(parseTakeoutNote(value, { path: file.path, resolve: sibling(file.dir) }));
        return;
      }
      const found = parseJsonNotes(value, { path: file.path });
      if (found.length) notes.push(...found);
      // Picked on its own, a JSON file that holds no notes is still wanted: keep it as text.
      else if (file.dir === '' && content.trim() !== '') notes.push(parsePlainText(content, { path: file.path, modified: file.modified }));
      else skip(file, 'no-notes');
    }),
  );

  // Pass 2 - HTML: Takeout's note pages where the JSON is missing, and ordinary documents.
  await inParallel(candidates.filter((file) => kind(file) === 'html'), PARALLEL_READS, (file) => {
    const twin = byPath.has(`${file.path.replace(/\.[^./]+$/, '')}.json`.toLowerCase());
    if (TAKEOUT_INDEX.test(file.path) || (twin && takeoutDirs.has(file.dir))) {
      onProgress?.(++done, total);
      return Promise.resolve();
    }
    return process(file, (content) => {
      if (isTakeoutHtml(content)) {
        takeoutDirs.add(file.dir);
        notes.push(parseTakeoutHtml(content, { path: file.path, resolve: sibling(file.dir) }));
        return;
      }
      const note = parseHtmlFile(content, { path: file.path, modified: file.modified, resolve: linked(file.dir) });
      if (note.text === '' && note.attachments.length === 0) skip(file, 'empty');
      else notes.push(note);
    });
  });

  // Pass 3 - text, Markdown and spreadsheets.
  await inParallel(candidates.filter((file) => !['json', 'html'].includes(kind(file))), PARALLEL_READS, (file) => {
    if (companion(file)) {
      onProgress?.(++done, total);
      return Promise.resolve();
    }
    return process(file, (content) => {
      if (kind(file) === 'table') {
        const result = parseCsv(content, { path: file.path });
        if (result.problem) skip(file, result.problem);
        notes.push(...result.notes);
      } else if (kind(file) === 'markdown') {
        notes.push(parseMarkdown(content, { path: file.path, modified: file.modified, resolve: linked(file.dir) }));
      } else if (content.trim() === '') {
        skip(file, 'empty');
      } else {
        notes.push(parsePlainText(content, { path: file.path, modified: file.modified }));
      }
    });
  });

  // Pass 4 - everything else: pictures become notes, other files are looked
  // at only if they were picked directly, and the rest is reported.
  const others = usable.filter((file) => !kind(file) && !attached.has(file) && !companion(file));
  await inParallel(others, PARALLEL_READS, async (file) => {
    const type = typeFromName(file.name);
    if (IMAGE_TYPES.includes(type)) {
      notes.push(makeNote({ title: titleFromPath(file.path), attachments: [asAttachment(file)], created: file.modified, source: file.path, format: IMAGE_FORMAT }));
    } else if (type.startsWith('image/')) {
      skip(file, 'image-type');
    } else if (type) {
      skip(file, 'unsupported');
    } else if (extension(file.name) === 'enex') {
      skip(file, 'enex');
    } else if (file.dir === '' && file.size > 0 && file.size <= MAX_GUESSED_TEXT_BYTES) {
      try {
        const content = await readAsText(file);
        if (content && content.trim() !== '') notes.push(parsePlainText(content, { path: file.path, modified: file.modified }));
        else skip(file, 'unsupported');
      } catch {
        skip(file, 'unreadable');
      }
    } else {
      skip(file, 'unsupported');
    }
  });

  // Oldest first, so that the newest note ends up on top in Keep, as it was.
  const order = new Map(usable.map((file, index) => [file.path, index]));
  const position = (note) => order.get(note.source.replace(/#\d+$/, '')) ?? 0;
  notes.sort((a, b) => {
    if (a.created != null && b.created != null && a.created !== b.created) return a.created - b.created;
    if ((a.created == null) !== (b.created == null)) return a.created == null ? 1 : -1;
    return position(a) - position(b) || a.source.localeCompare(b.source, undefined, { numeric: true });
  });

  /** @type {Record<string, number>} */
  const formats = {};
  for (const note of notes) formats[note.format] = (formats[note.format] || 0) + 1;
  skipped.sort((a, b) => a.path.localeCompare(b.path));
  return { notes, skipped, formats, filesRead: usable.length };
}

export { TAKEOUT };
