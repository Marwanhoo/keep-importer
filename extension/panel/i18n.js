// @ts-check
/**
 * Text and number formatting for the panel, in the browser's language.
 */

const api = typeof chrome !== 'undefined' && chrome.i18n ? chrome.i18n : null;

export const locale = api ? api.getUILanguage() : 'en';

/**
 * @param {string} key message name from `_locales`
 * @param {...(string | number)} substitutions values for `$1`, `$2`, …
 */
export function t(key, ...substitutions) {
  const message = api ? api.getMessage(key, substitutions.map(String)) : '';
  return message || key;
}

/** @param {string} key */
export function has(key) {
  return !!(api && api.getMessage(key));
}

/** Fill in every `data-i18n` element and set the page language and direction. */
export function applyTranslations(root = document) {
  document.documentElement.lang = locale;
  document.documentElement.dir = api && api.getMessage('@@bidi_dir') === 'rtl' ? 'rtl' : 'ltr';
  document.title = t('extName');
  for (const element of root.querySelectorAll('[data-i18n]')) {
    element.textContent = t(/** @type {HTMLElement} */ (element).dataset.i18n || '');
  }
}

// Western digits in every language: they are what the rest of the browser and
// Google Keep itself show, and they keep counts easy to compare.
const numbers = new Intl.NumberFormat(locale, { numberingSystem: 'latn' });
const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', numberingSystem: 'latn' });

/** @param {number} value */
export const formatNumber = (value) => numbers.format(value);

/** @param {number} timestamp epoch milliseconds */
export const formatDate = (timestamp) => dates.format(timestamp);

/** @param {number} seconds */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t('durSeconds', Math.max(1, s));
  const minutes = Math.round(s / 60);
  if (minutes < 60) return t('durMinutes', minutes);
  return t('durHours', Math.floor(minutes / 60), minutes % 60);
}
