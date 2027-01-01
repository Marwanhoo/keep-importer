// @ts-check
/**
 * Plain text files: one note per file, titled after the file.
 */
import { makeNote } from '../model.js';

export const FORMAT = 'text';

/** @param {string} path */
export function titleFromPath(path) {
  const name = path.split('/').pop() || '';
  return name.replace(/\.[^.]+$/, '').trim();
}

/**
 * @param {string} content
 * @param {{ path: string, modified?: number | null }} context
 * @returns {import('../model.js').Note}
 */
export function parsePlainText(content, { path, modified = null }) {
  return makeNote({
    title: titleFromPath(path),
    text: content.replace(/^\uFEFF/, '').replace(/\s+$/, ''),
    created: modified,
    source: path,
    format: FORMAT,
  });
}
