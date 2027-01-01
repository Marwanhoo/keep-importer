// @ts-check
/**
 * Turns whatever the person hands over - a folder, loose files, ZIP archives,
 * or a drag-and-drop - into one flat list of files with paths.
 */
import { looksLikeZip, readZip } from './zip.js';

/**
 * @typedef {Object} SourceFile
 * @property {string} path  path with `/` separators, relative to what was picked
 * @property {string} name  last path segment
 * @property {string} dir   everything before the name ('' at the top level)
 * @property {number} size  bytes
 * @property {number | null} modified  last-modified time, epoch milliseconds
 * @property {(type?: string) => Promise<Blob>} read
 */

const TYPES_BY_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  '3gp': 'audio/3gpp',
  amr: 'audio/amr',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
};

/** @param {string} name */
export function extension(name) {
  const match = /\.([^./\\]+)$/.exec(name);
  return match ? match[1].toLowerCase() : '';
}

/** @param {string} name */
export function typeFromName(name) {
  return TYPES_BY_EXTENSION[extension(name)] || '';
}

/**
 * @param {string} path
 * @param {number} size
 * @param {(type?: string) => Promise<Blob>} read
 * @param {number | null} [modified]
 * @returns {SourceFile}
 */
export function sourceFile(path, size, read, modified = null) {
  const clean = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = clean.lastIndexOf('/');
  return { path: clean, name: clean.slice(slash + 1), dir: slash < 0 ? '' : clean.slice(0, slash), size, modified, read };
}

/**
 * Files from an `<input type="file">` (with or without `webkitdirectory`).
 * @param {Iterable<File>} files
 * @returns {SourceFile[]}
 */
export function fromFiles(files) {
  return Array.from(files, (file) => {
    const path = /** @type {any} */ (file).webkitRelativePath || /** @type {any} */ (file).relativePath || file.name;
    const read = async (type) => (type && type !== file.type ? file.slice(0, file.size, type) : file);
    return sourceFile(path, file.size, read, file.lastModified || null);
  });
}

/**
 * Files from a drag-and-drop, descending into dropped folders.
 * Call this synchronously inside the `drop` handler: the browser only exposes
 * the dropped entries while the event is being dispatched.
 * @param {DataTransfer} transfer
 * @returns {Promise<SourceFile[]>}
 */
export function fromDataTransfer(transfer) {
  const roots = [];
  const loose = [];
  for (const item of Array.from(transfer.items || [])) {
    if (item.kind !== 'file') continue;
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
    if (entry) roots.push(entry);
    else {
      const file = item.getAsFile();
      if (file) loose.push(file);
    }
  }

  /** @returns {Promise<File[]>} */
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      Object.defineProperty(file, 'relativePath', { value: entry.fullPath.replace(/^\//, '') });
      return [file];
    }
    const reader = entry.createReader();
    const children = [];
    // readEntries hands out the directory in batches; an empty batch ends it.
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      children.push(...batch);
    }
    const nested = await Promise.all(children.map(walk));
    return nested.flat();
  };

  return Promise.all(roots.map(walk)).then((groups) => fromFiles([...groups.flat(), ...loose]));
}

/**
 * Replace every ZIP archive in the list with the files it contains.
 * @param {SourceFile[]} files
 * @param {{ onArchive?: (name: string) => void }} [options]
 * @returns {Promise<{ files: SourceFile[], problems: { path: string, reason: string }[] }>}
 */
export async function expandArchives(files, { onArchive } = {}) {
  /** @type {SourceFile[]} */
  const out = [];
  /** @type {{ path: string, reason: string }[]} */
  const problems = [];
  const seen = new Set();
  const add = (file) => {
    if (seen.has(file.path)) return;
    seen.add(file.path);
    out.push(file);
  };

  for (const file of files) {
    const ext = extension(file.name);
    if (ext === 'tgz' || /\.tar(\.gz)?$/i.test(file.name)) {
      problems.push({ path: file.path, reason: 'tgz' });
      continue;
    }
    if (ext !== 'zip') {
      add(file);
      continue;
    }
    onArchive?.(file.name);
    try {
      const archive = await file.read();
      if (!(await looksLikeZip(archive))) throw Object.assign(new Error('not a zip'), { code: 'not-zip' });
      for (const entry of await readZip(archive)) {
        if (entry.isDirectory) continue;
        if (entry.encrypted) {
          problems.push({ path: `${file.name}/${entry.name}`, reason: 'encrypted' });
          continue;
        }
        const modified = entry.lastModified.getTime();
        add(sourceFile(entry.name, entry.size, (type) => entry.blob({ type: type || typeFromName(entry.name) }), Number.isNaN(modified) ? null : modified));
      }
    } catch (error) {
      problems.push({ path: file.path, reason: /** @type {any} */ (error).code || 'unreadable' });
    }
  }
  return { files: out, problems };
}
