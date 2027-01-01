import { test } from 'node:test';
import assert from 'node:assert/strict';

import { encodeImage, ImportRun } from '../extension/core/runner.js';

const job = (key, extra = {}) => ({ key, label: `Note ${key}`, source: `${key}.json`, payload: { title: key, text: 'body', html: null, labels: [] }, images: [], notices: [], ...extra });
const error = (code, detail) => Object.assign(new Error(code), { code, detail });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A stand-in for Google Keep. `script` maps a note title to a list of steps:
 * an Error to throw, an object to return, or a function that may do both
 * (it receives the fake, so it can simulate the page reloading). The last
 * step repeats.
 *
 * Like the real thing, a created note is only safe once a sync has happened:
 * `copies` counts what actually reached "the server".
 */
function fakeKeep(script = {}) {
  const calls = { create: [], staged: [], sync: [], reconnect: 0 };
  const attempts = {};
  return {
    calls,
    /** @type {Record<string, number>} */ copies: {},
    /** @type {string[]} */ closed: [],
    /** @type {string[]} */ listed: [], // keys in the order they reached the server
    /** @type {Set<string>} */ ledger: new Set(), // what the driver has recorded as saved
    /** @type {Record<string, any>} */ payloads: {},
    canList: true,
    reconnectResult: true,
    stuck: false, // Keep never finishes saving
    gate: null, // set to a promise to hold `create` open
    async create(payload) {
      calls.create.push(payload);
      if (this.gate) await this.gate;
      const steps = script[payload.title] || [{}];
      const n = (attempts[payload.title] = (attempts[payload.title] || 0) + 1);
      let step = steps[Math.min(n, steps.length) - 1];
      if (typeof step === 'function') step = step(this);
      if (step instanceof Error) throw step;
      this.closed.push(payload.key);
      this.payloads[payload.key] = payload;
      return { warnings: [], ...step };
    },
    async stageImage(image) {
      calls.staged.push(image.id);
    },
    /** Notes reach the server; with `confirm` the driver also sees it happen. */
    save(confirm = true) {
      for (const key of this.closed) {
        this.copies[key] = (this.copies[key] || 0) + 1;
        this.listed.push(key);
        if (confirm) this.ledger.add(key);
      }
      this.closed = [];
    },
    async waitForSync(timeout) {
      calls.sync.push(timeout);
      if (!this.stuck) this.save();
    },
    async confirmed(keys) {
      return keys.filter((key) => this.ledger.has(key));
    },
    async recent(limit) {
      if (!this.canList) throw error('create-box-not-found');
      return [...this.listed]
        .reverse()
        .filter((key) => !this.payloads[key].archived)
        .slice(0, limit)
        .map((key) => ({ title: this.payloads[key].title, text: this.payloads[key].text || '', list: !!this.payloads[key].items, pinned: !!this.payloads[key].pinned }));
    },
    async acknowledge(keys) {
      for (const key of keys) this.ledger.add(key);
    },
    async reconnect() {
      calls.reconnect++;
      return this.reconnectResult;
    },
    /** The page reloads or closes: whatever was not saved yet is gone. */
    losePage() {
      this.closed = [];
    },
  };
}

function makeRun(jobs, keep, extra = {}) {
  const states = [];
  const run = new ImportRun({
    jobs,
    keep,
    wait: async () => {},
    encodeImage: async (image) => {
      if (image.broken) throw new Error('cannot read');
      return { name: image.name, type: image.type, base64: 'AAAA' };
    },
    onProgress: (p) => states.push(p.state),
    pauseMs: 0,
    ...extra,
  });
  return { run, states, saved: () => Object.keys(keep.copies) };
}

test('imports every note in order and finishes', async () => {
  const keep = fakeKeep();
  const { run, saved } = makeRun([job('a'), job('b'), job('c')], keep);
  await run.start();
  const p = run.progress;
  assert.equal(p.state, 'done');
  assert.deepEqual([p.total, p.finished, p.imported, p.failed, p.skipped, p.withWarnings, p.unsaved], [3, 3, 3, 0, 0, 0, 0]);
  assert.deepEqual(keep.calls.create.map((c) => [c.title, c.key]), [['a', 'a'], ['b', 'b'], ['c', 'c']]);
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1 });
  assert.deepEqual(saved(), ['a', 'b', 'c']);
  assert.equal(keep.calls.sync.length, 1, 'waits for Keep to finish saving at the end');
  assert.equal(p.current, '');
});

test('lets Keep catch up at intervals', async () => {
  const keep = fakeKeep();
  const { run } = makeRun(Array.from({ length: 10 }, (_, i) => job(`n${i}`)), keep, { syncEvery: 4 });
  await run.start();
  assert.equal(keep.calls.sync.length, 3, 'after note 4, after note 8 and at the end');
});

test('collects warnings from the plan and from Keep', async () => {
  const keep = fakeKeep({ a: [{ warnings: [{ code: 'labels-partial', message: 'Could not apply: X' }] }] });
  const { run } = makeRun([job('a', { notices: [{ code: 'attachment-missing', detail: 'p.png' }] }), job('b')], keep);
  await run.start();
  assert.deepEqual(run.outcomes[0].warnings, [
    { code: 'attachment-missing', detail: 'p.png' },
    { code: 'labels-partial', detail: 'Could not apply: X' },
  ]);
  assert.equal(run.progress.withWarnings, 1);
  assert.equal(run.outcomes[0].status, 'imported');
});

test('tries a failing note once more before giving up on it', async () => {
  const keep = fakeKeep({ flaky: [error('editor-did-not-open'), {}], bad: [error('text-mismatch')] });
  const { run, saved } = makeRun([job('flaky'), job('bad'), job('fine')], keep);
  await run.start();
  assert.deepEqual(run.outcomes.map((o) => o.status), ['imported', 'failed', 'imported']);
  assert.deepEqual(run.outcomes[1].error, { code: 'text-mismatch', message: 'text-mismatch' });
  assert.equal(keep.calls.create.filter((c) => c.title === 'flaky').length, 2);
  assert.equal(keep.calls.create.filter((c) => c.title === 'bad').length, 2);
  assert.deepEqual(saved(), ['flaky', 'fine']);
  assert.deepEqual(run.failedJobs.map((j) => j.key), ['bad']);
  assert.equal(run.progress.state, 'done');
});

test('an empty note is skipped, not failed', async () => {
  const keep = fakeKeep({ a: [error('empty-note')] });
  const { run, saved } = makeRun([job('a'), job('b')], keep);
  await run.start();
  assert.deepEqual(run.outcomes.map((o) => o.status), ['skipped', 'imported']);
  assert.equal(keep.calls.create.filter((c) => c.title === 'a').length, 1, 'no retry');
  assert.deepEqual(saved(), ['b']);
});

test('when formatting does not survive, the note is imported as plain text', async () => {
  const keep = fakeKeep({ rich: [error('rich-text-mismatch'), {}] });
  const rich = job('rich', { payload: { title: 'rich', text: 'x', html: '<p>x</p>', labels: [] } });
  const { run } = makeRun([rich], keep);
  await run.start();
  assert.deepEqual(keep.calls.create.map((c) => c.html), ['<p>x</p>', null]);
  assert.equal(run.outcomes[0].status, 'imported');
  assert.deepEqual(run.outcomes[0].warnings, [{ code: 'formatting-dropped' }]);
});

test('images are staged before the note; unreadable ones are reported', async () => {
  const keep = fakeKeep();
  const images = [{ name: 'a.png', type: 'image/png' }, { name: 'b.png', type: 'image/png', broken: true }, { name: 'c.png', type: 'image/png' }];
  const { run } = makeRun([job('pics', { images })], keep);
  await run.start();
  assert.deepEqual(keep.calls.staged, ['pics/0', 'pics/2']);
  assert.deepEqual(keep.calls.create[0].images, ['pics/0', 'pics/2']);
  assert.deepEqual(run.outcomes[0].warnings, [{ code: 'attachment-unreadable', detail: 'b.png' }]);
});

test('a note whose images cannot be attached is imported without them', async () => {
  const keep = fakeKeep({ pics: [error('image-upload-timeout'), error('image-upload-timeout'), {}] });
  const { run } = makeRun([job('pics', { images: [{ name: 'a.png', type: 'image/png' }] })], keep);
  await run.start();
  assert.deepEqual(keep.calls.create.map((c) => c.images.length), [1, 1, 0]);
  assert.equal(run.outcomes[0].status, 'imported');
  assert.equal(run.outcomes[0].warnings[0].code, 'images-dropped');
});

test('a draft that could not be cleaned up is not retried', async () => {
  const keep = fakeKeep({ a: [error('editor-did-not-close', { discarded: false })] });
  const { run } = makeRun([job('a')], keep);
  await run.start();
  assert.equal(keep.calls.create.length, 1);
  assert.equal(run.outcomes[0].status, 'failed');
  assert.deepEqual(run.outcomes[0].warnings, [{ code: 'partial-note-left' }]);
});

test('halts after several failures in a row and continues on request', async () => {
  const keep = fakeKeep({ b: [error('x')], c: [error('x')], d: [error('x')] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d'), job('e'), job('f')], keep);
  run.start();
  await tick();
  await tick();
  assert.equal(run.progress.state, 'halted');
  assert.equal(run.progress.reason, 'too-many-failures');
  assert.equal(run.progress.finished, 4, 'a, b, c and d were attempted');
  assert.equal(keep.calls.create.some((c) => c.title === 'e'), false, 'nothing more is sent to Keep while halted');

  await run.start();
  assert.equal(run.progress.state, 'done');
  assert.deepEqual(run.outcomes.map((o) => o.status), ['imported', 'failed', 'failed', 'failed', 'imported', 'imported']);
});

test('failures that are not in a row do not halt the run', async () => {
  const keep = fakeKeep({ a: [error('x')], c: [error('x')], e: [error('x')] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d'), job('e'), job('f')], keep);
  await run.start();
  assert.equal(run.progress.state, 'done');
  assert.equal(run.progress.failed, 3);
});

test('going offline halts without losing the note', async () => {
  const keep = fakeKeep({ b: [error('offline'), {}] });
  const { run, saved } = makeRun([job('a'), job('b'), job('c')], keep);
  run.start();
  await tick();
  await tick();
  assert.deepEqual([run.progress.state, run.progress.reason, run.progress.finished], ['halted', 'offline', 1]);
  await run.start();
  assert.deepEqual(saved(), ['a', 'b', 'c']);
  assert.equal(run.progress.state, 'done');
});

test('reconnects when the Keep tab lost the driver', async () => {
  const keep = fakeKeep({ b: [error('disconnected'), {}] });
  const { run } = makeRun([job('a'), job('b')], keep);
  await run.start();
  assert.equal(keep.calls.reconnect, 1);
  assert.deepEqual(run.outcomes.map((o) => o.status), ['imported', 'imported']);
});

test('halts when Keep is gone for good, and resumes when it is back', async () => {
  const keep = fakeKeep({ b: [error('disconnected'), error('disconnected'), error('disconnected'), {}] });
  keep.reconnectResult = false;
  const { run } = makeRun([job('a'), job('b')], keep);
  run.start();
  await tick();
  await tick();
  assert.deepEqual([run.progress.state, run.progress.reason], ['halted', 'keep-closed']);
  keep.reconnectResult = true;
  await run.start();
  assert.equal(run.progress.state, 'done');
  assert.equal(run.progress.imported, 2);
});

test('notes that were not saved when the Keep page reloaded are created again', async () => {
  // a and b are created but not saved yet; while c is being created the page reloads.
  const reload = (keep) => {
    keep.losePage();
    return error('disconnected');
  };
  const keep = fakeKeep({ c: [reload, {}] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d')], keep, { syncEvery: 100 });
  await run.start();
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b', 'c', 'a', 'b', 'c', 'd'], 'a and b are put back before c is tried again');
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1, d: 1 }, 'everything is in Keep exactly once');
  assert.deepEqual(run.outcomes.map((o) => [o.key, o.status]), [['a', 'imported'], ['b', 'imported'], ['c', 'imported'], ['d', 'imported']]);
  assert.equal(run.progress.unsaved, 0);
});

test('notes Keep had already saved are not created twice after a reload', async () => {
  const reload = (keep) => {
    keep.closed = ['a']; // a reached the server just before the reload, and the driver saw it
    keep.save();
    return error('disconnected'); // b did not
  };
  const keep = fakeKeep({ c: [reload, {}] });
  const { run } = makeRun([job('a'), job('b'), job('c')], keep, { syncEvery: 100 });
  await run.start();
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b', 'c', 'b', 'c']);
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1 });
});

test('notes that reached Keep unconfirmed are recognised in its list, not duplicated', async () => {
  // a, b and c were uploaded moments before the reload, but nobody saw it happen; d was lost.
  const reload = (keep) => {
    keep.closed = ['a', 'b', 'c'];
    keep.save(false);
    return error('disconnected');
  };
  const keep = fakeKeep({ e: [reload, {}] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d'), job('e'), job('f')], keep, { syncEvery: 100 });
  await run.start();
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b', 'c', 'd', 'e', 'd', 'e', 'f'], 'only d is created again');
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 });
  assert.deepEqual([...keep.ledger].sort(), ['a', 'b', 'c', 'd', 'e', 'f'], 'the survivors are recorded as saved too');
});

test('when the list cannot be read after a reload, nothing is assumed saved', async () => {
  const reload = (keep) => {
    keep.closed = ['a'];
    keep.save(false);
    keep.canList = false;
    return error('disconnected');
  };
  const keep = fakeKeep({ b: [reload, {}] });
  const { run } = makeRun([job('a'), job('b')], keep, { syncEvery: 100 });
  await run.start();
  assert.deepEqual(keep.copies, { a: 2, b: 1 }, 'a duplicate is the price of not losing a note');
  assert.equal(run.progress.state, 'done');
});

test('notes confirmed at a checkpoint are never created again', async () => {
  const reload = (keep) => {
    keep.losePage();
    return error('disconnected');
  };
  const keep = fakeKeep({ e: [reload, {}] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d'), job('e')], keep, { syncEvery: 2 });
  await run.start();
  // checkpoints after b and after d saved a-d; only e was in flight
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b', 'c', 'd', 'e', 'e']);
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1, d: 1, e: 1 });
});

test('when the tab is closed, the unsaved notes are put back after it is reopened', async () => {
  const close = (keep) => {
    keep.losePage();
    return error('disconnected');
  };
  const keep = fakeKeep({ c: [close, close, close, {}] });
  keep.reconnectResult = false;
  const { run } = makeRun([job('a'), job('b'), job('c')], keep, { syncEvery: 100 });
  run.start();
  await tick();
  await tick();
  assert.deepEqual([run.progress.state, run.progress.reason], ['halted', 'keep-closed']);
  assert.equal(run.progress.unsaved, 2, 'a and b are known to be at risk');
  keep.reconnectResult = true;
  await run.start();
  assert.equal(run.progress.state, 'done');
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1 });
});

test('a lost note that cannot be created again is reported as failed', async () => {
  const reload = (keep) => {
    keep.losePage();
    return error('disconnected');
  };
  const keep = fakeKeep({ a: [{}, error('text-mismatch')], b: [reload, {}] });
  const { run } = makeRun([job('a'), job('b')], keep, { syncEvery: 100 });
  await run.start();
  assert.deepEqual(run.outcomes.map((o) => [o.key, o.status]), [['a', 'failed'], ['b', 'imported']]);
  assert.equal(run.outcomes[0].error.code, 'text-mismatch');
  assert.deepEqual(keep.copies, { b: 1 });
  assert.equal(run.progress.failed, 1);
});

test('says so when Keep never confirms that it saved', async () => {
  const keep = fakeKeep();
  keep.stuck = true;
  const { run } = makeRun([job('a'), job('b')], keep);
  await run.start();
  assert.equal(run.progress.state, 'done');
  assert.equal(run.progress.unsaved, 2);
});

test('pause lets the current note finish, resume continues without repeating', async () => {
  const keep = fakeKeep();
  let release;
  keep.gate = new Promise((resolve) => (release = resolve));
  const { run } = makeRun([job('a'), job('b'), job('c')], keep);
  const finished = run.start();
  await tick();
  run.pause();
  assert.equal(run.progress.state, 'paused');
  keep.gate = null;
  release();
  await tick();
  await tick();
  assert.deepEqual([run.progress.finished, keep.calls.create.length], [1, 1], 'the note in flight completed, the next one did not start');
  assert.equal(run.progress.state, 'paused');

  run.start();
  run.start(); // a double click must not start a second loop
  await finished;
  assert.deepEqual(keep.copies, { a: 1, b: 1, c: 1 });
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b', 'c']);
  assert.equal(run.progress.state, 'done');
});

test('resuming while the paused note is still in flight does not duplicate work', async () => {
  const keep = fakeKeep();
  let release;
  keep.gate = new Promise((resolve) => (release = resolve));
  const { run } = makeRun([job('a'), job('b')], keep);
  const finished = run.start();
  await tick();
  run.pause();
  run.start(); // resumed before "a" finished
  keep.gate = null;
  release();
  await finished;
  assert.deepEqual(keep.calls.create.map((c) => c.title), ['a', 'b']);
});

test('stop ends the run after the current note', async () => {
  const keep = fakeKeep();
  let release;
  keep.gate = new Promise((resolve) => (release = resolve));
  const { run } = makeRun([job('a'), job('b'), job('c')], keep);
  const finished = run.start();
  await tick();
  run.stop();
  assert.equal(run.progress.state, 'stopping');
  keep.gate = null;
  release();
  await finished;
  assert.equal(run.progress.state, 'stopped');
  assert.deepEqual(keep.copies, { a: 1 }, 'what was created before the stop is saved before the run reports its end');
  assert.equal(run.progress.unsaved, 0);
  assert.equal(keep.calls.create.length, 1);
  await run.start();
  assert.equal(keep.calls.create.length, 1, 'a stopped run stays stopped');
});

test('stop while halted ends the run', async () => {
  const keep = fakeKeep({ a: [error('x')], b: [error('x')], c: [error('x')] });
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d')], keep);
  const finished = run.start();
  await tick();
  await tick();
  assert.equal(run.progress.state, 'halted');
  run.stop();
  await finished;
  assert.equal(run.progress.state, 'stopped');
  assert.equal(run.progress.finished, 3);
});

test('progress reports time and an estimate', async () => {
  let clock = 1000;
  const keep = fakeKeep();
  const seen = [];
  const { run } = makeRun([job('a'), job('b'), job('c'), job('d')], keep, {
    now: () => clock,
    wait: async () => {
      clock += 500;
    },
    onProgress: (p) => seen.push(p),
    pauseMs: 500,
  });
  await run.start();
  assert.equal(run.progress.elapsedMs, 1500, 'three pauses of 500 ms');
  const midway = seen.find((p) => p.finished === 2 && p.remainingMs != null);
  assert.equal(midway.remainingMs, 1000, 'two notes left at 500 ms each');
  assert.ok(seen.some((p) => p.syncing), 'the final save is reported');
});

test('a throwing progress listener does not break the import', async () => {
  const keep = fakeKeep();
  const run = new ImportRun({
    jobs: [job('a'), job('b')],
    keep,
    wait: async () => {},
    encodeImage: async () => ({ name: '', type: '', base64: '' }),
    onProgress: () => {
      throw new Error('listener bug');
    },
    pauseMs: 0,
  });
  await run.start();
  assert.equal(run.progress.imported, 2);
});

test('encodeImage produces base64 of the exact bytes', async () => {
  const bytes = Uint8Array.from({ length: 100000 }, (_, i) => (i * 7) & 0xff);
  const encoded = await encodeImage({ name: 'p.png', type: 'image/png', size: bytes.length, read: async () => new Blob([bytes]) });
  assert.equal(encoded.name, 'p.png');
  assert.equal(encoded.type, 'image/png');
  assert.deepEqual(new Uint8Array(Buffer.from(encoded.base64, 'base64')), bytes);
});
