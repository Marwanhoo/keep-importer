// @ts-check
/**
 * The panel's link to the Google Keep tab: finds the tab, injects the page
 * driver when it is not there yet, and sends it commands.
 */

const KEEP_URL = 'https://keep.google.com/';
const KEEP_PATTERN = 'https://keep.google.com/*';
const DRIVER_FILE = 'content/driver.js';

/** An error with a stable `code`, mirroring the driver's own errors. */
export class KeepError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [detail]
   */
  constructor(code, message, detail) {
    super(message);
    this.name = 'KeepError';
    this.code = code;
    this.detail = detail;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class KeepClient {
  /** @type {number | null} */
  tabId = null;

  /**
   * Find a Google Keep tab, preferring the one the person is looking at.
   * @returns {Promise<chrome.tabs.Tab | null>}
   */
  async locate() {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.url && active.url.startsWith(KEEP_URL)) return active;
    const tabs = await chrome.tabs.query({ url: KEEP_PATTERN });
    if (this.tabId != null) {
      const current = tabs.find((tab) => tab.id === this.tabId);
      if (current) return current;
    }
    return tabs.find((tab) => active && tab.windowId === active.windowId) || tabs[0] || null;
  }

  /** Open Google Keep in a new tab. */
  async open() {
    return chrome.tabs.create({ url: KEEP_URL });
  }

  /** Bring the Keep tab to the front of its window. */
  async show() {
    if (this.tabId == null) return;
    try {
      await chrome.tabs.update(this.tabId, { active: true });
    } catch {
      /* the tab is gone; the next command will report it */
    }
  }

  detach() {
    this.tabId = null;
  }

  /**
   * Use this tab from now on, making sure the driver is running in it.
   * @param {chrome.tabs.Tab} tab
   */
  async attach(tab) {
    this.tabId = tab.id ?? null;
    await this.#ensureDriver();
  }

  async #ensureDriver() {
    try {
      await this.#send('ping');
      return;
    } catch {
      /* not injected yet (or the page was reloaded) */
    }
    if (this.tabId == null) throw new KeepError('no-tab', 'Google Keep is not open.');
    try {
      await chrome.scripting.executeScript({ target: { tabId: this.tabId }, files: [DRIVER_FILE] });
    } catch (error) {
      throw new KeepError('disconnected', String(/** @type {any} */ (error).message || error));
    }
    await this.#send('ping');
  }

  /**
   * @param {string} command
   * @param {object} [args]
   */
  async #send(command, args) {
    if (this.tabId == null) throw new KeepError('no-tab', 'Google Keep is not open.');
    let response;
    try {
      response = await chrome.tabs.sendMessage(this.tabId, { target: 'keep-driver', command, args });
    } catch (error) {
      throw new KeepError('disconnected', String(/** @type {any} */ (error).message || error));
    }
    if (!response) throw new KeepError('disconnected', 'Google Keep did not answer.');
    if (!response.ok) throw new KeepError(response.error.code, response.error.message, response.error.detail);
    return response.result;
  }

  /**
   * Run a driver command.
   * @param {string} command
   * @param {object} [args]
   * @returns {Promise<any>}
   */
  call(command, args) {
    return this.#send(command, args);
  }

  /**
   * Try to get the driver back after the tab reloaded or navigated.
   * @returns {Promise<boolean>} false when the tab is gone or no longer on Keep
   */
  async reconnect() {
    if (this.tabId == null) return false;
    try {
      for (let i = 0; i < 40; i++) {
        const tab = await chrome.tabs.get(this.tabId);
        if (!tab.url || !tab.url.startsWith(KEEP_URL)) return false;
        if (tab.status === 'complete') break;
        await delay(500);
      }
      await this.#ensureDriver();
      for (let i = 0; i < 20; i++) {
        const probe = await this.#send('probe');
        if (probe.ready) return true;
        await delay(500);
      }
      return false;
    } catch {
      return false;
    }
  }
}
