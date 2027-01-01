// @ts-check
/**
 * Turns the notes that were found into the list of jobs that will actually be
 * sent to Google Keep, honouring the person's choices and Keep's limits.
 */
import { IMAGE_TYPES, KEEP_LIMITS, describeNote } from './model.js';
import { blocksToHtml, blocksToText, direction, hasFormatting } from './richtext.js';

/** @typedef {import('./model.js').Note} Note */

/**
 * @typedef {Object} ImportOptions
 * @property {boolean} labels           create and apply labels
 * @property {boolean} colors           keep note colours
 * @property {boolean} pinned           keep notes pinned
 * @property {boolean} images           attach images
 * @property {boolean} formatting       keep bold, italic, underline and headings
 * @property {boolean} includeArchived  import archived notes (they stay archived)
 * @property {boolean} includeTrashed   import notes that were in the bin
 * @property {boolean} skipImported     leave out notes imported in an earlier run
 * @property {boolean} dateFooter       end each note with its original creation date
 * @property {string[] | null} onlyLabels  only notes carrying one of these labels ('' = no label); null = all
 */

/** @type {ImportOptions} */
export const DEFAULT_OPTIONS = Object.freeze({
  labels: true,
  colors: true,
  pinned: true,
  images: true,
  formatting: true,
  includeArchived: true,
  includeTrashed: false,
  skipImported: true,
  dateFooter: false,
  onlyLabels: null,
});

/**
 * @typedef {Object} Notice
 * @property {string} code    e.g. `attachment-unsupported`
 * @property {string} [detail]
 */

/**
 * @typedef {Object} Job
 * @property {string} key        identity of the note (part) for resume
 * @property {string} label      short text shown while importing
 * @property {string} source     file the note came from
 * @property {object} payload    what the page driver receives
 * @property {import('./model.js').Attachment[]} images  in display order
 * @property {Notice[]} notices  things already known to be lost
 */

/**
 * @typedef {Object} Plan
 * @property {Job[]} jobs
 * @property {{ archived: number, trashed: number, imported: number, empty: number, filtered: number }} excluded
 */

/**
 * Cut text into pieces that fit in one Keep note, breaking at line ends
 * where possible.
 * @param {string} text
 * @param {number} limit
 * @returns {string[]}
 */
export function splitText(text, limit = KEEP_LIMITS.text) {
  if (text.length <= limit) return [text];
  /** @type {string[]} */
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    // Never split a surrogate pair.
    if (cut > 0 && cut < rest.length && /[\uD800-\uDBFF]/.test(rest[cut - 1]) && /[\uDC00-\uDFFF]/.test(rest[cut])) cut--;
    parts.push(rest.slice(0, cut).replace(/\s+$/, ''));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * @param {Note} note
 * @param {ImportOptions} options
 * @returns {{ images: import('./model.js').Attachment[], notices: Notice[] }}
 */
function chooseImages(note, options) {
  /** @type {Notice[]} */
  const notices = [];
  /** @type {import('./model.js').Attachment[]} */
  const images = [];
  if (!options.images) return { images, notices };
  for (const attachment of note.attachments) {
    if (!IMAGE_TYPES.includes(attachment.type)) notices.push({ code: 'attachment-unsupported', detail: attachment.name });
    else if (attachment.size > KEEP_LIMITS.imageBytes) notices.push({ code: 'attachment-too-large', detail: attachment.name });
    else images.push(attachment);
  }
  for (const name of note.missing) notices.push({ code: 'attachment-missing', detail: name });
  return { images, notices };
}

/**
 * @param {Note[]} notes        in import order
 * @param {ImportOptions} options
 * @param {{ imported?: Set<string>, dateLabel?: (timestamp: number) => string }} [context]
 * @returns {Plan}
 */
export function planImport(notes, options, { imported = new Set(), dateLabel } = {}) {
  /** @type {Job[]} */
  const jobs = [];
  const excluded = { archived: 0, trashed: 0, imported: 0, empty: 0, filtered: 0 };
  const wanted = options.onlyLabels ? new Set(options.onlyLabels.map((name) => name.toLowerCase())) : null;

  // Identical notes (two rows of a sheet saying the same thing, say) would
  // otherwise share one identity, and saving one would count for both.
  const seen = new Map();
  const unique = (key) => {
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : `${key}~${count}`;
  };

  for (const source of notes) {
    const note = { ...source, key: unique(source.key) };
    if (note.trashed && !options.includeTrashed) {
      excluded.trashed++;
      continue;
    }
    if (note.archived && !options.includeArchived) {
      excluded.archived++;
      continue;
    }
    if (wanted && !(note.labels.length ? note.labels.some((name) => wanted.has(name.toLowerCase())) : wanted.has(''))) {
      excluded.filtered++;
      continue;
    }

    const { images, notices } = chooseImages(note, options);
    const title = note.title.slice(0, KEEP_LIMITS.title);
    if (note.title.length > KEEP_LIMITS.title) notices.push({ code: 'title-truncated' });
    const footer = options.dateFooter && note.created != null && dateLabel ? dateLabel(note.created) : '';
    const common = {
      labels: options.labels ? note.labels : [],
      color: options.colors ? note.color : 'DEFAULT',
      pinned: options.pinned && note.pinned && !note.archived,
      archived: note.archived,
    };

    if (note.items) {
      const multiline = note.items.some((item) => item.text.includes('\n'));
      const payload = {
        ...common,
        title,
        items: note.items,
        itemsHtml: multiline
          ? blocksToHtml(note.items.map((item) => (item.text === '' ? { type: 'blank' } : { type: 'p', dir: direction(item.text), runs: [{ text: item.text }] })))
          : null,
      };
      if (options.skipImported && imported.has(note.key)) excluded.imported++;
      else jobs.push({ key: note.key, label: describeNote(note), source: note.source, payload, images, notices });
      continue;
    }

    let text = note.text;
    let blocks = options.formatting && note.blocks && hasFormatting(note.blocks) ? note.blocks : null;
    if (blocks) text = blocksToText(blocks);
    if (footer && text.length + footer.length + 2 <= KEEP_LIMITS.text) {
      if (blocks) blocks = [...blocks, ...(text ? [/** @type {const} */ ({ type: 'blank' })] : []), { type: 'p', dir: direction(footer), runs: [{ text: footer }] }];
      text = text ? `${text}\n\n${footer}` : footer;
    }

    if (!title && !text && images.length === 0) {
      excluded.empty++;
      continue;
    }

    const parts = splitText(text);
    if (parts.length > 1) {
      blocks = null; // formatting cannot be carried across a split
      notices.push({ code: 'note-split', detail: String(parts.length) });
    }
    parts.forEach((part, index) => {
      const key = parts.length > 1 ? `${note.key}#${index + 1}` : note.key;
      if (options.skipImported && imported.has(key)) {
        excluded.imported++;
        return;
      }
      const suffix = parts.length > 1 ? ` (${index + 1}/${parts.length})` : '';
      jobs.push({
        key,
        label: describeNote(note) + suffix,
        source: note.source,
        payload: {
          ...common,
          title: suffix ? `${title.slice(0, KEEP_LIMITS.title - suffix.length)}${suffix}` : title,
          text: part,
          html: blocks ? blocksToHtml(blocks) : null,
        },
        images: index === 0 ? images : [],
        notices: index === 0 ? notices : [],
      });
    });
  }
  return { jobs, excluded };
}

/**
 * A rough duration for the whole import, in seconds.
 * @param {Job[]} jobs
 * @param {number} pauseMs pause between notes
 */
export function estimateSeconds(jobs, pauseMs) {
  // Measured against Google Keep: about three quarters of a second per note
  // (creating it, plus its share of the regular waits for Keep to save), and
  // three to four seconds for every image to upload.
  const images = jobs.reduce((sum, job) => sum + job.images.length, 0);
  return Math.round(jobs.length * (0.75 + pauseMs / 1000) + images * 3.5);
}
