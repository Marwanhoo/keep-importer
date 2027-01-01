/**
 * Google Keep page driver.
 *
 * Google Keep has no public API for personal accounts, so notes are created the
 * same way a person would: by operating the Keep web app. This script is the
 * only place that knows what Keep's page looks like. It is injected on demand
 * (never automatically) and answers a handful of commands from the side panel.
 *
 * Design rules
 *  - Nothing here depends on Keep's interface language. Controls are located by
 *    structure, ARIA roles and stable attributes; English labels are only a
 *    last resort.
 *  - Every step is verified against the page before moving on. A step that
 *    cannot be verified throws a DriverError with a stable `code`, so the side
 *    panel can report exactly what went wrong instead of silently saving a
 *    broken note.
 *  - Text goes in through a paste event, which Keep's editor handles itself.
 *    That is both the fastest and the most faithful route: line breaks, tabs,
 *    right-to-left paragraphs and rich formatting all survive.
 *  - A note only counts as imported once Keep shows that everything is saved.
 *    Keep uploads a few seconds after a note is closed; closing or reloading
 *    the tab before that loses it. So this script - which lives as long as the
 *    tab does - is the one that records what has really been saved.
 */
(() => {
  'use strict';

  if (globalThis.__keepDriver) return;

  const DRIVER_VERSION = 1;

  /* ------------------------------------------------------------------ *
   * Where things are in Keep's page.
   * Each control lists its locators from most to least specific.
   * ------------------------------------------------------------------ */
  const KEEP = {
    createArea: '.h1U9Be-xhiy4',
    noteRoot: '.IZ65Hb-n0tgWb',
    closeButton: '.IZ65Hb-iib5kc',
    imageArea: '.IZ65Hb-hYUzqc',
    imageReadyClass: 'HiaYvf-Vj7tjb',
    syncSpinner: '.Q0hgme-n5T17d-woLtV',
    refreshButton: '.qrlFte',
    deleteMenuItem: '.xl07Ob-hgDUwe-WgXLxe',
    buttons: {
      pin: { token: 'nQ1Faf', labels: ['Pin', 'Unpin', 'Pin note', 'Unpin note'] },
      background: { token: 'VsHK1d', labels: ['Background options'] },
      archive: { token: 'JqEhuc', labels: ['Archive'] },
      more: { token: 'xl07Ob', labels: ['More'] },
      newList: { token: 'RmniWd-rymPhb', labels: ['New list'] },
    },
  };

  /** Keep's colour ids in the order the palette shows them. */
  const PALETTE_ORDER = ['DEFAULT', 'RED', 'ORANGE', 'YELLOW', 'GREEN', 'TEAL', 'BLUE', 'CERULEAN', 'PURPLE', 'PINK', 'BROWN', 'GRAY'];

  /** Google Keep cuts titles off at this length. */
  const TITLE_LIMIT = 999;

  /* ------------------------------------------------------------------ *
   * Errors
   * ------------------------------------------------------------------ */
  class DriverError extends Error {
    /**
     * @param {string} code stable identifier, e.g. `create-box-not-found`
     * @param {string} message human readable, English
     * @param {object} [detail]
     */
    constructor(code, message, detail) {
      super(message);
      this.name = 'DriverError';
      this.code = code;
      this.detail = detail;
    }
  }

  /* ------------------------------------------------------------------ *
   * Timing
   * ------------------------------------------------------------------ */
  const hasRuntime = typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
  const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Timers in a background tab are throttled to once a second (and later to
   * once a minute). The extension's service worker is not throttled, so while
   * the tab is hidden it keeps time for us.
   * @param {number} ms
   */
  async function sleep(ms) {
    if (ms > 0 && hasRuntime && document.visibilityState === 'hidden') {
      try {
        await Promise.race([chrome.runtime.sendMessage({ type: 'sleep', ms }), timer(ms + 3000)]);
        return;
      } catch {
        /* the service worker is unavailable - fall back to a page timer */
      }
    }
    await timer(ms);
  }

  /**
   * Poll until `check` returns something truthy.
   * @template T
   * @param {() => T} check
   * @param {number} [timeout]
   * @param {number} [interval]
   * @returns {Promise<T | null>} the value, or null on timeout
   */
  async function waitFor(check, timeout = 4000, interval = 30) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await sleep(interval);
    }
  }

  /* ------------------------------------------------------------------ *
   * DOM helpers
   * ------------------------------------------------------------------ */
  /** @param {string} s @param {ParentNode} [root] */
  const $ = (s, root = document) => root.querySelector(s);
  /** @param {string} s @param {ParentNode} [root] @returns {HTMLElement[]} */
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));

  /** @param {Element | null | undefined} el */
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  /** A full pointer + mouse click sequence, which is what Keep's buttons listen for. */
  function click(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, button: 0 };
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, ...pointer, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1, detail: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, ...pointer }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, detail: 1 }));
    el.dispatchEvent(new MouseEvent('click', { ...base, detail: 1 }));
  }

  /**
   * @param {Element} el
   * @param {string} key
   * @param {number} keyCode
   * @returns {boolean} whether Keep handled the key
   */
  function pressKey(el, key, keyCode) {
    const init = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view: window };
    const down = new KeyboardEvent('keydown', init);
    el.dispatchEvent(down);
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return down.defaultPrevented;
  }

  /**
   * Give an element focus the way Keep expects. While the side panel has the
   * keyboard focus the page does not, and the browser then withholds focus
   * events - but Keep only turns its editors on when it sees one.
   */
  function focus(el) {
    el.focus({ preventScroll: true });
    if (!document.hasFocus() || el.getAttribute('contenteditable') === 'false') {
      el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
      el.dispatchEvent(new FocusEvent('focus', { bubbles: false, composed: true }));
    }
  }

  function caretToEnd(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /**
   * Deliver a paste. Keep's editor reads the clipboard data itself.
   * @param {Element} el
   * @param {{ text?: string, html?: string, files?: File[] }} data
   * @returns {boolean} whether Keep took the paste
   */
  function paste(el, { text, html, files }) {
    const transfer = new DataTransfer();
    for (const file of files || []) transfer.items.add(file);
    if (html != null) transfer.setData('text/html', html);
    if (text != null) transfer.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  }

  /** Compare text the way Keep stores it: it swaps some spaces for no-break spaces. */
  const normalize = (s) => String(s).replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');

  /**
   * Click a control until the popup it opens shows up. Keep ignores a click
   * that lands within ~150 ms of the same popup having closed (its guard
   * against double clicks), so a first attempt can legitimately do nothing.
   * @template T
   * @param {Element} control
   * @param {() => T} find
   * @returns {Promise<T | null>}
   */
  async function openPopup(control, find) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const open = find();
      if (open) return open;
      click(control);
      const popup = await waitFor(find, 700);
      if (popup) return popup;
      await sleep(250);
    }
    return null;
  }

  /** Pause long enough for Keep to finish reacting to the previous step. */
  const settle = () => sleep(60);

  /* ------------------------------------------------------------------ *
   * Locating Keep's controls
   * ------------------------------------------------------------------ */
  /** The "Take a note..." box at the top of the notes view. */
  function findCreateRoot() {
    const known = $(`${KEEP.createArea} ${KEEP.noteRoot}`);
    if (known) return known;
    // Fallback: the first editable title on the page belongs to the create box;
    // its root is the smallest ancestor that also holds the note toolbars.
    const title = $('[role="textbox"][aria-multiline="true"][contenteditable="true"]');
    for (let el = title && title.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el.querySelectorAll('[role="toolbar"]').length >= 2) return el;
    }
    return null;
  }

  /** A note opened for editing (Keep shows it in an overlay). */
  function findOpenNote() {
    const createRoot = findCreateRoot();
    return (
      $$('[role="textbox"][aria-multiline="true"][contenteditable="true"]')
        .filter((title) => isVisible(title) && !(createRoot && createRoot.contains(title)))
        .map((title) => title.closest(KEEP.noteRoot) || title.parentElement)
        .find(Boolean) || null
    );
  }

  const findTitle = (root) => $('[role="textbox"][contenteditable]', root);

  /** Editors other than the title: the note body, or one per checklist item. */
  const findEditors = (root) => $$('[contenteditable]', root).filter((el) => el.getAttribute('role') !== 'textbox');

  function findClose(root) {
    return (
      $(`${KEEP.closeButton}[role="button"]`, root) ||
      $$('[role="button"]', root).find((b) => !b.hasAttribute('aria-label') && b.getAttribute('aria-hidden') !== 'true' && b.textContent.trim() !== '' && !b.querySelector('label')) ||
      null
    );
  }

  /**
   * @param {keyof typeof KEEP.buttons} name
   * @param {ParentNode} root
   */
  function findButton(name, root) {
    const spec = KEEP.buttons[name];
    const byToken = $(`[role="button"].${spec.token}`, root);
    if (byToken) return byToken;
    return $$('[role="button"][aria-label]', root).find((b) => spec.labels.includes(b.getAttribute('aria-label'))) || null;
  }

  const visibleMenus = () => $$('[role="menu"]').filter(isVisible);
  const findLabelPicker = () => visibleMenus().find((menu) => menu.querySelector('input')) || null;
  const findActionMenu = () => visibleMenus().find((menu) => !menu.querySelector('input') && menu.querySelector('[role="menuitem"]')) || null;
  const findPalette = () => $$('[role="listbox"]').filter(isVisible).find((list) => list.querySelectorAll('[role="option"]').length === PALETTE_ORDER.length) || null;

  /** Checklist rows: every checkbox together with the editor next to it. */
  function findListItems(root) {
    const items = [];
    for (const checkbox of $$('[role="checkbox"]', root)) {
      let row = checkbox.parentElement;
      while (row && row !== root && !row.querySelector('[contenteditable]')) row = row.parentElement;
      if (!row || row === root) continue;
      items.push({ row, checkbox, editor: row.querySelector('[contenteditable]') });
    }
    return items;
  }

  const findImages = (root) => $$('img', $(KEEP.imageArea, root) || root).filter((img) => !img.closest('[role="button"]'));

  /* ------------------------------------------------------------------ *
   * Reading Keep's state
   * ------------------------------------------------------------------ */
  /** Text of one editor block; Keep renders an empty paragraph as a lone <br>. */
  function blockText(block) {
    let out = '';
    (function walk(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) out += child.data;
        else if (child.nodeName === 'BR') out += '\n';
        else walk(child);
      }
    })(block);
    return out === '\n' ? '' : out;
  }

  /** @returns {string[]} one entry per paragraph/heading of an editor */
  const editorLines = (editor) => Array.from(editor.children).map(blockText);
  const editorText = (editor) => normalize(editorLines(editor).join('\n'));

  function titleText(title) {
    return normalize(blockText(title));
  }

  function currentView() {
    const hash = location.hash;
    if (hash === '' || hash === '#' || hash === '#home') return 'home';
    if (hash.startsWith('#NOTE/') || hash.startsWith('#LIST/')) return 'note';
    return hash.slice(1).split('/')[0].toLowerCase() || 'home';
  }

  function accountEmail() {
    for (const el of $$('[aria-label*="@"]')) {
      const match = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(el.getAttribute('aria-label') || '');
      if (match) return match[0].toLowerCase();
    }
    return null;
  }

  /** @returns {'syncing' | 'idle' | 'unknown'} */
  function syncState() {
    const refresh = $(`[role="button"]${KEEP.refreshButton}`);
    if (!refresh || !refresh.parentElement) return 'unknown';
    const spinner = $(KEEP.syncSpinner, refresh.parentElement);
    if (spinner && isVisible(spinner)) return 'syncing';
    return isVisible(refresh) ? 'idle' : 'syncing';
  }

  /* ------------------------------------------------------------------ *
   * Staying responsive in a background tab
   * ------------------------------------------------------------------ */
  /**
   * An import can take an hour, and people switch to other tabs meanwhile.
   * Chrome slows the timers of a tab that has been in the background for more
   * than five minutes down to one tick a minute - which stalls Keep's own
   * saving - unless the page has an open WebRTC connection. So while an import
   * is running, the driver holds a data channel open between two connections
   * inside this very page. Nothing is sent over it and nothing leaves the
   * computer.
   */
  const awake = { /** @type {RTCPeerConnection[] | null} */ peers: null, timer: 0 };
  const AWAKE_FOR_MS = 5 * 60000;

  function rest() {
    clearTimeout(awake.timer);
    for (const peer of awake.peers || []) peer.close();
    awake.peers = null;
  }

  async function stayAwake() {
    clearTimeout(awake.timer);
    awake.timer = setTimeout(rest, AWAKE_FOR_MS); // let go if the import simply stops coming
    if (awake.peers || typeof RTCPeerConnection === 'undefined') return;
    try {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      awake.peers = [a, b];
      a.onicecandidate = (event) => event.candidate && b.addIceCandidate(event.candidate).catch(() => {});
      b.onicecandidate = (event) => event.candidate && a.addIceCandidate(event.candidate).catch(() => {});
      a.createDataChannel('awake');
      const offer = await a.createOffer();
      await a.setLocalDescription(offer);
      await b.setRemoteDescription(offer);
      const answer = await b.createAnswer();
      await b.setLocalDescription(answer);
      await a.setRemoteDescription(answer);
    } catch {
      rest(); // not essential: the import still works, only slower in the background
    }
  }

  /* ------------------------------------------------------------------ *
   * The ledger: which notes Keep has really saved
   * ------------------------------------------------------------------ */
  /** Keep starts uploading within moments of a change; "idle" seen sooner than this proves nothing. */
  const SETTLE_MS = 3000;
  /** Without a readable sync indicator, assume a note is saved after this long. */
  const BLIND_SETTLE_MS = 15000;

  const ledger = {
    store: '',
    /** @type {Set<string>} */ saved: new Set(),
    /** @type {{ key: string, at: number }[]} */ pending: [],
    watching: false,
    writeTimer: 0,
  };

  /** Point the ledger at the record of one Google account. */
  async function useStore(store) {
    if (!store || store === ledger.store) return;
    await flushLedger();
    ledger.store = store;
    ledger.saved = new Set();
    ledger.pending = [];
    if (hasRuntime) {
      try {
        ledger.saved = new Set((await chrome.storage.local.get(store))[store] || []);
      } catch {
        /* start empty */
      }
    }
  }

  async function flushLedger() {
    clearTimeout(ledger.writeTimer);
    ledger.writeTimer = 0;
    if (!hasRuntime || !ledger.store) return;
    try {
      // Merge with what is stored, in case another Keep tab wrote meanwhile.
      const stored = (await chrome.storage.local.get(ledger.store))[ledger.store] || [];
      for (const key of stored) ledger.saved.add(key);
      await chrome.storage.local.set({ [ledger.store]: [...ledger.saved] });
    } catch {
      /* storage is unavailable; the notes are still in Keep */
    }
  }

  /** Move notes from "closed" to "saved" when Keep says all is saved. */
  function settleLedger() {
    if (ledger.pending.length === 0) return;
    const state = syncState();
    const now = Date.now();
    const age = state === 'idle' ? SETTLE_MS : state === 'unknown' ? BLIND_SETTLE_MS : Infinity;
    const settled = ledger.pending.filter((entry) => now - entry.at >= age);
    if (settled.length === 0) return;
    ledger.pending = ledger.pending.filter((entry) => now - entry.at < age);
    for (const entry of settled) ledger.saved.add(entry.key);
    if (!ledger.writeTimer) ledger.writeTimer = setTimeout(flushLedger, 200);
  }

  async function watchLedger() {
    if (ledger.watching) return;
    ledger.watching = true;
    try {
      while (ledger.pending.length) {
        settleLedger();
        await sleep(250);
      }
    } finally {
      ledger.watching = false;
    }
  }

  function recordClosed(key) {
    if (!key) return;
    ledger.pending.push({ key, at: Date.now() });
    watchLedger();
  }

  /* ------------------------------------------------------------------ *
   * Getting the page into a known state
   * ------------------------------------------------------------------ */
  async function closeTransientUi() {
    for (let i = 0; i < 4; i++) {
      const open = findLabelPicker() || findActionMenu();
      const palette = findPalette();
      if (!open && !palette) return;
      if (open) pressKey(open.querySelector('input') || open, 'Escape', 27);
      else {
        const root = findCreateRoot();
        const toggle = root && findButton('background', root);
        if (toggle) click(toggle);
        else pressKey(palette, 'Escape', 27);
      }
      await sleep(150);
    }
  }

  /** Make sure we are on the main Notes view with nothing open. */
  async function ensureReady() {
    await closeTransientUi();

    const openNote = findOpenNote();
    if (openNote) {
      const close = findClose(openNote);
      if (close) click(close);
      else pressKey(openNote, 'Escape', 27);
      await waitFor(() => !findOpenNote(), 4000);
    }

    if (currentView() !== 'home') {
      // Notes created inside a label, the archive or a search would pick up
      // that context (or cannot be created at all), so always work from Notes.
      location.hash = '#home';
      await waitFor(() => currentView() === 'home' && findCreateRoot(), 8000, 60);
      await sleep(250);
    }

    const root = await waitFor(findCreateRoot, 8000, 60);
    if (!root) throw new DriverError('create-box-not-found', 'Could not find the "Take a note" box on this page.');

    // A draft left in the box (by the person or by an interrupted run) is
    // closed first, which makes Keep save it as its own note.
    const close = findClose(root);
    if (close && isVisible(close)) {
      click(close);
      if (!(await waitFor(() => !isVisible(close), 4000))) {
        throw new DriverError('create-box-busy', 'The note that is open in Google Keep could not be closed.');
      }
      await sleep(120);
    }
    return findCreateRoot();
  }

  /* ------------------------------------------------------------------ *
   * Building one note
   * ------------------------------------------------------------------ */
  async function openTextNote(root) {
    const body = findEditors(root)[0];
    if (!body) throw new DriverError('body-not-found', 'Could not find the note text field.');
    click(body);
    const close = await waitFor(() => {
      const c = findClose(root);
      return c && isVisible(c) ? c : null;
    }, 4000);
    if (!close) throw new DriverError('editor-did-not-open', 'The note editor did not open.');
    return findEditors(root)[0];
  }

  async function openListNote(root) {
    const button = findButton('newList', root.parentElement || document) || findButton('newList', document);
    if (!button) throw new DriverError('new-list-not-found', 'Could not find the "New list" button.');
    click(button);
    const items = await waitFor(() => {
      const found = findListItems(root);
      return found.length ? found : null;
    }, 4000);
    if (!items) throw new DriverError('list-did-not-open', 'The checklist editor did not open.');
    return items;
  }

  async function activate(editor) {
    focus(editor);
    const ready = await waitFor(() => editor.getAttribute('contenteditable') === 'true', 1500, 20);
    if (!ready) {
      focus(editor);
      if (!(await waitFor(() => editor.getAttribute('contenteditable') === 'true', 1500, 20))) {
        throw new DriverError('editor-not-editable', 'Google Keep did not let the note be edited.');
      }
    }
    caretToEnd(editor);
  }

  /**
   * Put the note text into the body editor and confirm that Keep holds
   * exactly that text.
   * @param {Element} body
   * @param {{ text: string, html?: string | null }} content
   * @returns {Promise<{ rich: boolean }>}
   */
  async function writeBody(body, { text, html }) {
    const expected = normalize(text);
    await activate(body);

    if (html) {
      if (paste(body, { text, html })) {
        // An HTML paste always ends with one extra empty paragraph.
        const settled = await waitFor(() => {
          const now = editorText(body);
          return now === expected || now === `${expected}\n`;
        }, 2500);
        if (settled && editorText(body) === `${expected}\n`) {
          pressKey(body, 'Backspace', 8);
          await waitFor(() => editorText(body) === expected, 1500);
        }
        if (editorText(body) === expected) return { rich: true };
      }
      throw new DriverError('rich-text-mismatch', 'Formatted text did not arrive intact.', { expected: expected.length, got: editorText(body).length });
    }

    if (!paste(body, { text })) throw new DriverError('paste-ignored', 'Google Keep did not accept the note text.');
    if (!(await waitFor(() => editorText(body) === expected, 4000 + Math.min(6000, expected.length / 4)))) {
      throw new DriverError('text-mismatch', 'The note text did not arrive intact.', { expected: expected.length, got: editorText(body).length });
    }
    return { rich: false };
  }

  /**
   * Fill a checklist and tick the finished items.
   * @param {Element} root
   * @param {{ text: string, checked: boolean }[]} items
   * @param {string | null} html
   */
  async function writeList(root, items, html) {
    const first = findListItems(root)[0];
    await activate(first.editor);
    const expected = items.map((item) => normalize(item.text));
    const current = () => findListItems(root).map((item) => normalize(editorLines(item.editor).join('\n')));
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

    if (html) {
      if (!paste(first.editor, { text: expected.join('\n'), html })) throw new DriverError('paste-ignored', 'Google Keep did not accept the list items.');
      const settled = await waitFor(() => {
        const now = current();
        return same(now, expected) || same(now, [...expected, '']);
      }, 4000);
      if (settled && !same(current(), expected)) {
        const extra = findListItems(root).at(-1);
        await activate(extra.editor);
        pressKey(extra.editor, 'Backspace', 8);
        await waitFor(() => same(current(), expected), 1500);
      }
    } else {
      if (!paste(first.editor, { text: expected.join('\n') })) throw new DriverError('paste-ignored', 'Google Keep did not accept the list items.');
      await waitFor(() => same(current(), expected), 4000);
    }
    if (!same(current(), expected)) {
      throw new DriverError('list-mismatch', 'The checklist items did not arrive intact.', { expected: expected.length, got: current().length });
    }

    // Ticking an item moves it to the "completed" group, so work from the end
    // to keep the positions of the remaining ones valid.
    for (let i = items.length - 1; i >= 0; i--) {
      if (!items[i].checked) continue;
      const open = findListItems(root).filter((item) => item.checkbox.getAttribute('aria-checked') !== 'true');
      const target = open[i];
      if (!target) throw new DriverError('list-check-failed', 'Could not tick a checklist item.');
      click(target.checkbox);
      await waitFor(() => target.checkbox.getAttribute('aria-checked') === 'true' || !target.checkbox.isConnected, 1500, 20);
    }
    const ticked = findListItems(root).filter((item) => item.checkbox.getAttribute('aria-checked') === 'true').length;
    const wanted = items.filter((item) => item.checked).length;
    if (ticked !== wanted) throw new DriverError('list-check-failed', 'Not every finished item could be ticked.', { wanted, ticked });
  }

  async function writeTitle(root, title) {
    const field = findTitle(root);
    if (!field) throw new DriverError('title-not-found', 'Could not find the note title field.');
    const expected = normalize(title);
    focus(field);
    caretToEnd(field);
    document.execCommand('insertText', false, title);
    if (await waitFor(() => titleText(field) === expected, 800, 20)) return;

    // Fallback for browsers that no longer honour insertText here.
    field.textContent = title;
    field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: title }));
    if (!(await waitFor(() => titleText(field) === expected, 800, 20))) {
      throw new DriverError('title-mismatch', 'The note title did not arrive intact.');
    }
  }

  /**
   * Attach images. Keep shows the newest upload first, so they go in last to
   * first, each one waiting for the previous upload to finish.
   * @param {Element} root
   * @param {File[]} files in the order they should appear
   * @param {number} uploadTimeout
   */
  async function attachImages(root, files, uploadTimeout) {
    const target = findEditors(root)[0] || findTitle(root);
    let sawReadyMarker = false;
    for (let i = files.length - 1; i >= 0; i--) {
      const before = findImages(root).length;
      focus(target);
      if (!paste(target, { files: [files[i]] })) throw new DriverError('image-rejected', `Google Keep did not accept the image "${files[i].name}".`);
      if (!(await waitFor(() => findImages(root).length > before, 15000, 60))) {
        throw new DriverError('image-rejected', `Google Keep did not accept the image "${files[i].name}".`);
      }
      const allReady = () => findImages(root).every((img) => img.classList.contains(KEEP.imageReadyClass));
      if (await waitFor(allReady, sawReadyMarker ? uploadTimeout : Math.min(uploadTimeout, 12000), 80)) {
        sawReadyMarker = true;
      } else if (sawReadyMarker) {
        throw new DriverError('image-upload-timeout', `The image "${files[i].name}" took too long to upload.`);
      } else {
        // Keep did not mark the upload as finished in a way we recognise; give
        // it time based on what its sync indicator says instead.
        await waitFor(() => syncState() === 'idle', uploadTimeout, 150);
      }
    }
    if (findImages(root).length < files.length) throw new DriverError('image-rejected', 'Some images were not attached.');
  }

  async function setColor(root, color) {
    const index = PALETTE_ORDER.indexOf(color);
    if (index <= 0) return;
    const button = findButton('background', root);
    if (!button) throw new DriverError('color-unavailable', 'Could not find the colour button.');
    const palette = await openPopup(button, findPalette);
    if (!palette) throw new DriverError('color-unavailable', 'The colour palette did not open.');
    const option = palette.querySelectorAll('[role="option"]')[index];
    click(option);
    const applied = await waitFor(() => option.getAttribute('aria-selected') === 'true', 1500, 20);
    click(button);
    await waitFor(() => !findPalette(), 1500);
    await settle();
    if (!applied) throw new DriverError('color-unavailable', 'The colour could not be applied.');
  }

  function setInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    input.focus({ preventScroll: true });
    setter.call(input, value);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
  }

  /**
   * @param {Element} root
   * @param {string[]} labels
   * @returns {Promise<string[]>} labels that could not be applied
   */
  async function setLabels(root, labels) {
    const more = findButton('more', root);
    if (!more) throw new DriverError('labels-unavailable', 'Could not find the note menu.');
    let picker = null;
    for (let attempt = 0; attempt < 3 && !picker; attempt++) {
      const menu = await openPopup(more, findActionMenu);
      if (!menu) throw new DriverError('labels-unavailable', 'The note menu did not open.');
      // "Add label" is the first entry of the note menu in every language.
      const entry = $$('[role="menuitem"]', menu).find((item) => item.getAttribute('aria-hidden') !== 'true' && isVisible(item));
      if (!entry || entry.matches(KEEP.deleteMenuItem)) {
        await closeTransientUi();
        throw new DriverError('labels-unavailable', 'Could not find the "Add label" entry.');
      }
      click(entry);
      picker = await waitFor(findLabelPicker, 900);
      if (!picker) {
        await closeTransientUi();
        await sleep(250);
      }
    }
    if (!picker) throw new DriverError('labels-unavailable', 'The label picker did not open.');

    const input = picker.querySelector('input');
    const options = () => $$('[role="menuitemcheckbox"]', picker);
    const named = (name) => {
      const wanted = name.toLowerCase();
      const all = options();
      return all.find((o) => o.getAttribute('aria-label') === name) || all.find((o) => (o.getAttribute('aria-label') || '').toLowerCase() === wanted) || null;
    };
    const failed = [];

    for (const label of labels) {
      setInputValue(input, label);
      // Either the label already exists (a checkbox row) or Keep offers to create it (a button).
      const hit = await waitFor(() => {
        const option = named(label);
        if (option && isVisible(option)) return { option };
        const create = $$('[role="button"]', picker).find(isVisible);
        return create ? { create } : null;
      }, 2500);
      if (!hit) {
        failed.push(label);
        continue;
      }
      if (hit.create) click(hit.create);
      else if (hit.option.getAttribute('aria-checked') !== 'true') click(hit.option);
      const done = await waitFor(() => {
        const option = named(label);
        return option && option.getAttribute('aria-checked') === 'true';
      }, 3000);
      if (!done) failed.push(label);
    }

    pressKey(input, 'Escape', 27);
    await waitFor(() => !findLabelPicker(), 1500);
    await closeTransientUi();
    await settle();
    return failed;
  }

  async function setPinned(root) {
    const pin = findButton('pin', root) || $('[role="toolbar"] [role="button"][aria-pressed]', root);
    if (!pin) throw new DriverError('pin-unavailable', 'Could not find the pin button.');
    if (pin.getAttribute('aria-pressed') === 'true') return;
    click(pin);
    if (!(await waitFor(() => pin.getAttribute('aria-pressed') === 'true', 1500, 20))) {
      throw new DriverError('pin-unavailable', 'The note could not be pinned.');
    }
  }

  /** Close the editor, which is what makes Keep save the note. */
  async function finish(root, archive) {
    const close = findClose(root);
    if (!close) throw new DriverError('close-not-found', 'Could not find the button that saves the note.');
    let archived = false;
    if (archive) {
      const button = findButton('archive', root);
      if (button && isVisible(button)) {
        click(button);
        archived = !!(await waitFor(() => !isVisible(close), 4000));
      }
    }
    if (isVisible(close)) {
      click(close);
      if (!(await waitFor(() => !isVisible(close), 5000))) {
        throw new DriverError('editor-did-not-close', 'Google Keep did not save the note.');
      }
    }
    return { archived };
  }

  /** Throw away a half-built note so a retry does not leave a duplicate behind. */
  async function discardDraft() {
    try {
      await closeTransientUi();
      const root = findCreateRoot();
      const close = root && findClose(root);
      if (!root || !close || !isVisible(close)) return true;
      const more = findButton('more', root);
      if (more) {
        const menu = await openPopup(more, findActionMenu);
        const remove = menu && ($(KEEP.deleteMenuItem, menu) || $$('[role="menuitem"]', menu).filter(isVisible).at(-1));
        if (remove) {
          click(remove);
          if (await waitFor(() => !isVisible(close), 3000)) return true;
        }
      }
      await closeTransientUi();
      return false;
    } catch {
      return false;
    }
  }

  /** @type {Map<string, File>} images sent ahead of the note they belong to */
  const staged = new Map();

  function base64ToFile(base64, name, type) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type });
  }

  /**
   * Create one note in Google Keep.
   *
   * @param {object} note
   * @param {string} [note.title]
   * @param {string} [note.text] plain text body
   * @param {string | null} [note.html] the same body with formatting, as HTML
   * @param {{ text: string, checked: boolean }[] | null} [note.items] checklist
   * @param {string | null} [note.itemsHtml]
   * @param {string[]} [note.labels]
   * @param {string} [note.color]
   * @param {boolean} [note.pinned]
   * @param {boolean} [note.archived]
   * @param {string[]} [note.images] ids of images staged with `stageImage`
   * @param {string} [note.key] identity of the note, recorded once Keep has saved it
   * @param {string} [note.store] name of the record for the account being imported into
   * @param {number} [note.uploadTimeout]
   * @returns {Promise<{ warnings: { code: string, message: string }[], archived: boolean, ms: number }>}
   */
  async function createNote(note) {
    const started = Date.now();
    const warnings = [];
    const warn = (error) => warnings.push({ code: error.code || 'unknown', message: error.message });

    const title = (note.title || '').slice(0, TITLE_LIMIT);
    const text = note.text || '';
    const items = Array.isArray(note.items) && note.items.length ? note.items : null;
    const files = (note.images || []).map((id) => staged.get(id)).filter(Boolean);
    if (!title && !text && !items && files.length === 0) throw new DriverError('empty-note', 'This note has no content.');
    if (!navigator.onLine) throw new DriverError('offline', 'The browser is offline.');
    await useStore(note.store);
    stayAwake();

    const root = await ensureReady();
    try {
      if (items) {
        await openListNote(root);
        await writeList(root, items, note.itemsHtml || null);
      } else {
        const body = await openTextNote(root);
        if (text) await writeBody(body, { text, html: note.html || null });
      }
      await settle();
      if (title) await writeTitle(root, title);
      if (files.length) await attachImages(root, files, note.uploadTimeout || 90000);
      await settle();

      // Everything below decorates the note; a failure here is reported but
      // does not stop the note from being saved.
      if (note.color && note.color !== 'DEFAULT') await setColor(root, note.color).catch(warn);
      if (note.labels && note.labels.length) {
        try {
          const failed = await setLabels(root, note.labels);
          if (failed.length) warn({ code: 'labels-partial', message: failed.join(', ') });
        } catch (error) {
          warn(error);
        }
      }
      if (note.pinned && !note.archived) await setPinned(root).catch(warn);

      await closeTransientUi();
      const { archived } = await finish(root, !!note.archived);
      if (note.archived && !archived) warn({ code: 'archive-unavailable', message: 'The note was saved but could not be archived.' });
      recordClosed(note.key);
      return { warnings, archived, ms: Date.now() - started, visible: document.visibilityState === 'visible' };
    } catch (error) {
      const discarded = await discardDraft();
      if (error instanceof DriverError) {
        error.detail = { ...(error.detail || {}), discarded };
      }
      throw error;
    } finally {
      for (const id of note.images || []) staged.delete(id);
    }
  }

  /** What the side panel needs to know before it starts. */
  function probe() {
    const root = findCreateRoot();
    const title = root && findTitle(root);
    const body = root && findEditors(root)[0];
    const features = root
      ? {
          title: !!title,
          body: !!body,
          close: !!findClose(root),
          labels: !!findButton('more', root),
          color: !!findButton('background', root),
          pin: !!findButton('pin', root),
          archive: !!findButton('archive', root),
          list: !!(findButton('newList', root.parentElement || document) || findButton('newList', document)),
        }
      : null;
    return {
      driver: DRIVER_VERSION,
      url: location.origin + location.pathname,
      view: currentView(),
      language: document.documentElement.lang || null,
      account: accountEmail(),
      online: navigator.onLine,
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus(),
      sync: syncState(),
      awake: !!awake.peers,
      ready: !!(root && title && body && features.close),
      features,
    };
  }

  /** A content-free description of the create box, for bug reports. */
  function diagnostics() {
    const describe = (el) => {
      const attrs = ['role', 'aria-label', 'aria-pressed', 'aria-hidden', 'contenteditable', 'data-tooltip-text']
        .filter((a) => el.hasAttribute(a))
        .map((a) => `${a}="${el.getAttribute(a)}"`)
        .join(' ');
      const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
      return `<${el.tagName.toLowerCase()}${cls}${attrs ? ` ${attrs}` : ''}>${isVisible(el) ? '' : ' (hidden)'}`;
    };
    const root = findCreateRoot();
    const lines = [];
    if (root) {
      (function walk(el, depth) {
        if (depth > 7 || lines.length > 160) return;
        if (el.hasAttribute('role') || el.hasAttribute('contenteditable') || depth < 3) lines.push(`${'  '.repeat(depth)}${describe(el)}`);
        for (const child of el.children) walk(child, depth + 1);
      })(root.parentElement || root, 0);
    }
    return { probe: probe(), userAgent: navigator.userAgent, createBox: lines };
  }

  /** Wait until Keep has saved everything that was created so far. */
  async function waitForSync(timeout = 60000) {
    const done = await waitFor(() => {
      settleLedger();
      return ledger.pending.length === 0 && syncState() !== 'syncing';
    }, timeout, 200);
    await flushLedger();
    return { state: done ? syncState() : 'syncing', unsaved: ledger.pending.length };
  }

  /** Every note shown in the list, in page order (pinned first, then newest first). */
  function listedNotes() {
    const create = findCreateRoot();
    const roots = new Set();
    for (const title of $$('[role="textbox"][contenteditable="false"]')) {
      let root = title.closest(KEEP.noteRoot);
      for (let el = title.parentElement; !root && el && el !== document.body; el = el.parentElement) {
        if (el.querySelector('[role="toolbar"]')) root = el;
      }
      if (root && root !== create && isVisible(root)) roots.add(root);
    }
    return [...roots];
  }

  /**
   * The newest notes on the Notes page, as the list shows them. Used after a
   * reload to see which recently created notes made it to Google's servers.
   */
  async function recentNotes({ limit = 30 } = {}) {
    await ensureReady();
    // Right after loading, Keep syncs with Google's servers; only once that is
    // done does its list show what is really saved.
    if (syncState() !== 'unknown') await waitFor(() => syncState() === 'idle', 25000, 150);
    // The list itself fills in over a few moments: wait until it stops changing.
    let cards = [];
    let unchanged = 0;
    await waitFor(() => {
      const now = listedNotes();
      unchanged = now.length === cards.length ? unchanged + 1 : 0;
      cards = now;
      return unchanged >= 5;
    }, 8000, 150);
    return cards.slice(0, limit).map((root) => {
      const title = $('[role="textbox"]', root);
      const pin = findButton('pin', root) || $('[role="toolbar"] [role="button"][aria-pressed]', root);
      const list = $$('[role="checkbox"]', root).length > 0;
      const lines = $$('p, h1, h2', root).filter((el) => !title || !title.contains(el));
      return {
        title: title ? blockText(title) : '',
        text: list ? '' : lines.map(blockText).join('\n'),
        list,
        pinned: !!pin && pin.getAttribute('aria-pressed') === 'true',
      };
    });
  }

  /** Record notes as saved that were found in Keep after a reload. */
  async function acknowledge({ store, keys }) {
    await useStore(store);
    for (const key of keys || []) ledger.saved.add(key);
    await flushLedger();
    return { saved: ledger.saved.size };
  }

  /** Which of these notes are known to be saved in this account? */
  async function confirmed({ store, keys }) {
    await useStore(store);
    settleLedger();
    return { saved: (keys || []).filter((key) => ledger.saved.has(key)), unsaved: ledger.pending.length };
  }

  /* ------------------------------------------------------------------ *
   * Command interface
   * ------------------------------------------------------------------ */
  const commands = {
    ping: () => ({ driver: DRIVER_VERSION }),
    probe,
    diagnostics,
    prepare: async () => {
      await ensureReady();
      return probe();
    },
    stageImage: ({ id, name, type, base64 }) => {
      staged.set(id, base64ToFile(base64, name, type));
      return { staged: staged.size };
    },
    create: (note) => createNote(note),
    reset: async () => ({ discarded: await discardDraft() }),
    waitForSync: ({ timeout } = {}) => waitForSync(timeout),
    confirmed,
    recent: recentNotes,
    acknowledge,
    rest: () => {
      rest();
      return { awake: false };
    },
  };

  async function run(command, args) {
    const handler = commands[command];
    if (!handler) return { ok: false, error: { code: 'unknown-command', message: `Unknown command: ${command}` } };
    try {
      return { ok: true, result: await handler(args || {}) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof DriverError ? error.code : 'unexpected',
          message: String((error && error.message) || error),
          detail: error instanceof DriverError ? error.detail : undefined,
        },
      };
    }
  }

  if (hasRuntime) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.target !== 'keep-driver') return undefined;
      run(message.command, message.args).then(sendResponse);
      return true; // answer asynchronously
    });
  }

  globalThis.__keepDriver = { version: DRIVER_VERSION, run };
})();
