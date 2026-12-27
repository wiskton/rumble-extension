// Logic for the extension popup (index.html).

document.addEventListener("DOMContentLoaded", function () {
    var extName = chrome.i18n.getMessage("extName");
    document.title = extName;
    document.documentElement.lang = chrome.i18n.getUILanguage();
    document.getElementById("app-title").textContent = extName;
    document.getElementById("label-playback-feature").textContent = chrome.i18n.getMessage("playbackFeatureLabel");
    document.getElementById("label-speed").textContent = chrome.i18n.getMessage("speedLabel");
    document.getElementById("label-volume").textContent = chrome.i18n.getMessage("volumeLabel");
    document.getElementById("label-resolution").textContent = chrome.i18n.getMessage("resolutionLabel");
    document.getElementById("label-theater").textContent = chrome.i18n.getMessage("theaterLabel");
    document.getElementById("btsend").textContent = chrome.i18n.getMessage("saveButton");
    document.getElementById("footer-support-label").textContent = chrome.i18n.getMessage("footerSupportLabel");
    document.getElementById("footer-follow-label").textContent = chrome.i18n.getMessage("footerFollowLabel");
    document.getElementById("footer-credit-label").textContent = chrome.i18n.getMessage("footerCredit");

    var playbackEnabledToggle = document.getElementById("rumble_playback_enabled");
    var speedSlider = document.getElementById("rumble_speed");
    var speedValueInput = document.getElementById("rumble_speed_value");
    var volumeSlider = document.getElementById("rumble_volume");
    var volumeValueInput = document.getElementById("rumble_volume_value");
    var resolutionSelect = document.getElementById("rumble_resolution");
    var theaterToggle = document.getElementById("rumble_theater");
    var saveButton = document.getElementById("btsend");
    var presetButtons = [1, 1.25, 1.5, 1.75, 2].map(function (speed) {
        var button = document.createElement("button");
        button.type = "button";
        button.textContent = speed + "x";
        button.addEventListener("click", function () {
            setPairValue(speedSlider, speedValueInput, speed, 1, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX);
            updatePresets();
        });
        document.getElementById("speed-presets").appendChild(button);
        return { speed: speed, button: button };
    });

    function resolutionOptionLabel(value) {
        switch (value) {
            case "auto": return chrome.i18n.getMessage("resolutionAuto");
            case "highest": return chrome.i18n.getMessage("resolutionHighest");
            case "lowest": return chrome.i18n.getMessage("resolutionLowest");
            default: return value + "p";
        }
    }

    function updatePresets() {
        presetButtons.forEach(function (preset) {
            preset.button.setAttribute("aria-pressed", String(parseFloat(speedValueInput.value) === preset.speed));
        });
    }

    // Keeps a range input and its numeric readout in sync in both
    // directions (dragging the slider updates the number, typing in the
    // number moves the slider), shared by the speed and volume controls.
    function bindSliderPair(slider, numberInput, min, max) {
        slider.addEventListener("input", function () {
            numberInput.value = slider.value;
        });
        numberInput.addEventListener("input", function () {
            var value = parseFloat(numberInput.value);
            if (!isNaN(value)) {
                slider.value = Math.min(max, Math.max(min, value));
            }
        });
    }

    function setPairValue(slider, numberInput, value, fallback, min, max) {
        slider.value = numberInput.value = rumbleClamp(value, fallback, min, max);
    }

    function updatePlaybackDisabledState() {
        var enabled = playbackEnabledToggle.checked;
        [speedSlider, speedValueInput, volumeSlider, volumeValueInput].forEach(function (el) {
            el.disabled = !enabled;
        });
        presetButtons.forEach(function (preset) { preset.button.disabled = !enabled; });
        document.querySelectorAll(".playback-control").forEach(function (el) {
            el.classList.toggle("is-disabled", !enabled);
        });
    }

    playbackEnabledToggle.addEventListener("change", updatePlaybackDisabledState);
    bindSliderPair(speedSlider, speedValueInput, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX);
    bindSliderPair(volumeSlider, volumeValueInput, 0, RUMBLE_VOLUME_MAX);
    [speedSlider, speedValueInput].forEach(function (el) { el.addEventListener("input", updatePresets); });

    rumbleGetSettings(function (settings) {
        playbackEnabledToggle.checked = settings.playbackEnabled !== false;
        theaterToggle.checked = settings.theaterMode;
        setPairValue(speedSlider, speedValueInput, settings.speed, 1, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX);
        setPairValue(volumeSlider, volumeValueInput, settings.volume, 100, 0, RUMBLE_VOLUME_MAX);
        updatePresets();
        updatePlaybackDisabledState();

        RUMBLE_RESOLUTION_OPTIONS.forEach(function (value) {
            var option = document.createElement("option");
            option.value = value;
            option.textContent = resolutionOptionLabel(value);
            if (value === settings.resolution) option.selected = true;
            resolutionSelect.appendChild(option);
        });
    });

    saveButton.addEventListener("click", function () {
        var settings = {
            speed: rumbleClamp(speedValueInput.value, 1, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX),
            volume: rumbleClamp(volumeValueInput.value, 100, 0, RUMBLE_VOLUME_MAX),
            playbackEnabled: playbackEnabledToggle.checked,
            resolution: resolutionSelect.value,
            theaterMode: theaterToggle.checked
        };
        // Show what is actually saved when something out of range was typed.
        setPairValue(speedSlider, speedValueInput, settings.speed, 1, RUMBLE_SPEED_MIN, RUMBLE_SPEED_MAX);
        setPairValue(volumeSlider, volumeValueInput, settings.volume, 100, 0, RUMBLE_VOLUME_MAX);
        updatePresets();

        rumbleSaveSettings(settings, function () {
            showBriefly(saveButton, chrome.i18n.getMessage("savedMessage"), chrome.i18n.getMessage("saveButton"));
        });
    });

    // Confirms on the very control that was clicked, then puts its text back.
    var restoreTimers = new Map();
    function showBriefly(el, message, original) {
        el.textContent = message;
        clearTimeout(restoreTimers.get(el));
        restoreTimers.set(el, setTimeout(function () { el.textContent = original; }, 1800));
    }

    var btcCopyButton = document.getElementById("btc-copy");
    var btcAddress = document.getElementById("btc-address");
    var address = btcAddress.textContent.trim();
    btcCopyButton.title = chrome.i18n.getMessage("btcCopyTitle");
    btcCopyButton.addEventListener("click", function () {
        navigator.clipboard.writeText(address).then(function () {
            showBriefly(btcAddress, chrome.i18n.getMessage("btcCopied"), address);
        });
    });
});
