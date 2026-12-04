const initVocabCurveSettings = async () => {
    const tgtLangInput = /** @type {?HTMLInputElement} */ (document.getElementById('vocabcurve-tgt-lang'));
    const clearTextsBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vocabcurve-clear-texts'));
    const clearMediaBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vocabcurve-clear-media'));

    // --- Groq translation settings ---
    const groqKeyInput = /** @type {?HTMLInputElement} */ (document.getElementById('vocabcurve-groq-key'));
    const groqModelInput = /** @type {?HTMLInputElement} */ (document.getElementById('vocabcurve-groq-model'));
    const groqTestBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vocabcurve-groq-test'));
    const groqTestResult = document.getElementById('vocabcurve-groq-test-result');

    // --- Backend Connection UI (both top & Anki section indicators) ---
    const backendUrlInput = /** @type {?HTMLInputElement} */ (document.getElementById('vc-backend-url'));
    const reconnectBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vc-backend-reconnect'));
    const statusDot = document.getElementById('vc-backend-status-dot');
    const statusText = document.getElementById('vc-backend-status-text');
    const topStatusIndicator = document.getElementById('vocabcurve-status-indicator');

    function updateBackendStatusUI(online, url) {
        const color = online ? '#4CAF50' : '#f44336';
        const glow = `0 0 8px ${color}`;

        if (statusDot && statusText) {
            statusDot.style.backgroundColor = color;
            statusDot.style.boxShadow = glow;
            statusText.textContent = online
                ? `Online — ${url}`
                : 'Offline — start the backend via start_backend.bat';
            statusText.style.color = color;
        }
        if (topStatusIndicator) {
            topStatusIndicator.style.backgroundColor = color;
            topStatusIndicator.style.boxShadow = glow;
            topStatusIndicator.title = online ? `Online (${url})` : 'Offline';
        }
        if (backendUrlInput && url) {
            backendUrlInput.value = url;
        }
    }

    window.addEventListener('vc-backend-status', (e) => {
        const detail = /** @type {CustomEvent} */ (e).detail;
        if (detail) {
            updateBackendStatusUI(detail.online, detail.url);
        }
    });

    if (backendUrlInput) {
        const initialUrl = window.vocabCurveApi?.baseUrl ||
                           localStorage.getItem('vc-backend-url') ||
                           'http://127.0.0.1:8000/api';
        backendUrlInput.value = initialUrl;

        backendUrlInput.addEventListener('change', async (e) => {
            const raw = /** @type {HTMLInputElement} */ (e.target).value;
            if (window.vocabCurveApi) {
                const normalized = window.vocabCurveApi.setBaseUrl(raw);
                backendUrlInput.value = normalized;
                const isOnline = await window.vocabCurveApi.checkStatus();
                updateBackendStatusUI(isOnline, normalized);
            }
        });
    }

    if (reconnectBtn) {
        reconnectBtn.addEventListener('click', async () => {
            reconnectBtn.textContent = '⌛ Scanning...';
            reconnectBtn.disabled = true;
            try {
                if (window.vocabCurveApi) {
                    await window.vocabCurveApi.rediscover();
                    updateBackendStatusUI(window.vocabCurveApi.isOnline, window.vocabCurveApi.baseUrl);
                }
            } finally {
                reconnectBtn.textContent = '🔍 Auto-discover';
                reconnectBtn.disabled = false;
            }
        });
    }

    if (tgtLangInput) {
        const currentLang = localStorage.getItem('vocabcurve_tgt_lang') || 'rus_Cyrl';
        tgtLangInput.value = currentLang;
        chrome.storage.local.set({ vocabcurve_tgt_lang: currentLang });

        tgtLangInput.addEventListener('change', (e) => {
            const val = /** @type {HTMLInputElement} */ (e.target).value.trim() || 'rus_Cyrl';
            localStorage.setItem('vocabcurve_tgt_lang', val);
            chrome.storage.local.set({ vocabcurve_tgt_lang: val });
        });
    }

    if (groqKeyInput) {
        groqKeyInput.value = localStorage.getItem('vocabcurve_groq_api_key') || '';
        groqKeyInput.addEventListener('change', (e) => {
            const val = /** @type {HTMLInputElement} */ (e.target).value.trim();
            if (val) {
                localStorage.setItem('vocabcurve_groq_api_key', val);
            } else {
                localStorage.removeItem('vocabcurve_groq_api_key');
            }
            if (groqTestResult) groqTestResult.textContent = '';
        });
    }

    if (groqModelInput) {
        groqModelInput.value = localStorage.getItem('vocabcurve_groq_model') || '';
        groqModelInput.addEventListener('change', (e) => {
            const val = /** @type {HTMLInputElement} */ (e.target).value.trim();
            if (val) {
                localStorage.setItem('vocabcurve_groq_model', val);
            } else {
                localStorage.removeItem('vocabcurve_groq_model');
            }
            window.groqTranslator?.clearCache?.();
            if (groqTestResult) groqTestResult.textContent = '';
        });
    }

    if (groqTestBtn) {
        groqTestBtn.addEventListener('click', async () => {
            const setResult = (text, color) => {
                if (!groqTestResult) return;
                groqTestResult.textContent = text;
                groqTestResult.style.color = color;
            };

            groqTestBtn.disabled = true;
            const viaGroq = Boolean(window.groqTranslator && window.groqTranslator.isConfigured);
            setResult(viaGroq ? '⌛ Calling Groq...' : '⌛ Calling backend...', 'inherit');

            try {
                const res = await window.vocabCurveApi.translateSentence('Good morning', 'en', 'de');
                if (res.status === 'success') {
                    const via = viaGroq ? 'Groq direct' : 'backend';
                    setResult(`✅ "${res.translation}" (via ${via})`, '#4CAF50');
                } else {
                    setResult(`❌ ${res.message}`, '#f44336');
                }
            } catch (err) {
                setResult(`❌ ${err.message}`, '#f44336');
            } finally {
                groqTestBtn.disabled = false;
            }
        });
    }

    if (clearTextsBtn) {
        clearTextsBtn.addEventListener('click', async () => {
            const res = await window.vocabCurveApi.clearTextsCache();
            if (res.status === 'success') {
                alert(`Successfully cleared ${res.removed} text cache files.`);
            } else {
                alert(`Failed to clear text cache: ${res.message}`);
            }
        });
    }

    if (clearMediaBtn) {
        clearMediaBtn.addEventListener('click', async () => {
            const res = await window.vocabCurveApi.clearMediaCache();
            if (res.status === 'success') {
                alert(`Successfully cleared ${res.removed} media cache files (images/tts).`);
            } else {
                alert(`Failed to clear media cache: ${res.message}`);
            }
        });
    }

    // Sync Yomitan's Anki server & API key inputs with VocabCurve Anki client
    const ankiServerInput = /** @type {?HTMLInputElement} */ (document.querySelector('[data-setting="anki.server"]'));
    if (ankiServerInput) {
        ankiServerInput.addEventListener('change', () => {
            const val = ankiServerInput.value.trim();
            if (val) {
                localStorage.setItem('vc-anki-server', val);
            } else {
                localStorage.removeItem('vc-anki-server');
            }
        });
    }
    const ankiKeyInput = /** @type {?HTMLInputElement} */ (document.getElementById('anki-api-key-input'));
    if (ankiKeyInput) {
        ankiKeyInput.addEventListener('change', () => {
            const val = ankiKeyInput.value.trim();
            if (val) {
                localStorage.setItem('vc-anki-key', val);
            } else {
                localStorage.removeItem('vc-anki-key');
            }
        });
    }

    // --- Anki Settings Enhancement ---
    const deckSelect = /** @type {?HTMLSelectElement} */ (document.getElementById('vc-anki-deck'));
    const modelSelect = /** @type {?HTMLSelectElement} */ (document.getElementById('vc-anki-model'));
    const refreshBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vc-anki-refresh'));
    const babbelBtn = /** @type {?HTMLButtonElement} */ (document.getElementById('vc-anki-setup-babbel'));
    const presetSelect = /** @type {?HTMLSelectElement} */ (document.getElementById('vc-anki-preset'));
    const fieldSelects = /** @type {NodeListOf<HTMLSelectElement>} */ (document.querySelectorAll('.vc-field-select'));

    /**
     * @param {HTMLSelectElement} selectEl
     * @param {string[]} values
     * @param {?string} selectedVal
     * @param {boolean} [includeNone]
     */
    function populateSelectOptions(selectEl, values, selectedVal, includeNone = false) {
        const fragment = document.createDocumentFragment();
        if (includeNone) {
            fragment.appendChild(new Option('(None)', ''));
        }
        for (let i = 0, ii = values.length; i < ii; i++) {
            const item = values[i];
            const opt = new Option(item, item, false, item === selectedVal);
            fragment.appendChild(opt);
        }
        selectEl.textContent = '';
        selectEl.appendChild(fragment);
    }

    async function refreshFields(modelName) {
        if (!modelName) return;
        try {
            const fields = await window.vocabCurveApi.getAnkiModelFields(modelName);
            fieldSelects.forEach((select) => {
                const savedField = localStorage.getItem(select.id);
                populateSelectOptions(select, fields, savedField, true);
            });
        } catch (err) {
            console.warn('[VocabCurve] Failed to fetch fields:', err);
        }
    }

    async function refreshAnkiData(showErrorAlert = false) {
        if (!deckSelect || !modelSelect || !window.vocabCurveApi) return;

        try {
            const [decks, models] = await Promise.all([
                window.vocabCurveApi.getAnkiDecks(),
                window.vocabCurveApi.getAnkiModels()
            ]);

            const savedDeck = localStorage.getItem('vc-anki-deck');
            const savedModel = localStorage.getItem('vc-anki-model');

            populateSelectOptions(deckSelect, decks, savedDeck);
            if (!savedDeck && decks.length > 0) {
                localStorage.setItem('vc-anki-deck', decks[0]);
            }

            populateSelectOptions(modelSelect, models, savedModel);
            if (!savedModel && models.length > 0) {
                localStorage.setItem('vc-anki-model', models[0]);
            }

            if (modelSelect.value) {
                await refreshFields(modelSelect.value);
            }
        } catch (err) {
            if (showErrorAlert) {
                console.error('[VocabCurve] Failed to fetch Anki data:', err);
                alert('Could not connect to Anki. Make sure Anki is running with AnkiConnect installed.');
            }
        }
    }

    async function applyBabbelPreset(enableAutoSync = false) {
        const targetModel = 'Vocabitan Babbel V3';
        await window.vocabCurveApi.createBabbelModel();
        await refreshAnkiData(false);

        if (modelSelect) {
            modelSelect.value = targetModel;
            localStorage.setItem('vc-anki-model', targetModel);
        }
        await refreshFields(targetModel);

        const mappings = {
            'vc-anki-field-word': 'Word',
            'vc-anki-field-dictionary': 'DictionaryInfo',
            'vc-anki-field-translation': 'Translation',
            'vc-anki-field-sentence-translation': 'SentenceTranslation',
            'vc-anki-field-sentence': 'Context',
            'vc-anki-field-image': 'Image',
            'vc-anki-field-word-tts': 'WordAudio',
            'vc-anki-field-sentence-tts': 'ContextAudio'
        };
        for (const [id, val] of Object.entries(mappings)) {
            const el = /** @type {?HTMLSelectElement} */ (document.getElementById(id));
            if (el) {
                el.value = val;
                localStorage.setItem(id, val);
            }
        }

        const toggles = [
            'vc-anki-export-word', 'vc-anki-export-dictionary', 'vc-anki-export-translation',
            'vc-anki-export-sentence-translation', 'vc-anki-export-sentence', 'vc-anki-export-image',
            'vc-anki-export-word-tts', 'vc-anki-export-sentence-tts'
        ];
        if (enableAutoSync) {
            toggles.push('vc-anki-auto-sync');
        }
        for (const id of toggles) {
            const el = /** @type {?HTMLInputElement} */ (document.getElementById(id));
            if (el) {
                el.checked = true;
                localStorage.setItem(id, 'true');
            }
        }
    }

    function applyMinimalPreset() {
        const mappings = {
            'vc-anki-field-word': 'Word',
            'vc-anki-field-dictionary': '',
            'vc-anki-field-translation': '',
            'vc-anki-field-sentence': 'Context',
            'vc-anki-field-image': '',
            'vc-anki-field-word-tts': 'Audio',
            'vc-anki-field-sentence-tts': ''
        };
        for (const [id, val] of Object.entries(mappings)) {
            const el = /** @type {?HTMLSelectElement} */ (document.getElementById(id));
            if (el) {
                el.value = val;
                localStorage.setItem(id, val || '(None)');
            }
        }

        const active = ['vc-anki-export-word', 'vc-anki-export-word-tts'];
        const inactive = ['vc-anki-export-dictionary', 'vc-anki-export-translation', 'vc-anki-export-image'];
        for (const id of active) {
            const el = /** @type {?HTMLInputElement} */ (document.getElementById(id));
            if (el) el.checked = true;
            localStorage.setItem(id, 'true');
        }
        for (const id of inactive) {
            const el = /** @type {?HTMLInputElement} */ (document.getElementById(id));
            if (el) el.checked = false;
            localStorage.setItem(id, 'false');
        }

        alert('Minimalist Preset Applied (Manual Model Selection may be required if fields differ).');
    }

    if (presetSelect) {
        presetSelect.value = localStorage.getItem('vc-anki-preset') || 'manual';

        presetSelect.addEventListener('change', async (e) => {
            const preset = /** @type {HTMLSelectElement} */ (e.target).value;
            localStorage.setItem('vc-anki-preset', preset);

            if (preset === 'babbel-v3') {
                if (!confirm('Apply "Babbel V3" preset? This will create/update Note Type "Vocabitan Babbel V3" in Anki and auto-configure all fields. Continue?')) {
                    presetSelect.value = 'manual';
                    localStorage.setItem('vc-anki-preset', 'manual');
                    return;
                }
                presetSelect.disabled = true;
                try {
                    await applyBabbelPreset(false);
                    alert('Babbel V3 Preset Applied!');
                } catch (err) {
                    console.error('Babbel preset error:', err);
                    alert('Failed to apply Babbel preset. Is Anki open?');
                    presetSelect.value = 'manual';
                    localStorage.setItem('vc-anki-preset', 'manual');
                } finally {
                    presetSelect.disabled = false;
                }
            } else if (preset === 'minimal') {
                applyMinimalPreset();
            }
        });
    }

    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('vc-anki-refresh-requested'));
            void refreshAnkiData(true);
        });
    }

    if (babbelBtn) {
        babbelBtn.addEventListener('click', async () => {
            if (!confirm('This will create/update Note Type "Vocabitan Babbel V3" in your Anki and configure all settings to match the Babbel-style layout. Continue?')) {
                return;
            }
            babbelBtn.disabled = true;
            babbelBtn.textContent = '⌛ Creating...';
            try {
                await applyBabbelPreset(true);
                window.dispatchEvent(new CustomEvent('vc-anki-refresh-requested'));
                babbelBtn.textContent = '✅ Setup Complete!';
                setTimeout(() => { babbelBtn.textContent = '✨ Setup Babbel-Style'; }, 3000);
                alert('Babbel-style mode configured successfully!');
            } catch (err) {
                console.error('[VocabCurve] Babbel setup failed:', err);
                alert('Failed to setup Babbel-style: ' + err.message);
                babbelBtn.textContent = '❌ Failed';
                setTimeout(() => { babbelBtn.textContent = '✨ Setup Babbel-Style'; }, 3000);
            } finally {
                babbelBtn.disabled = false;
            }
        });
    }

    if (deckSelect) {
        deckSelect.addEventListener('change', (e) => {
            localStorage.setItem('vc-anki-deck', /** @type {HTMLSelectElement} */ (e.target).value);
        });
    }

    if (modelSelect) {
        modelSelect.addEventListener('change', async (e) => {
            const val = /** @type {HTMLSelectElement} */ (e.target).value;
            localStorage.setItem('vc-anki-model', val);
            await refreshFields(val);
        });
    }

    fieldSelects.forEach((select) => {
        select.addEventListener('change', (e) => {
            localStorage.setItem(select.id, /** @type {HTMLSelectElement} */ (e.target).value);
        });
    });

    // Preserve boolean toggles
    const boolSettings = [
        'vc-anki-export-word', 'vc-anki-export-dictionary', 'vc-anki-export-translation',
        'vc-anki-export-sentence-translation', 'vc-anki-export-sentence',
        'vc-anki-export-image', 'vc-anki-export-word-tts', 'vc-anki-export-sentence-tts',
        'vc-anki-allow-duplicate', 'vc-anki-auto-sync'
    ];
    for (const id of boolSettings) {
        const el = /** @type {?HTMLInputElement} */ (document.getElementById(id));
        if (el) {
            const saved = localStorage.getItem(id);
            if (saved !== null) {
                el.checked = (saved === 'true');
            } else {
                // Persist initial HTML default so popup/search pages read identical state
                localStorage.setItem(id, String(el.checked));
            }
            el.addEventListener('change', (e) => {
                localStorage.setItem(id, String(/** @type {HTMLInputElement} */ (e.target).checked));
            });
        }
    }

    // Preserve voice select dropdowns
    const voiceLangs = ['en', 'es', 'de', 'ru', 'pl'];
    for (const lang of voiceLangs) {
        const id = `vc-tts-voice-${lang}`;
        const el = /** @type {?HTMLSelectElement} */ (document.getElementById(id));
        if (el) {
            const saved = localStorage.getItem(id);
            if (saved !== null) el.value = saved;
            el.addEventListener('change', (e) => {
                localStorage.setItem(id, /** @type {HTMLSelectElement} */ (e.target).value.trim());
            });
        }
    }

    // TTS Voice Testing (shared Audio instance so clicks never overlap)
    /** @type {?HTMLAudioElement} */
    let testAudio = null;
    const testPhrases = {
        en: 'Testing the selected English voice.',
        es: 'Probando la voz española seleccionada.',
        de: 'Testen der ausgewählten deutschen Stimme.',
        ru: 'Проверка выбранного русского голоса.',
        pl: 'Testowanie wybranego polskiego głosu.'
    };

    document.querySelectorAll('.vc-tts-test-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            const buttonEl = /** @type {HTMLButtonElement} */ (e.currentTarget);
            const lang = buttonEl.getAttribute('data-lang') || 'en';
            const text = testPhrases[lang] || 'Test';

            try {
                buttonEl.textContent = '⌛';
                const voiceSelect = /** @type {?HTMLSelectElement} */ (document.getElementById(`vc-tts-voice-${lang}`));
                const currentVoice = voiceSelect?.value || '';
                const url = await window.vocabCurveApi.generateTTS(text, 'test', lang, false, currentVoice);
                if (testAudio) {
                    testAudio.pause();
                } else {
                    testAudio = new Audio();
                }
                testAudio.src = url;
                await testAudio.play();
                buttonEl.textContent = '▶️';
            } catch (err) {
                console.error('[VocabCurve] TTS Test failed:', err);
                buttonEl.textContent = '❌';
                setTimeout(() => { buttonEl.textContent = '▶️'; }, 2000);
            }
        });
    });

    // Run initial backend check & silent Anki list load in parallel without blocking Settings page
    void Promise.allSettled([
        window.vocabCurveApi ? window.vocabCurveApi.checkStatus() : Promise.resolve(false),
        refreshAnkiData(false)
    ]);
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void initVocabCurveSettings(); }, { once: true });
} else {
    void initVocabCurveSettings();
}
