// Shared constants and helpers used by both the popup (popup.js) and the
// content script injected into Rumble pages (inject.js).

var RUMBLE_STORAGE_KEY = "rumbleSettings";
var RUMBLE_LANGUAGE_KEY = "rumbleLanguage";
var RUMBLE_LEGACY_STORAGE_KEY = "key"; // used by versions <= 0.2.4 (speed only)

var RUMBLE_DEFAULT_SETTINGS = {
    speed: 1,
    volume: 100,
    playbackEnabled: true,
    resolution: "auto",
    theaterMode: false
};

// "auto"/"highest"/"lowest" are relative to whatever qualities Rumble
// actually offers for a given video; the numeric entries are common target
// heights that get matched to the closest quality the player exposes.
var RUMBLE_RESOLUTION_OPTIONS = ["auto", "highest", "1080", "720", "480", "360", "240", "lowest"];

var RUMBLE_SPEED_MIN = 0.25;
var RUMBLE_SPEED_MAX = 10;
var RUMBLE_VOLUME_MAX = 300;

function rumbleClamp(value, fallback, min, max) {
    var number = parseFloat(value);
    return isNaN(number) ? fallback : Math.min(max, Math.max(min, number));
}

// Older versions could save values that never worked, such as a speed of 0.
function rumbleNormalizeSettings(settings) {
    var speed = parseFloat(settings.speed);
    return {
        speed: speed > 0 ? rumbleClamp(speed, 1, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX) : 1,
        volume: rumbleClamp(settings.volume, 100, 0, RUMBLE_VOLUME_MAX),
        playbackEnabled: settings.playbackEnabled !== false,
        resolution: RUMBLE_RESOLUTION_OPTIONS.indexOf(settings.resolution) === -1 ? "auto" : settings.resolution,
        theaterMode: settings.theaterMode === true
    };
}

// --- Language ------------------------------------------------------------
// chrome.i18n only follows the browser's language, so when another one is
// chosen in the popup its texts are kept in storage, where the content
// script can read them too. "auto" means following the browser.
var RUMBLE_LANGUAGES = [
    { code: "en", name: "English" },
    { code: "pt_BR", name: "Português (Brasil)" },
    { code: "es", name: "Español" },
    { code: "fr", name: "Français" },
    { code: "de", name: "Deutsch" },
    { code: "ru", name: "Русский" },
    { code: "ja", name: "日本語" },
    { code: "ko", name: "한국어" }
];
var RUMBLE_LANGUAGE_AUTO = { code: "auto", texts: {} };
var rumbleLanguage = RUMBLE_LANGUAGE_AUTO;

var rumbleTextCache = {};

// When the extension is updated, pages already open keep running the old
// script without access to it: they go on with the texts read before.
function rumbleText(key) {
    if (chrome.runtime && chrome.runtime.id) rumbleTextCache[key] = chrome.i18n.getMessage(key);
    return rumbleLanguage.texts[key] || rumbleTextCache[key] || "";
}

// Only for extension pages: a website cannot read the translation files.
function rumbleSetLanguage(code) {
    if (code === "auto") {
        rumbleLanguage = RUMBLE_LANGUAGE_AUTO;
        return chrome.storage.local.remove(RUMBLE_LANGUAGE_KEY);
    }
    return fetch(chrome.runtime.getURL("_locales/" + code + "/messages.json")).then(function (response) {
        return response.json();
    }).then(function (messages) {
        var texts = {};
        Object.keys(messages).forEach(function (key) { texts[key] = messages[key].message; });
        rumbleLanguage = { code: code, texts: texts };
        var toSave = {};
        toSave[RUMBLE_LANGUAGE_KEY] = rumbleLanguage;
        return chrome.storage.local.set(toSave);
    });
}

// Wraps chrome.storage.local.get and migrates the legacy single-value
// "key" entry (just a speed number) to the new settings object.
function rumbleGetSettings(callback) {
    chrome.storage.local.get([RUMBLE_STORAGE_KEY, RUMBLE_LEGACY_STORAGE_KEY, RUMBLE_LANGUAGE_KEY], function (result) {
        rumbleLanguage = result[RUMBLE_LANGUAGE_KEY] || RUMBLE_LANGUAGE_AUTO;
        var settings = {};
        for (var prop in RUMBLE_DEFAULT_SETTINGS) {
            settings[prop] = RUMBLE_DEFAULT_SETTINGS[prop];
        }

        if (result[RUMBLE_STORAGE_KEY]) {
            for (var key in result[RUMBLE_STORAGE_KEY]) {
                settings[key] = result[RUMBLE_STORAGE_KEY][key];
            }
        } else if (result[RUMBLE_LEGACY_STORAGE_KEY] !== undefined) {
            var legacySpeed = parseFloat(result[RUMBLE_LEGACY_STORAGE_KEY]);
            if (!isNaN(legacySpeed) && legacySpeed > 0) {
                settings.speed = legacySpeed;
            }
        }

        callback(rumbleNormalizeSettings(settings));
    });
}

function rumbleSaveSettings(settings, callback) {
    var toSave = {};
    toSave[RUMBLE_STORAGE_KEY] = settings;
    chrome.storage.local.set(toSave, function () {
        chrome.storage.local.remove(RUMBLE_LEGACY_STORAGE_KEY, function () {
            callback();
        });
    });
}
