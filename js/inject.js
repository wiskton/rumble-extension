// Content script injected into rumble.com pages.
// Applies the saved playback speed and (best effort) video resolution,
// and keeps the small "speed" badge under the player up to date.
//
// Rumble is a single-page app: navigating between videos does not reload
// this script, so everything here is written to keep working across
// client-side navigation (MutationObserver + delegated events) instead of
// running once at page load like the original version did.

(function () {
    "use strict";

    // Read before anything else runs (see loadSettings, at the end).
    var currentSettings = null;

    function formatBadgeText(settings) {
        var text = rumbleText("badgePrefix") + ": " + settings.speed + "x";
        var volume = Number(settings.volume);
        if (volume && volume !== 100) {
            text += " · " + volume + "%";
        }
        return text;
    }

    function insertOrUpdateBadge() {
        var container = document.querySelector(".video-footer-buttons");
        if (!container) return;

        var badge = container.querySelector(".rumbles-count");
        if (!currentSettings.playbackEnabled) {
            if (badge) badge.remove();
            return;
        }
        if (!badge) {
            badge = document.createElement("span");
            badge.className = "rumbles-count";
            container.appendChild(badge);
        }
        // Only written when it changes: every write is a DOM mutation, which
        // would wake up the page observer below, forever.
        var text = formatBadgeText(currentSettings);
        if (badge.textContent !== text) badge.textContent = text;
    }

    // --- Speed and volume -----------------------------------------------
    // Rumble may reset both while a video starts, so they are applied again
    // whenever the page changes - but only until the viewer picks another
    // value in the player itself. From then on that choice is respected until
    // the next video, or until the settings are saved again.
    var videoStates = new WeakMap();
    var START_GRACE_MS = 1500;
    var INPUT_WINDOW_MS = 1000;
    var lastInputAt = -Infinity;
    var pointerIsDown = false;

    function videoSource(video) {
        return video.currentSrc || video.src;
    }

    function stateOf(video) {
        var state = videoStates.get(video);
        if (!state) {
            state = { key: "", startedAt: 0, userSpeed: false, userVolume: false, speedChanged: false, originalVolume: null };
            videoStates.set(video, state);
        }
        return state;
    }

    function refreshState(video) {
        var state = stateOf(video);
        var key = videoSource(video) + "::" + settingsSignature(currentSettings);
        if (state.key !== key) {
            state.key = key;
            state.startedAt = performance.now();
            state.userSpeed = false;
            state.userVolume = false;
        }
        return state;
    }

    function viewerJustActed(state) {
        var now = performance.now();
        return now - state.startedAt > START_GRACE_MS && (pointerIsDown || now - lastInputAt < INPUT_WINDOW_MS);
    }

    function applySpeed(video, state) {
        if (!currentSettings.playbackEnabled) {
            // Undo our own speed once, then leave the player alone.
            if (state.speedChanged) video.playbackRate = 1;
            state.speedChanged = false;
            return;
        }
        if (state.userSpeed) return;
        if (video.playbackRate !== currentSettings.speed) video.playbackRate = currentSettings.speed;
        state.speedChanged = currentSettings.speed !== 1;
    }

    // A plain <video>.volume only ever attenuates (0-1); it cannot boost
    // audio past its original loudness. Going above 100% requires routing
    // the element's audio through a Web Audio GainNode instead. That
    // routing is only set up the first time a given video is actually
    // boosted past 100%, and reused afterwards (createMediaElementSource
    // can only ever be called once per <video> and cannot be undone).
    var audioContext = null;
    var boostIsWaiting = false;
    var videoGainNodes = new WeakMap();

    // Browsers output silence when audio from another site, loaded without
    // CORS, goes through Web Audio. Those videos keep their normal volume.
    function canRouteAudio(video) {
        var src = videoSource(video);
        if (src.indexOf("blob:") === 0 || video.crossOrigin !== null) return true;
        try { return new URL(src).origin === location.origin; } catch (e) { return false; }
    }

    function boostVolume(video, gain) {
        var existing = videoGainNodes.get(video);
        if (existing) {
            existing.gain.value = gain;
            return;
        }
        if (!canRouteAudio(video)) return;

        // Browsers only allow new audio after an interaction with the page, or
        // where they already let videos start with sound.
        var activation = navigator.userActivation;
        boostIsWaiting = !(!activation || activation.hasBeenActive || (!video.paused && !video.muted));
        if (boostIsWaiting) return;

        // Routing before the context is running would mute the video.
        audioContext = audioContext || new AudioContext();
        audioContext.resume().then(function () {
            if (!videoGainNodes.has(video)) {
                var node = audioContext.createGain();
                audioContext.createMediaElementSource(video).connect(node);
                node.connect(audioContext.destination);
                videoGainNodes.set(video, node);
            }
            videoGainNodes.get(video).gain.value = gain;
        }).catch(function (e) {
            debugLog("volume: could not set up a Web Audio gain node", e);
        });
    }

    function applyVolume(video, state) {
        var percent = currentSettings.playbackEnabled ? currentSettings.volume : 100;
        var node = videoGainNodes.get(video);
        if (percent <= 100 && node) node.gain.value = 1;

        if (percent === 100) {
            // Neutral: keep whatever volume the viewer uses on Rumble.
            if (state.originalVolume !== null) video.volume = state.originalVolume;
            state.originalVolume = null;
            return;
        }

        if (!state.userVolume) {
            if (state.originalVolume === null) state.originalVolume = video.volume;
            var volume = Math.min(1, percent / 100);
            if (video.volume !== volume) video.volume = volume;
        }
        if (percent > 100) boostVolume(video, percent / 100);
    }

    function applyPlayback(video) {
        var state = refreshState(video);
        applySpeed(video, state);
        applyVolume(video, state);
    }

    // --- Driving Rumble's own settings menu --------------------------------
    // The extension always sets video.playbackRate directly first (fast and
    // reliable). On top of that, it also clicks the matching row in Rumble's
    // own Speed/Quality menu, so the player's own UI (checkmark, current
    // value shown) stays in sync, and so the resolution actually changes
    // (that one Rumble does not expose through the <video> element at all,
    // it has to be done through its menu).
    //
    // The rows only exist while the settings menu is open (reported and first
    // solved by john-okeefe): opening it creates them, closing it destroys
    // them. So the menu is opened with its panel hidden (css/inject.css), the
    // matching rows are clicked, and it is closed again. The value in use is
    // read from the section headers ("Speed 2x", "Quality 6.1 mbps"), to avoid
    // clicking what is already selected - a quality click reloads the stream.
    // Everything here fails silently if Rumble changes its markup; the speed
    // itself still works, since it is set directly on the <video>.

    // For troubleshooting: run localStorage.rumbleToolkitDebug = 1 in the
    // console of a rumble.com page and reload it to see what was skipped.
    function debugLog(message, detail) {
        if (localStorage.getItem("rumbleToolkitDebug")) console.log("[Rumble Toolkit] " + message, detail);
    }

    // Rumble's controls may only listen for pointer/mouse-down style events
    // rather than a plain "click", so a full press-and-release sequence is
    // dispatched instead of relying on el.click() alone.
    function simulateClick(el) {
        var rect = el.getBoundingClientRect();
        var x = rect.left + rect.width / 2;
        var y = rect.top + rect.height / 2;
        var base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };

        ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (type) {
            var EventType = type.indexOf("pointer") === 0 ? PointerEvent : MouseEvent;
            el.dispatchEvent(new EventType(type, base));
        });
    }

    function normalizeMenuText(raw) {
        return raw.trim();
    }

    // Only the player is ever searched: the rest of the page (comments, chat)
    // can contain list items with the same text. Theater mode moves the player
    // to another container.
    function playerContainers() {
        return ["videoPlayer", "theaterVideoPlayer"].map(function (id) {
            return document.getElementById(id);
        }).filter(Boolean);
    }

    // Ads play in a <video> of their own inside the player (#pac), with the
    // real one paused: neither the menu nor theater mode is meant for them.
    function isPlayerVideo(video) {
        return !video.closest("#pac") && playerContainers().some(function (c) { return c.contains(video); });
    }

    function adIsPlaying() {
        return Array.from(document.querySelectorAll("#pac video")).some(function (ad) { return !ad.paused; });
    }

    function menuItems(pattern) {
        var results = [];
        playerContainers().forEach(function (container) {
            container.querySelectorAll("li").forEach(function (el) {
                var text = normalizeMenuText(el.textContent);
                if (el.children.length <= 3 && pattern.test(text)) results.push({ el: el, text: text });
            });
        });
        return results;
    }

    // Rumble translates its player, so nothing here can depend on English.
    var NORMAL_WORDS = "normale?|обычн\\S*|標準|보통";
    var AUTO_WORDS = "auto|automátic[oa]|automatique|automatisch|авто\\S*|自動|자동";
    var SPEED_ITEM_PATTERN = new RegExp("^(" + NORMAL_WORDS + "|\\d+(?:[.,]\\d+)?\\s*[x×])$", "i");
    // Section headers: a name followed by the value in use ("Velocidade 1×").
    var SPEED_HEADER_PATTERN = new RegExp("^\\D+?(" + NORMAL_WORDS + "|\\d+(?:[.,]\\d+)?\\s*[x×])$", "i");
    var QUALITY_HEADER_PATTERN = new RegExp("^\\D+?(" + AUTO_WORDS + "|[\\d.,]+\\s*[km]bps)$", "i");
    var SETTINGS_TITLE_PATTERN = /settings|configura|ajustes|paramètres|réglages|einstellung|impostazioni|настройк|設定|설정/i;
    var THEATER_TITLE_PATTERN = /theat(er|re)|teatro|cinema|cinéma|kino|театр|кино|シアター|영화관|극장/i;

    // Rumble's quality menu lists rows like "auto", "1280x720, 2.1 mbps" or
    // "640x360, 220 kbps" - not "720p" as one might expect, so entries are
    // matched by that WIDTHxHEIGHT, BITRATE UNIT shape (confirmed by
    // inspecting the actual menu) instead of a "###p" pattern.
    var QUALITY_ITEM_PATTERN = new RegExp("^(" + AUTO_WORDS + "|\\d+\\s*[x×]\\s*\\d+\\s*,\\s*[\\d.,]+\\s*[km]bps)$", "i");
    var QUALITY_RESOLUTION_PATTERN = /^\d+\s*[x×]\s*(\d+)\s*,\s*([\d.,]+)\s*([km]bps)$/i;

    function parseSpeedText(text) {
        if (!/^\d/.test(text)) return 1;
        return parseFloat(text.replace(",", ".").replace(/[x×]/gi, ""));
    }

    function parseQualityCandidate(text) {
        if (!/^\d/.test(text)) {
            return { isAuto: true, height: -1, bitrateKbps: 0 };
        }
        var match = text.match(QUALITY_RESOLUTION_PATTERN);
        var height = parseInt(match[1], 10);
        var rate = parseFloat(match[2].replace(",", "."));
        var bitrateKbps = /^k/i.test(match[3]) ? rate : rate * 1000;
        return { isAuto: false, height: height, bitrateKbps: bitrateKbps };
    }

    // Exact matches only: clicking 2x for a chosen 2.25x would slow the video.
    function pickSpeedItem(candidates, speed) {
        return candidates.filter(function (c) { return Math.abs(parseSpeedText(c.text) - speed) < 0.001; })[0] || null;
    }

    function pickQualityItem(candidates, preference) {
        var parsed = candidates.map(function (candidate) {
            var info = parseQualityCandidate(candidate.text);
            info.el = candidate.el;
            info.text = candidate.text;
            return info;
        });

        if (preference === "auto") return parsed.filter(function (p) { return p.isAuto; })[0] || null;

        var withHeights = parsed.filter(function (p) { return !p.isAuto; });
        if (!withHeights.length) return null;

        // Same resolution can appear more than once at different bitrates
        // (e.g. two 640x360 rows) - prefer the higher bitrate for a given height.
        withHeights.sort(function (x, y) {
            if (y.height !== x.height) return y.height - x.height;
            return y.bitrateKbps - x.bitrateKbps;
        });

        if (preference === "highest") return withHeights[0];
        if (preference === "lowest") return withHeights[withHeights.length - 1];

        var target = parseInt(preference, 10);

        var best = withHeights[0];
        var bestDiff = Math.abs(best.height - target);
        for (var j = 1; j < withHeights.length; j++) {
            var diff = Math.abs(withHeights[j].height - target);
            if (diff < bestDiff) {
                best = withHeights[j];
                bestDiff = diff;
            }
        }
        return best;
    }

    function titledElements(pattern) {
        var found = [];
        playerContainers().forEach(function (container) {
            container.querySelectorAll("[title], [aria-label]").forEach(function (el) {
                // Links and long texts are other videos, not player buttons.
                var name = el.getAttribute("title") || el.getAttribute("aria-label") || "";
                if (name.length <= 40 && !el.closest("a") && pattern.test(name)) found.push(el);
            });
        });
        return found;
    }

    // In a language not listed above, the button is learned when the viewer
    // opens the menu: it is the one around the rows.
    var learnedSettingsButton = null;

    function findSettingsButton() {
        var row = menuItems(SPEED_ITEM_PATTERN)[0];
        if (row) learnedSettingsButton = row.el.closest("[title], [aria-label]");
        if (learnedSettingsButton && learnedSettingsButton.isConnected) return learnedSettingsButton;
        return titledElements(SETTINGS_TITLE_PATTERN)[0] || null;
    }

    // The click handler sits on the icon wrapper inside the gear, and events
    // only travel upwards, so the click has to start at the icon itself.
    function clickSettingsButton(gear) {
        // The rows live inside the gear too, each with an icon of its own.
        var icon = Array.from(gear.querySelectorAll("svg")).find(function (svg) { return !svg.closest("li"); });
        simulateClick(icon || gear.firstElementChild || gear);
    }

    function menuIsOpen() {
        return menuItems(SPEED_ITEM_PATTERN).length > 0 || menuItems(QUALITY_ITEM_PATTERN).length > 0;
    }

    function menuHeader(pattern, itemPattern) {
        var found = null;
        playerContainers().forEach(function (container) {
            container.querySelectorAll("li").forEach(function (el) {
                var text = normalizeMenuText(el.textContent);
                var match = text.length <= 40 && !itemPattern.test(text) && pattern.exec(text);
                if (match) found = found || { el: el, value: match[1] };
            });
        });
        return found;
    }

    function qualityIsInUse(item) {
        var header = menuHeader(QUALITY_HEADER_PATTERN, QUALITY_ITEM_PATTERN);
        if (!header) return false;
        if (item.isAuto) return !/^\d/.test(header.value);
        return item.text.toLowerCase().split(/,\s*/).pop() === header.value.toLowerCase();
    }

    // Rumble only updates this text for speeds picked in its own menu. With
    // the menu open, show the real one, including those it does not offer.
    function showRealSpeed(video) {
        var header = menuHeader(SPEED_HEADER_PATTERN, SPEED_ITEM_PATTERN);
        if (!header || parseSpeedText(header.value) === video.playbackRate) return;
        var nodes = document.createTreeWalker(header.el, NodeFilter.SHOW_TEXT);
        while (nodes.nextNode()) {
            var text = nodes.currentNode.nodeValue;
            if (text.trim().endsWith(header.value)) {
                nodes.currentNode.nodeValue = text.replace(header.value, video.playbackRate + "×");
            }
        }
    }

    var MENU_STEP_MS = 300;
    var MENU_MAX_STEPS = 60;
    var SYNCING_ATTRIBUTE = "data-rumble-ext-syncing";
    var menuSync = null;

    // What was already asked from Rumble's menu, per <video> and page. Keyed by
    // page and not by file, because choosing a quality changes the file: a
    // quality the viewer picks by hand must not be overridden.
    var menuDone = new WeakMap();

    function syncMenu(video) {
        if (!findSettingsButton() || !isPlayerVideo(video)) return;

        var done = menuDone.get(video);
        if (!done || done.page !== location.pathname) {
            done = { page: location.pathname, speed: 1, resolution: "auto" };
            menuDone.set(video, done);
        }
        var speed = currentSettings.playbackEnabled ? currentSettings.speed : 1;
        var pending = {
            quality: done.resolution !== currentSettings.resolution,
            speed: done.speed !== speed
        };
        if (menuSync || (!pending.quality && !pending.speed)) return;

        done.speed = speed;
        done.resolution = currentSettings.resolution;
        var sync = menuSync = { steps: 0, opens: 0, openedByUs: false, gear: null, cancelled: false };
        var wasPlaying = !video.paused;

        function finish() {
            if (sync.gear && !sync.cancelled && sync.gear.isConnected && menuIsOpen()) clickSettingsButton(sync.gear);
            if (sync.gear) sync.gear.removeAttribute(SYNCING_ATTRIBUTE);
            menuSync = null;
            if (wasPlaying && video.paused && !sync.cancelled && video.isConnected) {
                video.play().catch(function () {});
            }
            applyPlayback(video);
            // Settings or page may have changed meanwhile.
            if (video.isConnected) syncMenu(video);
        }

        function step() {
            var pageChanged = location.pathname !== done.page;
            if (sync.cancelled || pageChanged || !video.isConnected || sync.steps++ > MENU_MAX_STEPS) return finish();

            if (!menuIsOpen()) {
                if (!pending.quality && !pending.speed) return finish();
                // Rows are only complete once the video has loaded.
                if (video.readyState > 0) {
                    if (sync.opens++ > 5) return finish();
                    if (sync.gear) sync.gear.removeAttribute(SYNCING_ATTRIBUTE);
                    sync.gear = findSettingsButton();
                    if (!sync.gear) return finish();
                    sync.gear.setAttribute(SYNCING_ATTRIBUTE, "");
                    sync.openedByUs = true;
                    clickSettingsButton(sync.gear);
                }
                return void setTimeout(step, MENU_STEP_MS);
            }

            // Opened by the viewer: wait until they are done with it.
            if (!sync.openedByUs) return void setTimeout(step, MENU_STEP_MS);

            // Quality first, since it reloads the video and resets the speed.
            if (pending.quality) {
                var item = pickQualityItem(menuItems(QUALITY_ITEM_PATTERN), done.resolution);
                if (item) {
                    pending.quality = false;
                    if (!qualityIsInUse(item)) simulateClick(item.el);
                } else if (sync.steps > MENU_MAX_STEPS / 4) {
                    pending.quality = false;
                }
                return void setTimeout(step, MENU_STEP_MS);
            }
            if (pending.speed) {
                pending.speed = false;
                var row = pickSpeedItem(menuItems(SPEED_ITEM_PATTERN), done.speed);
                if (row) simulateClick(row.el);
                return void setTimeout(step, MENU_STEP_MS);
            }
            finish();
        }
        step();
    }

    function settingsSignature(settings) {
        return settings.playbackEnabled + "|" + settings.speed + "|" + settings.volume + "|" + settings.resolution;
    }

    // --- Download button -------------------------------------------------
    // Rumble has no "download" action of its own. Rather than guessing at
    // markup, this button is built using the exact classes Rumble itself
    // uses for its action-row buttons (".round-button.media-by-actions-button",
    // taken from inspecting the real "Comentários" button), so it matches
    // the site's current look without any custom CSS here. It's inserted
    // right after the channel's Follow button (".js-media-subscribe" - a
    // functional JS-hook class, which tends to be far more stable across
    // redesigns than styling class names).
    //
    // content scripts have no access to chrome.downloads directly, so the
    // actual download is requested from the background script.

    var FOLLOW_BUTTON_SELECTOR = ".js-media-subscribe";
    // Shorts uses a completely different component (a vertical action rail
    // of <span class="rum-shorts__screen__action">, each wrapping a custom
    // <rum-icon name="...">) instead of the watch page's Follow/action-row
    // buttons. The rum-icon's "name" attribute is what actually identifies
    // which action a given item is - "data-vote" looked promising at first
    // but turned out to be shared by both Like and Dislike (both read
    // data-vote="false" until the viewer actually votes), which duplicated
    // the download button. "shorts__comments" is unique to Comments.
    var SHORTS_COMMENTS_ICON_SELECTOR = 'rum-icon[name="shorts__comments"]';
    var SHORTS_ACTION_CLASS = "rum-shorts__screen__action";
    var DOWNLOAD_BUTTON_CLASS = "rumble-ext-download-btn";

    // On a normal watch page there is exactly one Follow button and one
    // <video> on the whole page. On the Shorts feed, though, many cards
    // (each with their own action rail and <video>) are mounted at once,
    // so every download button needs to be tied to *its own* card's video,
    // not just "whatever <video> is on the page". downloadButtonAnchors
    // maps each inserted button to the original page element it was
    // anchored next to (Follow button / Like action); findCardScope then
    // walks up from that anchor to the nearest ancestor containing a
    // <video> - the smallest card-like wrapper around it. The scope is
    // resolved fresh every time (not cached) because Shorts cards can
    // mount their <video> lazily, after the button itself was inserted.
    var downloadButtonAnchors = new WeakMap();

    function findCardScope(anchorEl) {
        var el = anchorEl.parentElement;
        for (var i = 0; i < 20 && el; i++) {
            if (el.querySelector("video")) return el;
            el = el.parentElement;
        }
        return document;
    }

    function resolveDownloadScope(button) {
        var anchor = downloadButtonAnchors.get(button);
        return anchor ? findCardScope(anchor) : document;
    }

    function buildDownloadButton() {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "round-button media-by-actions-button " + DOWNLOAD_BUTTON_CLASS;

        var label = rumbleText("downloadButton");
        button.title = label;

        var svgNS = "http://www.w3.org/2000/svg";
        var svg = document.createElementNS(svgNS, "svg");
        svg.setAttribute("width", "16");
        svg.setAttribute("height", "16");
        svg.setAttribute("viewBox", "0 0 16 16");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "1.5");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        var path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", "M8 2V10M8 10L11 7M8 10L5 7M3 13H13");
        svg.appendChild(path);

        button.appendChild(svg);
        button.appendChild(document.createTextNode(label));
        button.addEventListener("click", handleDownloadClick, true);
        return button;
    }

    // Icon-only counterpart for the Shorts action rail - a <button> would
    // not match that rail's layout, so this mirrors the shape of a
    // ".rum-shorts__screen__action" item (span + inline SVG) instead. Size
    // and centering are set explicitly since the original relies on a
    // build-hashed class for that, which can't be reused here (they live in
    // css/inject.css). A square
    // 24x24 viewBox (matching the explicit width/height) keeps the icon
    // from being stretched, unlike the mismatched 16x17 one used earlier.
    function buildShortsDownloadAction() {
        var action = document.createElement("span");
        action.className = "rum-shorts__screen__action " + DOWNLOAD_BUTTON_CLASS;
        action.setAttribute("role", "button");
        action.tabIndex = 0;
        action.title = rumbleText("downloadButton");

        var svgNS = "http://www.w3.org/2000/svg";
        var svg = document.createElementNS(svgNS, "svg");
        svg.setAttribute("width", "24");
        svg.setAttribute("height", "24");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "2");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        var path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", "M12 3V15M12 15L8 11M12 15L16 11M4 21H20");
        svg.appendChild(path);
        action.appendChild(svg);

        action.addEventListener("click", handleDownloadClick, true);
        action.addEventListener("keydown", function (event) {
            if (event.key === "Enter" || event.key === " ") handleDownloadClick(event);
        });
        return action;
    }

    // Single source of truth for "is there an actual file behind this
    // <video> to download": live streams report an Infinity (or, before
    // metadata loads, NaN) duration, and both live streams and archived
    // replays of a live are served as blob: (MediaSource/HLS), which
    // points at a MediaSource object rather than a real file. A regular
    // VOD has a finite duration and a plain, direct currentSrc.
    function isDownloadableVideo(video) {
        if (!video || !isFinite(video.duration)) return false;
        var src = videoSource(video);
        return src !== "" && src.indexOf("blob:") !== 0;
    }

    function currentVideoDownloadUrl(scope) {
        var video = scope.querySelector("video");
        return isDownloadableVideo(video) ? videoSource(video) : "";
    }

    // Hidden entirely (not just disabled) whenever there's nothing
    // downloadable, so it never shows up on lives or live replays -
    // checked per-button, against that button's own card scope.
    function updateAllDownloadButtonsState() {
        var buttons = document.querySelectorAll("." + DOWNLOAD_BUTTON_CLASS);
        for (var i = 0; i < buttons.length; i++) {
            var button = buttons[i];
            var scope = resolveDownloadScope(button);
            var downloadable = isDownloadableVideo(scope.querySelector("video"));
            button.classList.toggle("is-unavailable", !downloadable);
            button.disabled = !downloadable;
        }
    }

    function sanitizeFilename(name) {
        var cleaned = name.replace(/\s*-\s*Rumble\s*$/i, "").trim();
        // Browsers refuse names with these characters, or with dots or spaces
        // at either end.
        cleaned = cleaned.replace(/[\\/:*?"<>|~\x00-\x1f\u200b-\u200f\u202a-\u202e]+/g, "_").slice(0, 150);
        cleaned = cleaned.replace(/^[._\s]+|[.\s]+$/g, "");
        return cleaned || "rumble-video";
    }

    function guessExtension(url) {
        var match = /\.(mp4|webm|m4v|mov|mkv|ogv)(?:[?#]|$)/i.exec(url);
        return match ? match[1].toLowerCase() : "mp4";
    }

    function handleDownloadClick(event) {
        event.preventDefault();
        event.stopPropagation();

        var button = event.currentTarget;
        if (button.disabled || button.dataset.rumbleDownloading === "1") return;

        var scope = resolveDownloadScope(button);
        var url = currentVideoDownloadUrl(scope);
        if (!url) {
            debugLog("download: no direct video URL available", document.title);
            window.alert(rumbleText("downloadUnavailable"));
            return;
        }

        var filename = sanitizeFilename(document.title) + "." + guessExtension(url);
        button.dataset.rumbleDownloading = "1";

        function finish(ok) {
            button.dataset.rumbleDownloading = "0";
            if (!ok) window.alert(failedMessage);
        }

        // Fallback text: after an update, open pages lose access to the extension.
        var failedMessage = "Download failed. Reload the page and try again.";

        try {
            chrome.runtime.sendMessage({ type: "rumbleDownloadVideo", url: url, filename: filename }, function (response) {
                finish(!chrome.runtime.lastError && response.ok);
            });
            failedMessage = rumbleText("downloadFailed");
        } catch (e) {
            finish(false);
        }
    }

    // Rumble redraws parts of the page and can drop the button while keeping
    // the element it was next to, so what counts is the button being there.
    var insertedButtons = new WeakMap();

    function hasButton(anchor) {
        var button = insertedButtons.get(anchor);
        return !!(button && button.isConnected && button.parentNode === anchor.parentNode);
    }

    function attachButton(anchor, button, before) {
        var old = insertedButtons.get(anchor);
        if (old) old.remove();
        insertedButtons.set(anchor, button);
        downloadButtonAnchors.set(button, anchor);
        anchor.parentNode.insertBefore(button, before);
    }

    function insertDownloadButtons() {
        document.querySelectorAll(FOLLOW_BUTTON_SELECTOR).forEach(function (follow) {
            if (follow.parentNode && !hasButton(follow)) attachButton(follow, buildDownloadButton(), follow.nextSibling);
        });

        document.querySelectorAll(SHORTS_COMMENTS_ICON_SELECTOR).forEach(function (icon) {
            var comments = icon.closest("." + SHORTS_ACTION_CLASS);
            if (comments && comments.parentNode && !hasButton(comments)) attachButton(comments, buildShortsDownloadAction(), comments);
        });

        updateAllDownloadButtonsState();
    }

    // --- Theater mode ----------------------------------------------------
    // Rumble's own button is clicked once per page, so a viewer who leaves
    // theater mode is not put back in it until the next video.
    var theater = { page: "", tries: 0, clickedAt: -Infinity, done: false, enteredByUs: false, timer: 0 };

    // Several signs, because missing it would make the retries below close
    // what the first click opened.
    function theaterIsActive() {
        var moved = document.getElementById("theaterVideoPlayer");
        return document.body.classList.contains("theater-mode") || !!(moved && moved.querySelector("video"));
    }

    // Rumble's theater icon is a 26x22 rectangle in every language, so it
    // identifies the button when its name is not one we know.
    function theaterButtonsByIcon() {
        var found = [];
        playerContainers().forEach(function (container) {
            container.querySelectorAll('svg[viewBox="0 0 26 22"]').forEach(function (icon) {
                var button = icon.closest("[title], [aria-label]");
                found.push(button && container.contains(button) ? button : icon.parentElement);
            });
        });
        return found;
    }

    // As with the gear, the click handler can sit on the icon inside the
    // button, so the icon is tried first and the button itself afterwards.
    function clickTheaterButton(attempt) {
        // Outside the player only exact names count: titles of other videos
        // on the page may well mention a theater.
        var exact = document.querySelectorAll('[title="Toggle theater mode" i], [data-js="theater-mode-toggle"]');
        var targets = [];
        var buttons = Array.from(new Set(titledElements(THEATER_TITLE_PATTERN).concat(Array.from(exact))));
        if (!buttons.length) buttons = theaterButtonsByIcon();
        buttons.filter(function (button) {
            // Only the button's own display counts: Rumble hides the whole
            // control bar while the mouse is still, and clicks work anyway.
            return getComputedStyle(button).display !== "none";
        }).forEach(function (button) {
            var icon = button.querySelector("svg");
            if (icon) targets.push(icon);
            targets.push(button);
        });
        if (!targets.length) return false;
        simulateClick(targets[attempt % targets.length]);
        return true;
    }

    // Returns true while the player may still be about to move.
    function syncTheater(video) {
        if (!currentSettings.theaterMode) {
            // Switched off in the popup: undo it only if it was our doing.
            if (theater.enteredByUs && theaterIsActive()) clickTheaterButton(0);
            theater.enteredByUs = false;
            theater.page = "";
            return false;
        }
        if (!isPlayerVideo(video) || adIsPlaying()) return false;
        if (theater.page !== location.pathname) {
            theater.page = location.pathname;
            theater.tries = 0;
            theater.done = false;
        }
        if (theater.done || document.fullscreenElement) return false;
        if (theaterIsActive()) {
            theater.done = true;
            return false;
        }
        // The viewer acted after our click: they may have just left it.
        if (theater.tries > 5 || (theater.tries > 0 && lastInputAt > theater.clickedAt)) {
            theater.done = true;
            return false;
        }
        // Checked again shortly after, since the button can be on the page
        // before it works.
        if (performance.now() - theater.clickedAt > 700 && clickTheaterButton(theater.tries)) {
            theater.tries++;
            theater.clickedAt = performance.now();
            theater.enteredByUs = true;
        }
        if (theater.tries === 0) return false; // no button here (yet)
        // A single timer, however many videos are asking for it.
        clearTimeout(theater.timer);
        theater.timer = setTimeout(syncWithPage, 800);
        return true;
    }

    // --- Wiring --------------------------------------------------------

    function syncVideo(video) {
        applyPlayback(video);
        if (!menuSync && !syncTheater(video)) syncMenu(video);
    }

    function syncWithPage() {
        insertOrUpdateBadge();
        insertDownloadButtons();
        document.querySelectorAll("video").forEach(function (video) {
            if (!video.paused) syncVideo(video);
            if (!menuSync && isPlayerVideo(video)) showRealSpeed(video);
        });
    }

    function start() {
        // Media events do not bubble, but they do fire during the capture phase,
        // so one listener on document covers any video Rumble adds later on.
        function onVideoEvent(type, handler) {
            document.addEventListener(type, function (event) {
                if (event.target && event.target.tagName === "VIDEO") handler(event.target);
            }, true);
        }

        onVideoEvent("play", function (video) {
            syncVideo(video);
            insertOrUpdateBadge();
            insertDownloadButtons();
        });
        onVideoEvent("loadedmetadata", function (video) {
            applyPlayback(video);
            updateAllDownloadButtonsState();
        });
        onVideoEvent("ratechange", function (video) {
            var state = stateOf(video);
            if (video.playbackRate !== currentSettings.speed && viewerJustActed(state)) state.userSpeed = true;
        });
        onVideoEvent("volumechange", function (video) {
            var state = stateOf(video);
            if (video.volume !== Math.min(1, currentSettings.volume / 100) && viewerJustActed(state)) state.userVolume = true;
        });

        // Tells the viewer's own changes from Rumble's. Clicks this script
        // dispatches are not "trusted", so they never count.
        ["pointerdown", "pointerup", "pointercancel", "keydown", "wheel"].forEach(function (type) {
            window.addEventListener(type, function (event) {
                if (!event.isTrusted) return;
                lastInputAt = performance.now();
                if (type === "pointerdown") pointerIsDown = true;
                if (type === "pointerup" || type === "pointercancel") pointerIsDown = false;

                // The viewer reached for the menu while it was open and hidden.
                if (type === "pointerdown" && menuSync && menuIsOpen() && menuSync.openedByUs && menuSync.gear.contains(event.target)) {
                    clickSettingsButton(menuSync.gear);
                    menuSync.gear.removeAttribute(SYNCING_ATTRIBUTE);
                    menuSync.cancelled = true;
                }

                // After this event the browser allows the volume boost.
                if (boostIsWaiting) setTimeout(syncWithPage, 100);
            }, { capture: true, passive: true });
        });

        // At most once every 400ms, and never postponed: a live chat changes the
        // page non-stop, and waiting for it to calm down would mean never running.
        var syncScheduled = false;
        new MutationObserver(function () {
            if (syncScheduled) return;
            syncScheduled = true;
            setTimeout(function () {
                syncScheduled = false;
                syncWithPage();
            }, 400);
        }).observe(document.documentElement, { childList: true, subtree: true });
    }

    function loadSettings() {
        var previousLanguage = rumbleLanguage.code;
        rumbleGetSettings(function (settings) {
            if (rumbleLanguage.code !== previousLanguage) {
                // Put back in the new language right below.
                document.querySelectorAll("." + DOWNLOAD_BUTTON_CLASS).forEach(function (button) { button.remove(); });
            }
            var first = currentSettings === null;
            currentSettings = settings;
            if (first) start();
            insertOrUpdateBadge();
            insertDownloadButtons();
            document.querySelectorAll("video").forEach(syncVideo);
        });
    }

    chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === "local" && (changes[RUMBLE_STORAGE_KEY] || changes[RUMBLE_LANGUAGE_KEY])) loadSettings();
    });
    loadSettings();
})();
