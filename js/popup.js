// Logic for the extension popup (index.html).

document.addEventListener("DOMContentLoaded", function () {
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
            case "auto": return rumbleText("resolutionAuto");
            case "highest": return rumbleText("resolutionHighest");
            case "lowest": return rumbleText("resolutionLowest");
            default: return value + "p";
        }
    }

    function updatePresets() {
        presetButtons.forEach(function (preset) {
            preset.button.setAttribute("aria-pressed", String(parseFloat(speedValueInput.value) === preset.speed));
        });
    }

    function renderTexts() {
        var code = rumbleLanguage.code;
        document.title = rumbleText("extName");
        document.documentElement.lang = code === "auto" ? chrome.i18n.getUILanguage() : code.replace("_", "-");
        document.querySelectorAll("[data-text]").forEach(function (el) {
            el.textContent = rumbleText(el.dataset.text);
        });
        Array.from(resolutionSelect.options).forEach(function (option) {
            option.textContent = resolutionOptionLabel(option.value);
        });
        document.getElementById("btc-copy").title = rumbleText("btcCopyTitle");
        languageButton.title = rumbleText("languageLabel");
        languageButton.setAttribute("aria-label", rumbleText("languageLabel"));
        languageButton.querySelector("img").src = flagOf(code);
        languageItems.forEach(function (item) {
            item.button.setAttribute("aria-checked", String(item.code === code));
        });
    }

    // --- Language menu ---
    var languageButton = document.getElementById("language");
    var languageMenu = document.getElementById("language-menu");

    function flagOf(code) {
        return "icons/flags/" + code + ".svg";
    }

    function toggleLanguageMenu(open) {
        languageMenu.hidden = !open;
        languageButton.setAttribute("aria-expanded", String(open));
        if (open) languageMenu.querySelector('[aria-checked="true"]').focus();
    }

    var languageItems = [{ code: "auto" }].concat(RUMBLE_LANGUAGES).map(function (language) {
        var button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitemradio");
        var flag = document.createElement("img");
        flag.src = flagOf(language.code);
        flag.alt = "";
        var name = document.createElement("span");
        // Each language in its own words, so anyone can find theirs.
        if (language.name) name.textContent = language.name;
        else name.dataset.text = "languageAuto";
        button.append(flag, name);
        button.addEventListener("click", function () {
            toggleLanguageMenu(false);
            languageButton.focus();
            rumbleSetLanguage(language.code).then(renderTexts);
        });
        languageMenu.appendChild(button);
        return { code: language.code, button: button };
    });

    languageButton.addEventListener("click", function () { toggleLanguageMenu(languageMenu.hidden); });
    document.addEventListener("click", function (event) {
        if (!event.target.closest(".language")) toggleLanguageMenu(false);
    });
    languageMenu.addEventListener("keydown", function (event) {
        var step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
        if (step) {
            event.preventDefault();
            var buttons = Array.from(languageMenu.children);
            buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
        } else if (event.key === "Escape") {
            event.preventDefault();
            toggleLanguageMenu(false);
            languageButton.focus();
        }
    });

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
            if (value === settings.resolution) option.selected = true;
            resolutionSelect.appendChild(option);
        });
        renderTexts();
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
            showBriefly(saveButton, rumbleText("savedMessage"), rumbleText("saveButton"));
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
    btcCopyButton.addEventListener("click", function () {
        navigator.clipboard.writeText(address).then(function () {
            showBriefly(btcAddress, rumbleText("btcCopied"), address);
        });
    });
});
