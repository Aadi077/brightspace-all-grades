// Clicking the toolbar icon opens the grades panel.
// If you're already on Brightspace, it opens right there.
// Otherwise it opens Purdue's Brightspace in a new tab.
const DEFAULT_HOST = "https://purdue.brightspace.com";
const BS_RE = /^https:\/\/[^/]+\.(brightspace|desire2learn)\.com\//;

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.url && BS_RE.test(tab.url)) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "toggle-grades" });
      return;
    } catch (_) {
      // Content script not loaded (e.g. login page). Fall through.
    }
    const origin = new URL(tab.url).origin;
    chrome.tabs.update(tab.id, { url: origin + "/d2l/home#all-grades" });
    return;
  }
  chrome.tabs.create({ url: DEFAULT_HOST + "/d2l/home#all-grades" });
});
