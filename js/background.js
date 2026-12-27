// chrome.downloads and the toolbar badge are only reachable from extension
// pages/background, not from the content script injected into rumble.com,
// so inject.js relays download requests here, and the current speed is
// also mirrored onto the toolbar icon from here.

(function () {
    "use strict";

    if (typeof importScripts === "function") {
        // Chrome's MV3 service worker doesn't get common.js for free the way
        // Firefox's MV2 background page does (see manifest-firefox.json's
        // "background.scripts" list) - it has to be imported explicitly here.
        importScripts("common.js");
    }

    // chrome.action (MV3) vs. chrome.browserAction (MV2/Firefox).
    var rumbleToolbarAction = chrome.action || chrome.browserAction;

    function updateSpeedBadge(settings) {
        if (!settings.playbackEnabled) {
            // Kept as literal "OFF" rather than a translated string - toolbar
            // badges have very little room, and some locales' equivalent word
            // wouldn't fit.
            rumbleToolbarAction.setBadgeText({ text: "OFF" });
            rumbleToolbarAction.setBadgeBackgroundColor({ color: "#6b7280" });
            return;
        }

        rumbleToolbarAction.setBadgeText({ text: settings.speed + "x" });
        rumbleToolbarAction.setBadgeBackgroundColor({ color: "#85c742" });
    }

    rumbleGetSettings(updateSpeedBadge);

    chrome.storage.onChanged.addListener(function () {
        rumbleGetSettings(updateSpeedBadge);
    });

    // An update may bring better or new texts for the chosen language.
    chrome.runtime.onInstalled.addListener(function () {
        rumbleGetSettings(function () { rumbleSetLanguage(rumbleLanguage.code); });
    });

    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
        if (!message || message.type !== "rumbleDownloadVideo") return;

        chrome.downloads.download(
            { url: message.url, filename: message.filename, saveAs: false },
            function (downloadId) {
                var error = chrome.runtime.lastError;
                if (error) {
                    sendResponse({ ok: false, error: error.message });
                } else {
                    sendResponse({ ok: true, downloadId: downloadId });
                }
            }
        );

        return true; // keep the message channel open for the async sendResponse
    });
})();
