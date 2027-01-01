// @ts-check
/**
 * The side panel: lets the person pick their notes, choose how to import
 * them, and watch the import run.
 */
import { applyTranslations, formatDate, formatDuration, formatNumber, has, t } from './i18n.js';
import { KeepClient } from './keep.js';
import { collectNotes } from '../core/collect.js';
import { DEFAULT_OPTIONS, estimateSeconds, planImport } from '../core/plan.js';
import { encodeImage, ImportRun } from '../core/runner.js';
import { expandArchives, fromDataTransfer, fromFiles } from '../core/sources.js';

/** Pause between notes, in milliseconds. */
const SPEEDS = { careful: 1600, normal: 700, fast: 250 };
/** The explanation shown for each speed. */
const SPEED_NOTES = { careful: 'speedCarefulNote', normal: 'speedNormalNote', fast: 'speedFastNote' };
const MAX_LISTED = 60;

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const show = (element, visible) => {
  element.hidden = !visible;
};

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */
const keep = new KeepClient();

/** @type {{ state: 'searching' | 'missing' | 'connecting' | 'ready' | 'not-ready', account: string | null }} */
let keepInfo = { state: 'searching', account: null };
/** @type {import('../core/collect.js').Collection | null} */
let collection = null;
/** @type {import('../core/plan.js').ImportOptions & { speed: keyof typeof SPEEDS }} */
let options = { ...DEFAULT_OPTIONS, speed: 'normal' };
/**
 * Keys of notes Google Keep has confirmed as saved in the current account.
 * The page driver writes this record (it is the one that sees Keep save);
 * the panel only reads it.
 */
let imported = new Set();
let importedStore = '';
/** @type {import('../core/plan.js').Plan | null} */
let plan = null;
/** @type {ImportRun | null} */
let run = null;
/** @type {'import' | 'test'} */
let runMode = 'import';
let renderedOutcomes = -1;

const runIsActive = () => !!run && !['done', 'stopped'].includes(run.progress.state);

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */
function debounce(fn, ms) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

let snackbarTimer = 0;
function toast(message) {
  const bar = $('snackbar');
  bar.textContent = message;
  show(bar, true);
  clearTimeout(snackbarTimer);
  snackbarTimer = setTimeout(() => show(bar, false), 2600);
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Words for a reason code such as `not-zip` or `labels-partial`. */
function describe(prefix, code, detail = '') {
  const key = `${prefix}_${code.replace(/-/g, '_')}`;
  if (has(key)) return t(key, detail);
  return prefix === 'reason' ? t('reason_unsupported') : t('issue_page', code);
}

/**
 * A pause for the import loop. Browsers slow the timers of pages that are
 * not visible (down to one tick a minute), which would stall a long import
 * the moment the window is covered; the service worker's clock is unaffected.
 * @param {number} ms
 */
async function pause(ms) {
  const timer = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
  if (ms > 0 && document.visibilityState === 'hidden') {
    try {
      await Promise.race([chrome.runtime.sendMessage({ type: 'sleep', ms }), timer(ms + 3000)]);
      return;
    } catch {
      /* fall back to a page timer */
    }
  }
  await timer(ms);
}

/* ------------------------------------------------------------------ *
 * Storage
 * ------------------------------------------------------------------ */
async function loadOptions() {
  try {
    const stored = (await chrome.storage.local.get('options')).options;
    if (stored && typeof stored === 'object') {
      for (const key of Object.keys(options)) {
        if (key !== 'onlyLabels' && typeof stored[key] === typeof options[key]) options[key] = stored[key];
      }
      if (!(options.speed in SPEEDS)) options.speed = 'normal';
    }
  } catch {
    /* defaults are fine */
  }
}

const saveOptions = debounce(() => {
  const { onlyLabels, ...persistent } = options;
  chrome.storage.local.set({ options: persistent }).catch(() => {});
}, 300);

/** Load what was already imported into this Google account. */
async function useAccount(account) {
  const store = `imported:${account || 'unknown'}`;
  if (store === importedStore) return;
  importedStore = store;
  try {
    imported = new Set((await chrome.storage.local.get(store))[store] || []);
  } catch {
    imported = new Set();
  }
  rebuildPlan();
}

function watchImported() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !importedStore || !changes[importedStore]) return;
    imported = new Set(changes[importedStore].newValue || []);
    if (!run) rebuildPlan();
  });
}

/* ------------------------------------------------------------------ *
 * Google Keep connection
 * ------------------------------------------------------------------ */
let keepCheck = 0;
let keepRetries = 0;

function setKeep(next) {
  keepInfo = { ...keepInfo, ...next };
  renderKeep();
  renderPlan();
}

function renderKeep() {
  const { state, account } = keepInfo;
  $('keep-status').dataset.state = state;
  const text = {
    searching: [t('keepSearching'), ''],
    connecting: [t('keepConnecting'), ''],
    missing: [t('keepMissingTitle'), t('keepMissingText')],
    'not-ready': [t('keepNotReadyTitle'), t('keepNotReadyText')],
    ready: [t('keepReadyTitle'), account ? t('keepReadyAccount', account) : t('keepReadyNoAccount')],
  }[state];
  $('keep-headline').textContent = text[0];
  $('keep-supporting').textContent = text[1];
  show($('keep-open'), state === 'missing');
  show($('keep-retry'), state === 'not-ready');
  show($('keep-diagnostics'), state === 'not-ready');
}

async function refreshKeep({ quiet = false } = {}) {
  if (runIsActive()) return;
  const check = ++keepCheck;
  if (!quiet && keepInfo.state !== 'ready') setKeep({ state: 'searching' });

  let tab = null;
  try {
    tab = await keep.locate();
  } catch {
    /* treated as "not open" */
  }
  if (check !== keepCheck) return;
  if (!tab) {
    keep.detach();
    keepRetries = 0;
    setKeep({ state: 'missing', account: null });
    return;
  }

  if (keepInfo.state !== 'ready') setKeep({ state: 'connecting' });
  try {
    await keep.attach(tab);
    const probe = await keep.call('probe');
    if (check !== keepCheck) return;
    if (!probe.ready) throw new Error('not ready');
    keepRetries = 0;
    await useAccount(probe.account);
    if (check === keepCheck) setKeep({ state: 'ready', account: probe.account });
  } catch {
    if (check !== keepCheck) return;
    // Most often the page is simply still loading: look again shortly.
    if (keepRetries++ < 8) {
      setTimeout(() => check === keepCheck && refreshKeep({ quiet: true }), 1500);
      if (keepInfo.state !== 'ready') setKeep({ state: 'connecting' });
    } else {
      setKeep({ state: 'not-ready', account: null });
    }
  }
}

const refreshKeepSoon = debounce(() => {
  keepRetries = 0;
  refreshKeep({ quiet: true });
}, 400);

async function copyDiagnostics() {
  /** @type {Record<string, unknown>} */
  const report = { extension: chrome.runtime.getManifest().version, browser: navigator.userAgent, language: navigator.language };
  try {
    Object.assign(report, await keep.call('diagnostics'));
  } catch (error) {
    report.keep = String(/** @type {any} */ (error).message || error);
  }
  if (run) {
    report.failures = run.outcomes.filter((o) => o.status === 'failed').slice(0, 20).map((o) => o.error);
    report.halt = run.progress.reason;
  }
  const text = JSON.stringify(report, null, 2);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = /** @type {HTMLTextAreaElement} */ (element('textarea'));
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast(t('copied'));
}

/* ------------------------------------------------------------------ *
 * Choosing notes
 * ------------------------------------------------------------------ */
let sourceLoad = 0;

function renderSourceView(view) {
  show($('source-empty'), view === 'empty' || view === 'error');
  show($('source-reading'), view === 'reading');
  show($('source-ready'), view === 'ready');
  show($('source-error'), view === 'error');
}

/**
 * @param {string} text
 * @param {{ path: string, reason: string }[]} items
 * @param {HTMLElement} list
 */
function fillReasonList(list, items) {
  list.replaceChildren();
  for (const item of items.slice(0, MAX_LISTED)) {
    const row = element('li');
    row.append(element('span', 'issue__name', item.path.split('/').pop() || item.path), element('span', 'issue__reason', describe('reason', item.reason)));
    list.append(row);
  }
  if (items.length > MAX_LISTED) list.append(element('li', '', t('moreItems', formatNumber(items.length - MAX_LISTED))));
}

/** @param {import('../core/sources.js').SourceFile[]} files */
async function loadSource(files) {
  if (!files.length || runIsActive()) return;
  const load = ++sourceLoad;
  collection = null;
  plan = null;
  options.onlyLabels = null;
  renderSourceView('reading');
  $('reading-progress').classList.add('progress--indeterminate');
  $('reading-text').textContent = t('readingStart');
  renderPlan();

  try {
    const expanded = await expandArchives(files, {
      onArchive: (name) => load === sourceLoad && ($('reading-text').textContent = t('readingArchive', name)),
    });
    let lastPaint = 0;
    const found = await collectNotes(expanded.files, {
      onProgress: (done, total) => {
        const now = performance.now();
        if (load !== sourceLoad || (now - lastPaint < 80 && done !== total)) return;
        lastPaint = now;
        $('reading-progress').classList.remove('progress--indeterminate');
        $('reading-progress').style.setProperty('--value', `${Math.round((done / total) * 100)}%`);
        $('reading-text').textContent = t('readingFiles', formatNumber(done), formatNumber(total));
      },
    });
    if (load !== sourceLoad) return;
    found.skipped.unshift(...expanded.problems);

    if (found.notes.length === 0) {
      $('source-error-text').textContent = `${t('sourceNoNotes')} ${t('sourceNoNotesHint')}`;
      fillReasonList($('source-error-list'), found.skipped);
      renderSourceView('error');
      return;
    }
    collection = found;
    renderSource();
    rebuildPlan();
  } catch (error) {
    if (load !== sourceLoad) return;
    console.error(error);
    $('source-error-text').textContent = t('sourceFailed');
    $('source-error-list').replaceChildren();
    renderSourceView('error');
  }
}

function renderSource() {
  if (!collection) return renderSourceView('empty');
  const notes = collection.notes;
  const count = (test) => notes.filter(test).length;
  $('notes-count').textContent = formatNumber(notes.length);

  const labels = new Set(notes.flatMap((note) => note.labels.map((name) => name.toLowerCase())));
  const facts = [
    ['factLabelled', count((n) => n.labels.length > 0)],
    ['factLabels', labels.size],
    ['factImages', count((n) => n.format !== 'image' && n.attachments.some((a) => a.type.startsWith('image/')))],
    ['factPictures', count((n) => n.format === 'image')],
    ['factLists', count((n) => !!n.items)],
    ['factFormatted', count((n) => !!n.blocks)],
    ['factPinned', count((n) => n.pinned)],
    ['factArchived', count((n) => n.archived)],
    ['factTrashed', count((n) => n.trashed)],
  ];
  $('facts').replaceChildren(...facts.filter(([, value]) => value > 0).map(([key, value]) => element('li', 'fact', t(/** @type {string} */ (key), formatNumber(/** @type {number} */ (value))))));

  show($('skipped-notice'), collection.skipped.length > 0);
  $('skipped-text').textContent = t('sourceSkipped', formatNumber(collection.skipped.length));
  fillReasonList($('skipped-list'), collection.skipped);
  show($('skipped-list'), false);
  $('skipped-toggle').textContent = t('show');
  $('skipped-toggle').setAttribute('aria-expanded', 'false');

  renderLabelFilter();
  renderSourceView('ready');
}

function renderLabelFilter() {
  const chips = $('label-chips');
  chips.replaceChildren();
  if (!collection) return show($('filter-field'), false);
  /** @type {Map<string, { name: string, count: number }>} */
  const labels = new Map();
  let unlabelled = 0;
  for (const note of collection.notes) {
    if (note.labels.length === 0) unlabelled++;
    for (const name of note.labels) {
      const id = name.toLowerCase();
      const entry = labels.get(id) || { name, count: 0 };
      entry.count++;
      labels.set(id, entry);
    }
  }
  show($('filter-field'), labels.size > 0);
  if (labels.size === 0) return;

  const selected = new Set((options.onlyLabels || []).map((name) => name.toLowerCase()));
  const entries = [...labels.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  if (unlabelled) entries.push({ name: '', count: unlabelled });
  for (const entry of entries) {
    const chip = element('button', 'chip');
    chip.setAttribute('type', 'button');
    chip.setAttribute('aria-pressed', String(selected.has(entry.name.toLowerCase())));
    chip.dataset.label = entry.name;
    const name = element('span', '', entry.name || t('filterNone'));
    name.dir = 'auto';
    chip.append(name, element('span', 'chip__count', formatNumber(entry.count)));
    chips.append(chip);
  }
}

/* ------------------------------------------------------------------ *
 * Options and plan
 * ------------------------------------------------------------------ */
function renderOptions() {
  for (const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('[data-option]'))) {
    input.checked = !!options[input.dataset.option || ''];
  }
  for (const item of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-speed]'))) {
    const selected = item.dataset.speed === options.speed;
    item.setAttribute('aria-checked', String(selected));
    item.tabIndex = selected ? 0 : -1;
    item.title = t(SPEED_NOTES[item.dataset.speed || 'normal']);
  }
  renderSpeedNote();
}

/** Say what the chosen speed does and, once notes are chosen, how long it will take. */
function renderSpeedNote() {
  let note = t(SPEED_NOTES[options.speed]);
  if (plan && plan.jobs.length > 0) note += ` ${t('speedEstimate', formatDuration(estimateSeconds(plan.jobs, SPEEDS[options.speed])))}`;
  $('speed-note').textContent = note;
}

function rebuildPlan() {
  plan = collection ? planImport(collection.notes, options, { imported, dateLabel: (timestamp) => t('dateFooterText', formatDate(timestamp)) }) : null;
  renderPlan();
}

function renderPlan() {
  const active = !!run;
  show($('action-bar'), !active);
  show($('source-card'), !active);
  show($('options-card'), !active);
  show($('run-card'), active);
  if (active) return;

  const jobs = plan ? plan.jobs.length : 0;
  const ready = keepInfo.state === 'ready';
  let summary;
  if (!collection) summary = t('planNeedNotes');
  else if (jobs === 0) {
    // With nothing left to do, say which it is: all done already, or all switched off.
    summary = /** @type {import('../core/plan.js').Plan} */ (plan).excluded.imported > 0 ? t('planAllImported') : t('planNothing');
  } else {
    const { imported: alreadyImported, ...others } = /** @type {import('../core/plan.js').Plan} */ (plan).excluded;
    const leftOut = Object.values(others).reduce((a, b) => a + b, 0);
    summary = t('planReady', formatNumber(jobs), formatDuration(estimateSeconds(/** @type {any} */ (plan).jobs, SPEEDS[options.speed])));
    if (alreadyImported) summary += ` · ${t('planImported', formatNumber(alreadyImported))}`;
    if (leftOut) summary += ` · ${t('planExcluded', formatNumber(leftOut))}`;
    if (!ready) summary += `\n${t('planNeedKeep')}`;
  }
  $('plan-summary').textContent = summary;
  $('plan-summary').style.whiteSpace = 'pre-line';
  renderSpeedNote();
  $('start-text').textContent = jobs > 0 ? t('importButton', formatNumber(jobs)) : t('importIdle');
  /** @type {HTMLButtonElement} */ ($('start')).disabled = !(jobs > 0 && ready);
  /** @type {HTMLButtonElement} */ ($('test-one')).disabled = !(jobs > 0 && ready);
}

/* ------------------------------------------------------------------ *
 * Running an import
 * ------------------------------------------------------------------ */
/**
 * @param {import('../core/plan.js').Job[]} jobs
 * @param {'import' | 'test'} mode
 */
async function startRun(jobs, mode) {
  if (run || jobs.length === 0 || keepInfo.state !== 'ready') return;
  runMode = mode;
  renderedOutcomes = -1;
  run = new ImportRun({
    jobs,
    keep: {
      create: (payload) => keep.call('create', { ...payload, store: importedStore }),
      stageImage: (image) => keep.call('stageImage', image),
      waitForSync: (timeout) => keep.call('waitForSync', { timeout }),
      confirmed: async (keys) => (await keep.call('confirmed', { store: importedStore, keys })).saved,
      recent: (limit) => keep.call('recent', { limit }),
      acknowledge: (keys) => keep.call('acknowledge', { store: importedStore, keys }),
      reconnect: () => keep.reconnect(),
    },
    encodeImage,
    onProgress: renderRun,
    wait: pause,
    pauseMs: SPEEDS[options.speed],
  });
  renderPlan();
  renderRun(run.progress);
  document.scrollingElement?.scrollTo({ top: 0 });

  try {
    await keep.show();
    await keep.call('prepare');
  } catch {
    /* the run itself will report what is wrong */
  }
  const current = run;
  await current.start();
  keep.call('rest').catch(() => {});
  if (run === current) renderRun(current.progress);
}

/** @param {import('../core/runner.js').Progress} p */
function renderRun(p) {
  if (!run) return;
  const card = $('run-card');
  card.dataset.state = p.state;
  const finished = p.state === 'done' || p.state === 'stopped';

  $('run-title').textContent = {
    running: runMode === 'test' ? t('runTitleTesting') : t('runTitleRunning'),
    stopping: t('runTitleStopping'),
    paused: t('runTitlePaused'),
    halted: t('runTitleHalted'),
    done: t('runTitleDone'),
    stopped: t('runTitleStopped'),
  }[p.state];

  const percent = p.total ? Math.round((p.finished / p.total) * 100) : 0;
  const bar = $('run-progress');
  bar.style.setProperty('--value', `${percent}%`);
  bar.setAttribute('aria-valuenow', String(percent));
  bar.classList.toggle('progress--indeterminate', p.syncing && !finished);

  $('run-headline').textContent = p.syncing && !finished ? t('runSyncing') : t('runProgress', formatNumber(Math.min(p.finished + (finished ? 0 : 1), p.total)), formatNumber(p.total));
  $('run-current').textContent = finished || p.syncing ? '' : p.current;
  $('stat-imported').textContent = formatNumber(p.imported);
  $('stat-warnings').textContent = formatNumber(p.withWarnings);
  $('stat-failed').textContent = formatNumber(p.failed);
  $('stat-time-label').textContent = finished ? t('statElapsed') : t('statRemaining');
  $('stat-time').textContent = finished ? formatDuration(p.elapsedMs / 1000) : p.remainingMs == null ? '–' : formatDuration(p.remainingMs / 1000);

  let notice = '';
  let tone = '';
  if (p.state === 'halted') {
    notice = { 'too-many-failures': t('haltTooManyFailures'), offline: t('haltOffline'), 'keep-closed': t('haltKeepClosed') }[p.reason || ''] || t('haltTooManyFailures');
    tone = 'warning';
  } else if (finished && p.unsaved > 0) {
    notice = t('unsavedWarning', formatNumber(p.unsaved));
    tone = 'warning';
  } else if (p.state === 'done') {
    notice = p.failed ? t('doneWithFailures') : runMode === 'test' ? t('doneTest') : t('doneAllGood');
    tone = p.failed ? 'warning' : 'success';
  } else if (p.state === 'stopped') {
    notice = t('doneStopped');
  } else if (p.state === 'running') {
    notice = p.background ? t('runBackground') : t('runKeepOpen');
  }
  const noticeBox = $('run-notice');
  show(noticeBox, !!notice);
  noticeBox.className = `notice${tone ? ` notice--${tone}` : ''}`;
  noticeBox.querySelector('use')?.setAttribute('href', tone === 'success' ? '#i-check' : tone === 'warning' ? '#i-warning' : '#i-info');
  $('run-notice-text').textContent = notice;

  const failed = p.failed;
  show($('run-pause'), p.state === 'running');
  show($('run-resume'), p.state === 'paused' || p.state === 'halted');
  show($('run-stop'), p.state === 'running' || p.state === 'paused' || p.state === 'halted');
  show($('run-done'), finished);
  show($('run-retry'), finished && failed > 0);
  $('run-retry-text').textContent = t('retryFailed', formatNumber(failed));
  show($('run-report'), finished && p.finished > 0);
  show($('run-diagnostics'), p.state === 'halted' || (finished && failed > 0));

  renderIssues();
}

function renderIssues() {
  if (!run || run.outcomes.length === renderedOutcomes) return;
  renderedOutcomes = run.outcomes.length;
  const notable = run.outcomes.filter((o) => o.status !== 'imported' || o.warnings.length > 0);
  notable.sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed'));
  show($('run-details'), notable.length > 0);
  $('run-details-title').textContent = t('detailsTitle', formatNumber(notable.length));

  const list = $('run-issues');
  list.replaceChildren();
  for (const outcome of notable.slice(0, MAX_LISTED)) {
    const row = element('li', outcome.status === 'failed' ? 'issue--failed' : '');
    row.append(element('span', 'issue__name', outcome.label));
    if (outcome.status === 'failed') row.append(element('span', 'issue__reason', `${t('statusFailed')} — ${describe('issue', outcome.error?.code || 'unexpected')}`));
    if (outcome.status === 'skipped') row.append(element('span', 'issue__reason', `${t('statusSkipped')} — ${describe('issue', outcome.error?.code || 'empty-note')}`));
    for (const warning of outcome.warnings) row.append(element('span', 'issue__reason', describe('issue', warning.code, warning.detail || '')));
    list.append(row);
  }
  if (notable.length > MAX_LISTED) list.append(element('li', '', t('moreItems', formatNumber(notable.length - MAX_LISTED))));
}

function downloadReport() {
  if (!run) return;
  const p = run.progress;
  const report = {
    generated: new Date().toISOString(),
    extension: chrome.runtime.getManifest().version,
    account: keepInfo.account,
    result: p.state,
    total: p.total,
    imported: p.imported,
    failed: p.failed,
    skipped: p.skipped,
    notes: run.outcomes.map((o) => ({
      note: o.label,
      file: o.source,
      status: o.status,
      problem: o.error ? describe('issue', o.error.code) : undefined,
      remarks: o.warnings.length ? o.warnings.map((w) => describe('issue', w.code, w.detail || '')) : undefined,
    })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const link = /** @type {HTMLAnchorElement} */ (element('a'));
  link.href = url;
  link.download = `keep-import-report-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function resumeRun() {
  if (!run) return;
  if (run.progress.reason === 'keep-closed' || run.progress.reason === 'too-many-failures') {
    // Find Keep again first: the tab may have been closed and reopened.
    const tab = await keep.locate().catch(() => null);
    if (tab) {
      try {
        await keep.attach(tab);
        await keep.call('prepare');
      } catch {
        /* the run will halt again and say why */
      }
    }
  }
  run.start();
}

function closeRun() {
  run = null;
  rebuildPlan();
  refreshKeep({ quiet: true });
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */
function wire() {
  $('keep-open').addEventListener('click', async () => {
    setKeep({ state: 'connecting' });
    await keep.open().catch(() => {});
  });
  $('keep-retry').addEventListener('click', () => {
    keepRetries = 0;
    refreshKeep();
  });
  $('keep-diagnostics').addEventListener('click', copyDiagnostics);
  $('run-diagnostics').addEventListener('click', copyDiagnostics);

  const fileInput = /** @type {HTMLInputElement} */ ($('file-input'));
  const folderInput = /** @type {HTMLInputElement} */ ($('folder-input'));
  $('pick-files').addEventListener('click', () => fileInput.click());
  $('pick-folder').addEventListener('click', () => folderInput.click());
  for (const input of [fileInput, folderInput]) {
    input.addEventListener('change', () => {
      const files = fromFiles(input.files || []);
      input.value = ''; // so the same selection can be chosen again
      loadSource(files);
    });
  }
  $('source-change').addEventListener('click', () => {
    sourceLoad++;
    collection = null;
    plan = null;
    options.onlyLabels = null;
    renderSourceView('empty');
    renderPlan();
  });
  $('skipped-toggle').addEventListener('click', () => {
    const list = $('skipped-list');
    show(list, list.hidden);
    $('skipped-toggle').textContent = list.hidden ? t('show') : t('hide');
    $('skipped-toggle').setAttribute('aria-expanded', String(!list.hidden));
  });

  // Drag and drop anywhere on the panel.
  const zone = $('dropzone');
  let dragDepth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event) || run) return;
    event.preventDefault();
    dragDepth++;
    zone.classList.add('dropzone--over');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = run ? 'none' : 'copy';
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) zone.classList.remove('dropzone--over');
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    zone.classList.remove('dropzone--over');
    if (run || !event.dataTransfer) return;
    fromDataTransfer(event.dataTransfer).then(loadSource, () => renderSourceView('error'));
  });

  $('option-list').addEventListener('change', (event) => {
    const input = /** @type {HTMLInputElement} */ (event.target);
    const key = input.dataset.option;
    if (!key) return;
    options[key] = input.checked;
    saveOptions();
    rebuildPlan();
  });
  $('speed').addEventListener('click', (event) => {
    const item = /** @type {HTMLElement} */ (event.target).closest('[data-speed]');
    if (!item) return;
    options.speed = /** @type {any} */ (/** @type {HTMLElement} */ (item).dataset.speed);
    saveOptions();
    renderOptions();
    renderPlan();
  });
  $('speed').addEventListener('keydown', (event) => {
    const order = Object.keys(SPEEDS);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const direction = document.documentElement.dir === 'rtl' && event.key.includes('Left') !== event.key.includes('Right') ? -step : step;
    options.speed = /** @type {any} */ (order[(order.indexOf(options.speed) + direction + order.length) % order.length]);
    saveOptions();
    renderOptions();
    renderPlan();
    /** @type {HTMLElement | null} */ (document.querySelector(`[data-speed="${options.speed}"]`))?.focus();
  });
  $('label-chips').addEventListener('click', (event) => {
    const chip = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('.chip'));
    if (!chip) return;
    chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
    const selected = Array.from($('label-chips').querySelectorAll('.chip[aria-pressed="true"]'), (c) => /** @type {HTMLElement} */ (c).dataset.label || '');
    options.onlyLabels = selected.length ? selected : null;
    rebuildPlan();
  });

  $('start').addEventListener('click', () => plan && startRun(plan.jobs, 'import'));
  $('test-one').addEventListener('click', () => plan && startRun(plan.jobs.slice(0, 1), 'test'));
  $('run-pause').addEventListener('click', () => run?.pause());
  $('run-resume').addEventListener('click', resumeRun);
  $('run-stop').addEventListener('click', () => run?.stop());
  $('run-done').addEventListener('click', closeRun);
  $('run-report').addEventListener('click', downloadReport);
  $('run-retry').addEventListener('click', () => {
    const jobs = run ? run.failedJobs : [];
    run = null;
    startRun(jobs, 'import');
  });

  chrome.tabs.onUpdated.addListener((_tabId, change) => {
    if (change.status === 'complete' || change.url) refreshKeepSoon();
  });
  chrome.tabs.onRemoved.addListener(refreshKeepSoon);
  chrome.tabs.onActivated.addListener(refreshKeepSoon);
  watchImported();
}

async function init() {
  applyTranslations();
  $('about-version').textContent = `${t('extShortName')} ${chrome.runtime.getManifest().version}`;
  await loadOptions();
  wire();
  renderOptions();
  renderKeep();
  renderSourceView('empty');
  renderPlan();
  refreshKeep();
}

init();
