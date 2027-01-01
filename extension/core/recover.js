// @ts-check
/**
 * Working out what survived when Google Keep's page went away mid-import.
 *
 * Keep uploads notes in the order they were created, so the notes that made
 * it are always the oldest ones of those still waiting for confirmation. And
 * Keep lists new notes above everything older. After a reload the top of the
 * list therefore consists of exactly the survivors (Keep may shuffle notes
 * that were created within moments of each other, so their order among
 * themselves is not relied on). Requiring the whole group to be there, rather
 * than looking for single notes, keeps a look-alike note elsewhere in the
 * list from being mistaken for a survivor.
 */

/** @typedef {import('./plan.js').Job} Job */

/**
 * @typedef {Object} Card  a note as it appears in Keep's list
 * @property {string} title
 * @property {string} text   body text ('' for a checklist)
 * @property {boolean} list
 * @property {boolean} pinned
 */

/** Keep shows only the beginning of a long note in the list. */
const PREVIEW = 120;

const squash = (value) => String(value || '').replace(/[\s\u00a0]+/g, ' ').trim();

/**
 * Does this card show the note of this job?
 * @param {Job} job
 * @param {Card} card
 */
export function sameNote(job, card) {
  const payload = /** @type {any} */ (job.payload);
  if (squash(payload.title) !== squash(card.title)) return false;
  if (payload.items) return card.list;
  if (card.list) return false;
  const wanted = squash(payload.text);
  const shown = squash(card.text);
  return wanted === shown || (shown.length >= PREVIEW && wanted.startsWith(shown.slice(0, PREVIEW)));
}

/**
 * @param {Job[]} waiting  notes created but not confirmed, oldest first
 * @param {Card[]} cards   the top of Keep's list, newest first
 * @returns {number} how many notes at the start of `waiting` are in Keep
 */
export function countSurvivors(waiting, cards) {
  const unpinned = cards.filter((card) => !card.pinned);
  // Pinned notes are listed separately and archived ones not at all, so they
  // cannot be placed in the sequence; they are covered by their neighbours.
  const placeable = waiting
    .map((job, index) => ({ job, index }))
    .filter(({ job }) => !(/** @type {any} */ (job.payload).pinned) && !(/** @type {any} */ (job.payload).archived));

  for (let count = Math.min(placeable.length, unpinned.length); count >= 1; count--) {
    // Are the top `count` cards exactly the `count` oldest waiting notes?
    const top = unpinned.slice(0, count);
    const complete = placeable.slice(0, count).every(({ job }) => {
      const at = top.findIndex((card) => card && sameNote(job, card));
      if (at < 0) return false;
      top[at] = /** @type {any} */ (null); // each card can stand for one note only
      return true;
    });
    if (complete) return placeable[count - 1].index + 1;
  }
  return 0;
}
