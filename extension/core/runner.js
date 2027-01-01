// @ts-check
/**
 * Runs an import: hands jobs to Google Keep one at a time and looks after
 * everything around that - pausing, stopping, retrying, knowing when to give
 * up, and keeping score.
 *
 * It knows nothing about the browser. The page (`keep`) and the clock
 * (`wait`) are passed in, which is what makes the behaviour testable.
 *
 * Saved means saved
 * -----------------
 * Google Keep uploads a note a few seconds after it is closed. If the Keep tab
 * is reloaded or closed before that, the note is gone. The run therefore
 * remembers every note Keep has not yet confirmed, and when it has to
 * reconnect to Keep it asks which of them made it and creates the others
 * again. Nothing is lost silently.
 */

import { countSurvivors } from './recover.js';

/** @typedef {import('./plan.js').Job} Job */

/**
 * @typedef {Object} Keep  the page driver, as seen from here
 * @property {(payload: object) => Promise<{ warnings: { code: string, message?: string }[] }>} create
 * @property {(image: { id: string, name: string, type: string, base64: string }) => Promise<unknown>} stageImage
 * @property {(timeoutMs: number) => Promise<unknown>} waitForSync  resolves when Keep has saved everything, or on timeout
 * @property {(keys: string[]) => Promise<string[]>} confirmed  the keys Keep is known to have saved
 * @property {(limit: number) => Promise<import('./recover.js').Card[]>} [recent]  the newest notes in Keep's list
 * @property {(keys: string[]) => Promise<unknown>} [acknowledge]  record notes found in Keep as saved
 * @property {() => Promise<boolean>} reconnect  true when Keep is reachable again
 */

/**
 * @typedef {Object} Outcome
 * @property {string} key
 * @property {string} label
 * @property {string} source
 * @property {'imported' | 'failed' | 'skipped'} status
 * @property {{ code: string, detail?: string }[]} warnings
 * @property {{ code: string, message: string } | null} error
 */

/**
 * @typedef {Object} Progress
 * @property {'running' | 'paused' | 'stopping' | 'done' | 'stopped' | 'halted'} state
 * @property {string | null} reason  why the run halted or paused itself
 * @property {number} total
 * @property {number} finished
 * @property {number} imported
 * @property {number} withWarnings
 * @property {number} failed
 * @property {number} skipped
 * @property {number} unsaved   notes Keep has not confirmed as saved (meaningful once the run has ended)
 * @property {boolean} background  Google Keep's tab was not visible when the last note was created
 * @property {string} current   label of the note being worked on
 * @property {number} elapsedMs
 * @property {number | null} remainingMs
 * @property {boolean} syncing  waiting for Google Keep to finish saving
 */

/** Errors after which trying the same note again is pointless. */
const PERMANENT = new Set(['empty-note', 'unknown-command']);
/** Errors that mean Keep itself is gone, not that a note is bad. */
const CONNECTION = new Set(['disconnected', 'no-tab']);

const codeOf = (error) => (error && error.code) || 'unexpected';

export class ImportRun {
  /** @type {Job[]} */ #jobs;
  /** @type {Keep} */ #keep;
  #wait;
  #encodeImage;
  #onProgress;
  #now;
  #pauseMs;
  #syncEvery;
  #maxFailuresInARow;

  /** @type {Progress['state']} */ #state = 'paused';
  /** @type {string | null} */ #reason = null;
  #next = 0;
  #failuresInARow = 0;
  #current = '';
  #syncing = false;
  #activeMs = 0;
  #lastStart = 0;
  /** @type {(() => void) | null} */ #wake = null;
  /** @type {Promise<void> | null} */ #loop = null;
  /** @type {number[]} */ #recent = [];

  /** Notes created in the page as it is now, not yet confirmed saved. @type {Job[]} */
  #unconfirmed = [];
  /** Notes created in a page that has since gone away; to be checked and, if lost, created again. @type {Job[]} */
  #orphans = [];
  #needsRecovery = false;
  #background = false;

  /** @type {Outcome[]} */
  outcomes = [];

  /**
   * @param {Object} init
   * @param {Job[]} init.jobs
   * @param {Keep} init.keep
   * @param {(image: import('./model.js').Attachment) => Promise<{ name: string, type: string, base64: string }>} init.encodeImage
   * @param {(progress: Progress) => void} [init.onProgress]
   * @param {(ms: number) => Promise<void>} [init.wait]
   * @param {() => number} [init.now]
   * @param {number} [init.pauseMs]           pause between notes
   * @param {number} [init.syncEvery]         let Keep finish saving after this many notes
   * @param {number} [init.maxFailuresInARow] stop trying after this many notes fail back to back
   */
  constructor({ jobs, keep, encodeImage, onProgress, wait, now, pauseMs = 700, syncEvery = 15, maxFailuresInARow = 3 }) {
    this.#jobs = jobs;
    this.#keep = keep;
    this.#encodeImage = encodeImage;
    this.#onProgress = onProgress || (() => {});
    this.#wait = wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = now || (() => Date.now());
    this.#pauseMs = pauseMs;
    this.#syncEvery = syncEvery;
    this.#maxFailuresInARow = maxFailuresInARow;
  }

  /** @returns {Progress} */
  get progress() {
    const count = (status) => this.outcomes.filter((o) => o.status === status).length;
    const finished = this.outcomes.length;
    const perNote = this.#recent.length ? this.#recent.reduce((a, b) => a + b, 0) / this.#recent.length : null;
    return {
      state: this.#state,
      reason: this.#reason,
      total: this.#jobs.length,
      finished,
      imported: count('imported'),
      withWarnings: this.outcomes.filter((o) => o.status === 'imported' && o.warnings.length > 0).length,
      failed: count('failed'),
      skipped: count('skipped'),
      unsaved: this.#unconfirmed.length + this.#orphans.length,
      background: this.#background,
      current: this.#current,
      elapsedMs: this.#activeMs + (this.#state === 'running' || this.#state === 'stopping' ? this.#now() - this.#lastStart : 0),
      remainingMs: perNote == null ? null : Math.round(perNote * (this.#jobs.length - finished)),
      syncing: this.#syncing,
    };
  }

  get failedJobs() {
    const failed = new Set(this.outcomes.filter((o) => o.status === 'failed').map((o) => o.key));
    return this.#jobs.filter((job) => failed.has(job.key));
  }

  /**
   * Begin, or continue after a pause or a halt.
   * @returns {Promise<void>} settles when the run has ended (done or stopped)
   */
  start() {
    if (this.#state === 'paused' || this.#state === 'halted') {
      this.#failuresInARow = 0;
      this.#setState('running', null);
      this.#wakeUp();
    }
    if (!this.#loop) this.#loop = this.#run();
    return this.#loop;
  }

  /** Finish the current note, then wait. */
  pause() {
    if (this.#state === 'running') this.#setState('paused', 'user');
  }

  /** Finish the current note, then end the run. */
  stop() {
    if (this.#state === 'done' || this.#state === 'stopped' || this.#state === 'stopping') return;
    if (!this.#loop) return this.#setState('stopped', null);
    this.#setState('stopping', null);
    this.#wakeUp();
  }

  #wakeUp() {
    const wake = this.#wake;
    this.#wake = null;
    if (wake) wake();
  }

  /** Change state, keeping the "time spent importing" clock in step. */
  #setState(state, reason) {
    const ticking = (s) => s === 'running' || s === 'stopping';
    if (ticking(this.#state) && !ticking(state)) this.#activeMs += this.#now() - this.#lastStart;
    if (!ticking(this.#state) && ticking(state)) this.#lastStart = this.#now();
    this.#state = state;
    this.#reason = reason;
    this.#emit();
  }

  #emit() {
    try {
      this.#onProgress(this.progress);
    } catch {
      /* a broken listener must not break the import */
    }
  }

  /** Block while paused or halted. @returns {Promise<boolean>} false when the run should end */
  async #gate() {
    while (this.#state === 'paused' || this.#state === 'halted') {
      await new Promise((resolve) => {
        this.#wake = () => resolve(undefined);
      });
    }
    return this.#state === 'running';
  }

  async #run() {
    while (this.#next < this.#jobs.length) {
      if (!(await this.#gate())) break;
      const job = this.#jobs[this.#next];
      const started = this.#now();
      this.#current = job.label;
      this.#emit();

      const outcome = await this.#importOne(job);
      if (outcome === 'halt') continue; // state is 'halted'; the same note is tried again on resume
      this.outcomes.push(outcome);
      this.#next++;

      if (outcome.status === 'imported') {
        this.#failuresInARow = 0;
        this.#unconfirmed.push(job);
      } else if (outcome.status === 'failed') {
        this.#failuresInARow++;
      }
      this.#emit();

      if (this.#failuresInARow >= this.#maxFailuresInARow && this.#state === 'running') {
        this.#setState('halted', 'too-many-failures');
        continue;
      }
      if (this.#next < this.#jobs.length && this.#state === 'running') {
        if (this.#next % this.#syncEvery === 0) await this.#letKeepCatchUp(60000);
        await this.#wait(this.#pauseMs);
      }
      this.#recent.push(this.#now() - started);
      if (this.#recent.length > 25) this.#recent.shift();
    }

    // Whether it finished or was stopped: do not report the end before Keep
    // has had the chance to save what was created.
    this.#current = '';
    await this.#letKeepCatchUp(this.#next < this.#jobs.length ? 45000 : 120000);
    this.#setState(this.#next < this.#jobs.length ? 'stopped' : 'done', null);
  }

  async #letKeepCatchUp(timeout) {
    this.#syncing = true;
    this.#emit();
    try {
      await this.#keep.waitForSync(timeout);
      await this.#forgetSaved();
    } catch {
      /* not being able to see the sync state is not a reason to stop */
    }
    this.#syncing = false;
    this.#emit();
  }

  /** Drop the notes Keep has confirmed from the list of those still at risk. */
  async #forgetSaved() {
    if (this.#unconfirmed.length === 0) return;
    const saved = new Set(await this.#keep.confirmed(this.#unconfirmed.map((job) => job.key)));
    this.#unconfirmed = this.#unconfirmed.filter((job) => !saved.has(job.key));
  }

  /**
   * After Keep's page went away: find out which recent notes were saved, and
   * create the others again.
   */
  async #recover() {
    this.#orphans.push(...this.#unconfirmed);
    this.#unconfirmed = [];
    if (this.#orphans.length) {
      const saved = new Set(await this.#keep.confirmed(this.#orphans.map((job) => job.key)));
      this.#orphans = this.#orphans.filter((job) => !saved.has(job.key));
    }
    if (this.#orphans.length && this.#keep.recent) {
      // Some of them may have reached Keep just before the page went away.
      // The freshly loaded list shows which; those must not be created twice.
      try {
        const survivors = countSurvivors(this.#orphans, await this.#keep.recent(this.#orphans.length + 15));
        if (survivors > 0) {
          const keys = this.#orphans.splice(0, survivors).map((job) => job.key);
          if (this.#keep.acknowledge) await this.#keep.acknowledge(keys);
        }
      } catch (error) {
        if (CONNECTION.has(codeOf(error)) || codeOf(error) === 'offline') throw error;
        // The list could not be read: create them all again rather than lose one.
      }
    }
    while (this.#orphans.length) {
      const job = this.#orphans[0];
      const again = await this.#attempt(job); // connection problems propagate; the orphan stays queued
      this.#orphans.shift();
      const recorded = this.outcomes.find((o) => o.key === job.key);
      if (again.status === 'imported') this.#unconfirmed.push(job);
      else if (recorded) Object.assign(recorded, { status: again.status, error: again.error, warnings: again.warnings });
    }
    this.#needsRecovery = false;
  }

  /**
   * @param {Job} job
   * @returns {Promise<Outcome | 'halt'>}
   */
  async #importOne(job) {
    let reconnects = 0;
    for (;;) {
      try {
        if (this.#needsRecovery) await this.#recover();
        return await this.#attempt(job);
      } catch (error) {
        const code = codeOf(error);
        if (code === 'offline') {
          this.#setState('halted', 'offline');
          return 'halt';
        }
        if (CONNECTION.has(code)) {
          this.#needsRecovery = true;
          if (reconnects++ < 2 && (await this.#keep.reconnect().catch(() => false))) continue;
          this.#setState('halted', 'keep-closed');
          return 'halt';
        }
        return { key: job.key, label: job.label, source: job.source, status: 'failed', warnings: [], error: { code, message: String((error && error.message) || error) } };
      }
    }
  }

  /**
   * Create one note, with the retries and fallbacks that make sense.
   * Throws only when Keep is unreachable or the browser is offline.
   * @param {Job} job
   * @returns {Promise<Outcome>}
   */
  async #attempt(job) {
    /** @type {{ code: string, detail?: string }[]} */
    const warnings = job.notices.map((notice) => ({ ...notice }));
    const done = (status, error = null) => ({ key: job.key, label: job.label, source: job.source, status, warnings, error });
    let payload = /** @type {any} */ (job.payload);
    let images = job.images;
    let attempts = 0;

    for (;;) {
      try {
        /** @type {string[]} */
        const ids = [];
        for (let i = 0; i < images.length; i++) {
          const id = `${job.key}/${i}`;
          let encoded;
          try {
            encoded = await this.#encodeImage(images[i]);
          } catch {
            if (!warnings.some((w) => w.code === 'attachment-unreadable' && w.detail === images[i].name)) warnings.push({ code: 'attachment-unreadable', detail: images[i].name });
            continue;
          }
          await this.#keep.stageImage({ id, ...encoded });
          ids.push(id);
        }
        const result = await this.#keep.create({ ...payload, images: ids, key: job.key });
        this.#background = /** @type {any} */ (result).visible === false;
        for (const warning of result.warnings || []) warnings.push({ code: warning.code, detail: warning.message });
        return done('imported');
      } catch (/** @type {any} */ error) {
        const code = codeOf(error);
        const message = String((error && error.message) || error);
        if (code === 'offline' || CONNECTION.has(code)) throw error;

        if (code === 'empty-note') return done('skipped', { code, message });
        if (code === 'rich-text-mismatch' && payload.html) {
          // Keep the words, give up the formatting.
          payload = { ...payload, html: null };
          warnings.push({ code: 'formatting-dropped' });
          continue;
        }
        if (error && error.detail && error.detail.discarded === false) {
          warnings.push({ code: 'partial-note-left' });
          return done('failed', { code, message });
        }
        attempts++;
        if (attempts < 2 && !PERMANENT.has(code)) {
          await this.#wait(1200);
          continue;
        }
        if (code.startsWith('image-') && images.length) {
          // The note matters more than its pictures: import it without them.
          warnings.push({ code: 'images-dropped', detail: message });
          images = [];
          attempts = 0;
          continue;
        }
        return done('failed', { code, message });
      }
    }
  }
}

/**
 * Read an attachment into the shape the page driver expects.
 * @param {import('./model.js').Attachment} attachment
 */
export async function encodeImage(attachment) {
  const blob = await attachment.read();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name: attachment.name, type: attachment.type || blob.type, base64: btoa(binary) };
}
