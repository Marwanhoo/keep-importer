/**
 * Background service worker.
 *
 * It does two small jobs:
 *  1. opens the importer when the toolbar button is clicked - in the side
 *     panel where the browser has one, in a small window otherwise;
 *  2. keeps time for the page driver while the Google Keep tab is in the
 *     background, where the browser slows a page's own timers down.
 */
const PANEL_PAGE = 'panel/panel.html';

function openPanelOnClick() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(openPanelOnClick);
chrome.runtime.onStartup.addListener(openPanelOnClick);
openPanelOnClick();

// Only reached when the browser did not open the side panel by itself.
chrome.action.onClicked.addListener(async (tab) => {
  if (chrome.sidePanel && chrome.sidePanel.open) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      return;
    } catch {
      /* fall through to a window */
    }
  }
  await chrome.windows.create({ url: chrome.runtime.getURL(PANEL_PAGE), type: 'popup', width: 440, height: 780 });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'sleep') return undefined;
  const ms = Math.min(Math.max(Number(message.ms) || 0, 0), 30000);
  setTimeout(() => sendResponse(true), ms);
  return true; // the answer comes later
});
