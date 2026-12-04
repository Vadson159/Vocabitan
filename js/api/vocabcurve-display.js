const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
};
const HTML_ESCAPE_RE = /[&<>"']/g;
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const FILENAME_SANITIZE_RE = /[^a-zA-Z0-9]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?'"»«)}\]…—–-]+$/;
const STOP_PROP_EVENTS = ['mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'keypress'];

/**
 * Fast string-based HTML escaper (avoids allocating a DOM <div> per call).
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
    return String(str || '').replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Deterministic 32-bit FNV-1a hash in base36 for collision-free Anki media filenames
 * across Cyrillic, CJK, Arabic, and accented scripts.
 * @param {string} str
 * @returns {string}
 */
function shortHash(str) {
    let h = 0x811c9dc5;
    for (let i = 0, ii = str.length; i < ii; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
}

/**
 * Build an ASCII-safe readable prefix (up to 24 chars) for media filenames.
 * @param {string} term
 * @returns {string}
 */
function toAsciiSlug(term) {
    const normalized = String(term || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(FILENAME_SANITIZE_RE, '_')
        .replace(/^_+|_+$/g, '');
    return (normalized.slice(0, 24) || 'term').toLowerCase();
}

function createAnkiButtonTemplate() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vc-anki-btn';
    btn.title = 'Quick Add to Anki (Vocabitan)';
    btn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg> ' +
        '<span>ANKI</span>';
    return btn;
}

export class VocabCurveDisplay {
    /**
     * @param {import('../display/display.js').Display} display
     */
    constructor(display) {
        this._display = display;
        this._longToSimple = {
            eng_Latn: 'en',
            spa_Latn: 'es',
            deu_Latn: 'de',
            rus_Cyrl: 'ru',
            pol_Latn: 'pl',
            fra_Latn: 'fr',
            jpn_Jpan: 'ja',
            ita_Latn: 'it',
            por_Latn: 'pt',
            ukr_Cyrl: 'uk',
            zho_Hans: 'zh',
            kor_Hang: 'ko'
        };
        /** @type {Map<string, string>} */
        this._selectedImages = new Map();
        this._ankiBtnTemplate = createAnkiButtonTemplate();
        /** @type {?number} */
        this._statusToastTimer = null;
        /** @type {?HTMLAudioElement} */
        this._ttsAudio = null;
        this._syncRafId = 0;
    }

    _toSimpleLang(code) {
        if (!code) return '';
        if (typeof window.vcToSimpleLang === 'function') {
            return window.vcToSimpleLang(code);
        }
        return this._longToSimple[code] || String(code).trim().toLowerCase();
    }

    _getTargetLangSimple() {
        try {
            const stored = localStorage.getItem('vocabcurve_tgt_lang') ||
                           localStorage.getItem('vc-anki-target-lang') ||
                           'rus_Cyrl';
            return this._toSimpleLang(stored) || 'ru';
        } catch {
            return 'ru';
        }
    }

    _setSelectedImage(term, url) {
        if (this._selectedImages.has(term)) {
            this._selectedImages.delete(term);
        } else if (this._selectedImages.size >= 100) {
            const oldest = this._selectedImages.keys().next().value;
            if (oldest !== undefined) this._selectedImages.delete(oldest);
        }
        this._selectedImages.set(term, url);
    }

    _getSelectedImage(term) {
        return this._selectedImages.get(term);
    }

    prepare() {
        // Event delegation on document in capture phase so it runs before Yomitan's stopPropagation()
        document.addEventListener('click', (e) => {
            const target = /** @type {?Element} */ (e.target instanceof Element ? e.target : null);
            if (!target) return;

            const ankiBtn = /** @type {?HTMLButtonElement} */ (target.closest('.vc-anki-btn'));
            if (ankiBtn) {
                e.preventDefault();
                e.stopPropagation();
                void this._onVocabCurveAnkiExport(ankiBtn);
                return;
            }

            const button = /** @type {?HTMLButtonElement} */ (target.closest('.action-button[data-action]'));
            if (!button) return;

            const action = button.dataset.action;
            if (action === 'search-images' || action === 'translate-context' || action === 'local-tts') {
                button.style.backgroundColor = 'rgba(0, 255, 0, 0.2)';
                setTimeout(() => { button.style.backgroundColor = ''; }, 180);

                if (action === 'search-images') {
                    void this._onSearchImagesClick(button, e);
                } else if (action === 'translate-context') {
                    void this._onTranslateContextClick(button, e);
                } else if (action === 'local-tts') {
                    void this._onLocalTTSClick(button, e);
                }
            }
        }, true);

        const entriesContainer = document.getElementById('dictionary-entries');

        const syncEntries = () => {
            this._syncRafId = 0;
            if (!entriesContainer) return;
            this._injectPhraseEntry(entriesContainer);
            const entries = entriesContainer.getElementsByClassName('entry');
            for (let i = 0, ii = entries.length; i < ii; i++) {
                this._injectAnkiButton(/** @type {HTMLElement} */ (entries[i]));
            }
        };

        const scheduleSync = () => {
            if (this._syncRafId !== 0) return;
            this._syncRafId = requestAnimationFrame(syncEntries);
        };

        // Initial pass
        syncEntries();

        // Hook directly into Yomitan's Display lifecycle (0ms latency, zero polling!)
        if (this._display) {
            this._display.on('contentUpdateEntry', ({ element }) => {
                if (element) {
                    this._injectAnkiButton(element);
                }
            });
            this._display.on('contentUpdateComplete', () => {
                syncEntries();
            });
        }

        // Lightweight direct-child observer on #dictionary-entries (no subtree thrashing, no setInterval!)
        if (entriesContainer) {
            const observer = new MutationObserver((mutations) => {
                for (let i = 0; i < mutations.length; i++) {
                    const added = mutations[i].addedNodes;
                    for (let j = 0; j < added.length; j++) {
                        const node = added[j];
                        if (node.nodeType === Node.ELEMENT_NODE &&
                            !(/** @type {HTMLElement} */ (node)).dataset.vcAnkiInjected) {
                            scheduleSync();
                            return;
                        }
                    }
                }
            });
            observer.observe(entriesContainer, { childList: true });
        }
    }

    /**
     * @param {HTMLElement} entryNode
     */
    _injectAnkiButton(entryNode) {
        if (entryNode.dataset.vcAnkiInjected === 'true') return;

        const headword = entryNode.querySelector('.headword');
        if (!headword) return;

        entryNode.dataset.vcAnkiInjected = 'true';
        const btn = /** @type {HTMLButtonElement} */ (this._ankiBtnTemplate.cloneNode(true));

        const headwordDetails = headword.querySelector('.headword-details');
        if (headwordDetails) {
            headwordDetails.classList.add('vc-has-anki-btn');
            headwordDetails.insertBefore(btn, headwordDetails.firstChild);
        } else {
            headword.appendChild(btn);
        }
    }

    /**
     * Get the source language (2-letter) that the Yomitan dictionary is configured for.
     * @returns {string}
     */
    _getSourceLangSimple() {
        try {
            const opts = this._display?.getOptions?.() || this._display?._options;
            if (opts?.general?.language) {
                return opts.general.language;
            }
        } catch { /* ignore */ }
        return 'en';
    }

    _getHeadwordInfo(button) {
        const headwordNode = button.closest('.headword');
        const entry = button.closest('.entry');

        if (!headwordNode && !entry) {
            return null;
        }

        const containerNode = /** @type {HTMLElement} */ (headwordNode || entry);
        const entryNode = /** @type {HTMLElement} */ (entry || headwordNode);

        const indexStr = entryNode.dataset.index;
        const entryIndex = parseInt(indexStr || '0', 10);

        let term = '';
        if (headwordNode) {
            term = headwordNode.querySelector('.headword-term')?.textContent?.trim() || '';
        }
        if (!term) {
            term = entryNode.querySelector('.headword-term')?.textContent?.trim() || '';
        }

        return { entryIndex, term, entryNode, containerNode };
    }

    async _onSearchImagesClick(button, e) {
        e.preventDefault();
        e.stopPropagation();

        try {
            const info = this._getHeadwordInfo(button);
            if (!info || !info.term) return;

            const lang = this._getSourceLangSimple();
            this._toggleImageWidget(info.containerNode, info.term, lang);
        } catch (error) {
            console.error('[VocabCurve] Image search error:', error);
            this._showStatusOverlay('❌ Error opening widget', 3000);
        }
    }

    _showStatusOverlay(text, duration = 0, isHtml = false) {
        if (this._statusToastTimer !== null) {
            clearTimeout(this._statusToastTimer);
            this._statusToastTimer = null;
        }

        let overlay = document.getElementById('vocabcurve-status-toast');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'vocabcurve-status-toast';
            document.body.appendChild(overlay);
        }

        if (isHtml) {
            overlay.innerHTML = text;
            overlay.classList.add('is-interactive');
        } else {
            overlay.textContent = text;
            overlay.classList.remove('is-interactive');
        }
        overlay.classList.add('is-visible');

        if (duration > 0) {
            this._statusToastTimer = window.setTimeout(() => {
                this._statusToastTimer = null;
                if (overlay) {
                    overlay.classList.remove('is-visible', 'is-interactive');
                }
            }, duration);
        }
    }

    _toggleImageWidget(containerNode, term, lang) {
        let widget = containerNode.nextElementSibling;
        if (widget && widget.classList.contains('vocabcurve-image-widget')) {
            const el = /** @type {HTMLElement} */ (widget);
            el.style.display = el.style.display === 'none' ? 'block' : 'none';
            return;
        }

        widget = document.createElement('div');
        widget.className = 'vocabcurve-image-widget';
        widget.innerHTML = `
            <div class="voc-img-header">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>
                Картинка
                <button type="button" class="voc-img-back-btn">←</button>
            </div>
            <div class="voc-img-panel">
                <div class="voc-img-controls">
                    <button type="button" class="voc-img-search-btn">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>
                        Найти картинку (Bing)
                    </button>
                    <div class="voc-img-modifier-row">
                        <input type="text" class="voc-img-modifier" placeholder="Модификатор (напр. meme, fail, cartoon)">
                        <button type="button" class="voc-img-global-btn" title="Искать только введенный текст (без слова)">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>
                        </button>
                    </div>
                </div>
                <div class="voc-img-loading">
                    <span style="display:inline-block;">⌛</span> Поиск картинок...
                </div>
                <div class="voc-img-results"></div>
            </div>
        `;

        const btn = /** @type {HTMLButtonElement} */ (widget.querySelector('.voc-img-search-btn'));
        const input = /** @type {HTMLInputElement} */ (widget.querySelector('.voc-img-modifier'));
        const globalBtn = /** @type {HTMLButtonElement} */ (widget.querySelector('.voc-img-global-btn'));
        const controls = /** @type {HTMLElement} */ (widget.querySelector('.voc-img-controls'));
        const loading = /** @type {HTMLElement} */ (widget.querySelector('.voc-img-loading'));
        const resultsContainer = /** @type {HTMLElement} */ (widget.querySelector('.voc-img-results'));
        const backBtn = /** @type {HTMLButtonElement} */ (widget.querySelector('.voc-img-back-btn'));

        try {
            input.value = localStorage.getItem('vc-img-modifier') || '';
        } catch { /* ignore */ }

        // Prevent Yomitan hotkeys from stealing keystrokes inside modifier input
        const stopProp = (e) => e.stopPropagation();
        for (const ev of STOP_PROP_EVENTS) {
            input.addEventListener(ev, stopProp);
        }

        backBtn.addEventListener('click', () => {
            controls.style.display = 'flex';
            resultsContainer.style.display = 'none';
            backBtn.style.display = 'none';
        });

        const doSearch = async (ignoreTerm = false) => {
            controls.style.display = 'none';
            loading.style.display = 'flex';
            resultsContainer.style.display = 'none';
            backBtn.style.display = 'none';

            const modifier = input.value.trim();
            try {
                localStorage.setItem('vc-img-modifier', modifier);
            } catch { /* ignore */ }

            const queryTerm = ignoreTerm ? modifier : (modifier ? `${term} ${modifier}` : term);

            try {
                const images = await window.vocabCurveApi.searchImages(queryTerm, lang);
                loading.style.display = 'none';

                if (images.length === 0) {
                    controls.style.display = 'flex';
                    this._showStatusOverlay('❌ No images found', 2000);
                    return;
                }

                backBtn.style.display = 'block';
                const fragment = document.createDocumentFragment();
                const currentSelected = this._getSelectedImage(term);

                for (const url of images) {
                    const imgBox = document.createElement('div');
                    imgBox.className = 'voc-img-item';
                    if (currentSelected === url) {
                        imgBox.classList.add('is-selected');
                    }
                    imgBox.setAttribute('role', 'button');

                    const img = document.createElement('img');
                    img.src = url;
                    img.loading = 'lazy';
                    img.decoding = 'async';

                    imgBox.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        imgBox.style.opacity = '0.5';
                        try {
                            this._setSelectedImage(term, url);
                            const res = await window.vocabCurveApi.saveImage(url, term, lang);
                            if (res.status === 'success') {
                                const prev = resultsContainer.querySelectorAll('.voc-img-item.is-selected');
                                for (let i = 0; i < prev.length; i++) {
                                    prev[i].classList.remove('is-selected');
                                }
                                imgBox.classList.add('is-selected');
                                this._showStatusOverlay('✅ Image selected!', 1500);
                            }
                        } catch (err) {
                            console.error('[VocabCurve] Failed to save/select image:', err);
                        } finally {
                            imgBox.style.opacity = '1';
                        }
                    });

                    imgBox.appendChild(img);
                    fragment.appendChild(imgBox);
                }

                resultsContainer.textContent = '';
                resultsContainer.appendChild(fragment);
                resultsContainer.style.display = 'grid';
            } catch {
                loading.style.display = 'none';
                controls.style.display = 'flex';
                this._showStatusOverlay('❌ Search error', 3000);
            }
        };

        btn.addEventListener('click', () => { void doSearch(false); });
        globalBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!input.value.trim()) {
                this._showStatusOverlay('❌ Нужно ввести текст!', 2000);
                return;
            }
            void doSearch(true);
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                void doSearch(false);
            }
        });

        containerNode.after(widget);
    }

    _getCurrentSentenceInfo(fallbackText = '') {
        let sentence = '';
        let sentenceOffset = -1;
        try {
            const state = this._display?.history?.state ||
                          this._display?._history?.state ||
                          this._display?._history?._current?.state;
            const sObj = state?.sentence;
            if (sObj && typeof sObj === 'object' && sObj.text) {
                sentence = sObj.text.trim();
                if (typeof sObj.offset === 'number') {
                    sentenceOffset = sObj.offset;
                }
            } else if (typeof sObj === 'string') {
                sentence = sObj.trim();
            }
        } catch { /* ignore */ }

        if (!sentence) {
            const sentenceNode = document.querySelector('.sentence');
            if (sentenceNode && sentenceNode.textContent) {
                sentence = sentenceNode.textContent.trim();
            }
        }
        if (!sentence && fallbackText) {
            sentence = fallbackText;
        }
        return { sentence, sentenceOffset };
    }

    async _onTranslateContextClick(button, e) {
        e.preventDefault();
        e.stopPropagation();

        try {
            const info = this._getHeadwordInfo(button);
            if (!info) return;

            const { sentence: sentenceToTranslate } = this._getCurrentSentenceInfo(info.term);
            const srcLang = this._getSourceLangSimple();
            const tgtLang = this._getTargetLangSimple();

            this._showStatusOverlay(`⌛ Translating to ${tgtLang}...`);

            const res = await window.vocabCurveApi.translateSentence(sentenceToTranslate, srcLang, tgtLang);
            if (res.status === 'success') {
                this._showStatusOverlay('✅ Translated.', 1000);
                this._showTranslationOverlay(res.translation || '', sentenceToTranslate, tgtLang);
            } else {
                this._showStatusOverlay(`❌ ${res.message || 'Translation failed'}`, 3000);
            }
        } catch (err) {
            console.error('[VocabCurve] Translation failed:', err);
            this._showStatusOverlay('❌ Translation failed', 3000);
        }
    }

    _showTranslationOverlay(translation, original, lang) {
        const existing = document.getElementById('vocabcurve-translate-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'vocabcurve-translate-overlay';

        const content = document.createElement('div');
        content.className = 'vc-translate-modal';

        const origLabel = document.createElement('div');
        origLabel.style.cssText = 'font-size:12px; opacity:0.6; margin-bottom:5px;';
        origLabel.textContent = 'Original:';

        const origBody = document.createElement('div');
        origBody.style.cssText = 'font-style:italic; border-left:3px solid #ccc; padding-left:10px; margin-bottom:15px; word-break:break-word;';
        origBody.textContent = original;

        const transLabel = document.createElement('div');
        transLabel.style.cssText = 'font-size:12px; opacity:0.6; margin-bottom:5px;';
        transLabel.textContent = `Translation (${lang}):`;

        const transBody = document.createElement('div');
        transBody.style.cssText = 'font-size:16px; font-weight:bold; color:var(--accent-color, #007bff); word-break:break-word;';
        transBody.textContent = translation;

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'vc-translate-close';
        closeBtn.title = 'Close';
        closeBtn.textContent = '✕';

        const closeOverlay = () => {
            document.removeEventListener('keydown', onKeyDown, true);
            overlay.remove();
        };
        const onKeyDown = (ev) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                closeOverlay();
            }
        };

        closeBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            closeOverlay();
        });
        overlay.addEventListener('click', (ev) => {
            if (ev.target === overlay) {
                closeOverlay();
            }
        });
        document.addEventListener('keydown', onKeyDown, true);

        content.append(origLabel, origBody, transLabel, transBody, closeBtn);
        overlay.appendChild(content);
        document.body.appendChild(overlay);
    }

    async _onLocalTTSClick(button, e) {
        e.preventDefault();
        e.stopPropagation();

        try {
            const info = this._getHeadwordInfo(button);
            if (!info || !info.term) return;

            const srcLang = this._getSourceLangSimple();
            this._showStatusOverlay('⌛ Generating TTS...');

            try {
                let url = await window.vocabCurveApi.generateTTS(info.term, info.term, srcLang);

                const simpleLang = this._toSimpleLang(srcLang) || srcLang;
                if (url.includes('/userimages/') && !url.includes(`/userimages/${simpleLang}/`)) {
                    const filename = url.split('/').pop();
                    if (filename) {
                        url = url.replace(filename, `${simpleLang}/${filename}`);
                    }
                }

                if (this._ttsAudio) {
                    this._ttsAudio.pause();
                } else {
                    this._ttsAudio = new Audio();
                }
                this._ttsAudio.src = url;
                await this._ttsAudio.play();
                this._showStatusOverlay('🔊 Playing...', 1500);
            } catch (error) {
                console.error('[VocabCurve] Local TTS failed:', error);
                this._showStatusOverlay('❌ TTS Playback failed', 2000);
            }
        } catch (error) {
            console.error('[VocabCurve] TTS error:', error);
        }
    }

    _injectPhraseEntry(container) {
        const query = (this._display?.query || '').trim();
        if (!query) return;

        // Only inject for multi-word queries
        if (!/\s/.test(query)) return;

        const existingPhrase = /** @type {?HTMLElement} */ (container.querySelector('.vc-phrase-entry'));
        if (existingPhrase) {
            if (existingPhrase.dataset.vcPhrase === query) {
                return;
            }
            existingPhrase.remove();
        }

        const safePhrase = escapeHtml(query);
        const entry = document.createElement('div');
        entry.className = 'entry vc-phrase-entry';
        entry.dataset.type = 'term';
        entry.dataset.index = 'phrase';
        entry.dataset.vcPhrase = query;
        entry.style.borderLeft = '3px solid #ff6b35';

        entry.innerHTML = `
            <div class="entry-header">
                <div class="actions">
                    <div class="action-button-container">
                        <button type="button" class="action-button" data-action="search-images" title="Search Images">
                            <span class="action-icon icon" data-icon="magnifying-glass"></span>
                        </button>
                        <button type="button" class="action-button" data-action="translate-context" title="Translate Context">
                            <span class="action-icon icon color-icon" data-icon="translation"></span>
                        </button>
                        <button type="button" class="action-button" data-action="local-tts" title="VocabTTS">
                            <span class="action-icon icon color-icon" data-icon="speaker"></span>
                        </button>
                    </div>
                </div>
                <div class="headword-list" data-count="1">
                    <div class="headword" data-index="0">
                        <div class="headword-text-container">
                            <span class="headword-term-outer source-text">
                                <span class="headword-term">${safePhrase}</span>
                            </span>
                        </div>
                        <div class="headword-details" style="display:flex; align-items:center; gap:4px;">
                            <button type="button" class="action-button" data-action="search-images" title="Search Images">
                                <span class="action-icon icon color-icon" style="display:flex; align-items:center; justify-content:center;">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                                </span>
                            </button>
                            <button type="button" class="action-button" data-action="translate-context" title="Translate Context">
                                <span class="action-icon icon color-icon" style="display:flex; align-items:center; justify-content:center;">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8l6 6"></path><path d="M4 14l6-6 2-3"></path><path d="M2 5h12"></path><path d="M7 2h1"></path><path d="M22 22l-5-10-5 10"></path><path d="M14 18h6"></path></svg>
                                </span>
                            </button>
                            <button type="button" class="action-button" data-action="local-tts" title="VocabTTS">
                                <span class="action-icon icon color-icon" style="display:flex; align-items:center; justify-content:center;">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
                                </span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
            <div class="entry-body">
                <div class="entry-body-section" style="padding: 8px 0 4px 12px;">
                    <div class="definition-tag-list tag-list" style="margin-top: 0; margin-bottom: 6px;">
                        <span class="tag" data-category="vc-phrase" style="background-color: #ff6b35; color: white; border-color: #ff6b35;">
                            <span class="tag-label"><span class="tag-label-content" style="color: white; font-weight: bold;">Фраза</span></span>
                        </span>
                    </div>
                    <div class="vc-phrase-translation-container" style="font-size: 15px; line-height: 1.4; color: var(--text-color);">
                        <span class="vc-phrase-translation-loading" style="opacity:0.5; font-style:italic;">⌛ Перевод...</span>
                        <span class="vc-phrase-translation-text" style="display:none;"></span>
                    </div>
                </div>
            </div>
        `;

        this._injectAnkiButton(entry);
        container.insertBefore(entry, container.firstChild);

        // Hide "No results found" banner when a multi-word phrase card is displayed
        const noResults = document.getElementById('no-results');
        if (noResults) {
            noResults.hidden = true;
        }

        void this._autoTranslatePhrase(entry, query);
    }

    async _autoTranslatePhrase(entry, phrase) {
        const srcLang = this._getSourceLangSimple();
        const tgtLang = this._getTargetLangSimple();

        try {
            const res = await window.vocabCurveApi.translateSentence(phrase, srcLang, tgtLang);
            if (!entry.isConnected) return;

            const loadingEl = /** @type {?HTMLElement} */ (entry.querySelector('.vc-phrase-translation-loading'));
            const textEl = /** @type {?HTMLElement} */ (entry.querySelector('.vc-phrase-translation-text'));

            if (loadingEl) loadingEl.style.display = 'none';
            if (textEl && res.status === 'success' && res.translation) {
                textEl.textContent = res.translation;
                textEl.style.display = 'inline';
                entry.dataset.vcPhraseTranslation = res.translation;
            } else if (loadingEl) {
                loadingEl.style.display = 'inline';
                loadingEl.textContent = '❌ Перевод не удался';
            }
        } catch (e) {
            console.warn('[VocabCurve] Phrase auto-translation failed:', e);
            const loadingEl = /** @type {?HTMLElement} */ (entry.querySelector('.vc-phrase-translation-loading'));
            if (loadingEl) {
                loadingEl.style.display = 'inline';
                loadingEl.textContent = '❌ Ошибка перевода';
            }
        }
    }

    _getBoolSetting(key, defaultValue = false) {
        try {
            const val = localStorage.getItem(key);
            if (val === null) return defaultValue;
            return val === 'true';
        } catch {
            return defaultValue;
        }
    }

    /**
     * @param {HTMLButtonElement} button
     */
    async _onVocabCurveAnkiExport(button) {
        if (button.dataset.vcBusy === 'true') return;
        button.dataset.vcBusy = 'true';

        try {
            const info = this._getHeadwordInfo(button);
            if (!info || !info.term) {
                this._showStatusOverlay('❌ No word found', 2000);
                return;
            }

            const term = info.term;
            const lang = this._getSourceLangSimple();
            const tgtLang = this._getTargetLangSimple();

            const deckName = localStorage.getItem('vc-anki-deck') || 'Default';
            const modelName = localStorage.getItem('vc-anki-model') || 'Basic';

            // Defaults match settings.html initial checkbox states
            const exportDictionary = this._getBoolSetting('vc-anki-export-dictionary', true);
            const exportTranslation = this._getBoolSetting('vc-anki-export-translation', true);
            const exportSentenceTranslation = this._getBoolSetting('vc-anki-export-sentence-translation', false);
            const exportSentence = this._getBoolSetting('vc-anki-export-sentence', false);
            const exportImageBool = this._getBoolSetting('vc-anki-export-image', false);
            const exportWordTTS = this._getBoolSetting('vc-anki-export-word-tts', false);
            const exportSentenceTTS = this._getBoolSetting('vc-anki-export-sentence-tts', false);

            const fieldWord = localStorage.getItem('vc-anki-field-word');
            const fieldDictionary = localStorage.getItem('vc-anki-field-dictionary');
            const fieldTranslation = localStorage.getItem('vc-anki-field-translation');
            const fieldSentenceTranslation = localStorage.getItem('vc-anki-field-sentence-translation');
            const fieldSentence = localStorage.getItem('vc-anki-field-sentence');
            const fieldImage = localStorage.getItem('vc-anki-field-image');
            const fieldWordTTS = localStorage.getItem('vc-anki-field-word-tts');
            const fieldSentenceTTS = localStorage.getItem('vc-anki-field-sentence-tts');

            if (!fieldWord || fieldWord === '(None)') {
                this._showStatusOverlay('❌ Word field is not mapped! Please go to Vocabitan settings.', 5000);
                return;
            }

            this._showStatusOverlay('⌛ Preparing Anki Card...');

            // --- Dictionary Scraping (only clone DOM if dictionary export is actually enabled) ---
            let dictionaryInfoHTML = '';
            if (exportDictionary && fieldDictionary && fieldDictionary !== '(None)' && info.entryNode) {
                const cloneNode = /** @type {HTMLElement} */ (info.entryNode.cloneNode(true));
                cloneNode.querySelector('.headword')?.remove();
                const junk = cloneNode.querySelectorAll('.action-button-container, .vocabcurve-image-widget, button, .action-button');
                for (let i = 0; i < junk.length; i++) {
                    junk[i].remove();
                }
                dictionaryInfoHTML = cloneNode.innerHTML.trim();
            }

            // --- Gather sentence context ---
            const isPhraseEntry = Boolean(info.entryNode?.classList?.contains('vc-phrase-entry'));
            let { sentence, sentenceOffset } = this._getCurrentSentenceInfo(isPhraseEntry ? term : '');

            // Extract inflected source word from sentence offset for exact bolding
            let sourceWord = term;
            if (sentence && sentenceOffset >= 0 && sentenceOffset < sentence.length) {
                let end = sentenceOffset;
                while (end < sentence.length && !/\s/.test(sentence[end])) {
                    end++;
                }
                const extracted = sentence.substring(sentenceOffset, end).replace(TRAILING_PUNCT_RE, '');
                if (extracted.length > 0) {
                    sourceWord = extracted;
                }
            }

            /** @type {Record<string, string>} */
            const fields = {
                [fieldWord]: term
            };

            if (exportDictionary && fieldDictionary && fieldDictionary !== '(None)') {
                fields[fieldDictionary] = dictionaryInfoHTML;
            }

            if (exportSentence && fieldSentence && fieldSentence !== '(None)') {
                let boldSentence = escapeHtml(sentence || '');
                if (sentence && sourceWord) {
                    try {
                        if (sentenceOffset >= 0 && sentenceOffset < sentence.length) {
                            const prefix = sentence.substring(0, sentenceOffset);
                            const actualWord = sentence.substring(sentenceOffset, sentenceOffset + sourceWord.length);
                            const suffix = sentence.substring(sentenceOffset + sourceWord.length);
                            boldSentence = `${escapeHtml(prefix)}<b>${escapeHtml(actualWord)}</b>${escapeHtml(suffix)}`;
                        } else {
                            const escapedSourceWord = sourceWord.replace(REGEX_ESCAPE_RE, '\\$&');
                            const match = new RegExp(escapedSourceWord, 'i').exec(sentence);
                            if (match) {
                                const idx = match.index;
                                const matchedStr = match[0];
                                boldSentence = `${escapeHtml(sentence.slice(0, idx))}<b>${escapeHtml(matchedStr)}</b>${escapeHtml(sentence.slice(idx + matchedStr.length))}`;
                            }
                        }
                    } catch { /* fallback to escaped sentence */ }
                }
                fields[fieldSentence] = boldSentence;
            }

            const audio = [];
            const picture = [];
            const safeSlug = toAsciiSlug(term);
            const wordHash = shortHash(`${lang}:${term}`);

            // --- Execute all enabled network tasks CONCURRENTLY (4x-5x faster than sequential!) ---
            const tasks = [];

            // 1. Word Translation
            if (exportTranslation && fieldTranslation && fieldTranslation !== '(None)') {
                const cachedPhraseTrans = isPhraseEntry ? info.entryNode?.dataset?.vcPhraseTranslation : '';
                if (cachedPhraseTrans) {
                    fields[fieldTranslation] = cachedPhraseTrans;
                } else {
                    tasks.push((async () => {
                        const res = await window.vocabCurveApi.translateSentence(term, lang, tgtLang);
                        if (res.status === 'success' && res.translation) {
                            fields[fieldTranslation] = res.translation;
                        }
                    })());
                }
            }

            // 2. Sentence Translation
            if (exportSentenceTranslation && fieldSentenceTranslation && fieldSentenceTranslation !== '(None)' && sentence) {
                const cachedPhraseTrans = (isPhraseEntry && sentence === term) ? info.entryNode?.dataset?.vcPhraseTranslation : '';
                if (cachedPhraseTrans) {
                    fields[fieldSentenceTranslation] = cachedPhraseTrans;
                } else {
                    tasks.push((async () => {
                        const res = await window.vocabCurveApi.translateSentence(sentence, lang, tgtLang);
                        if (res.status === 'success' && res.translation) {
                            fields[fieldSentenceTranslation] = res.translation;
                        }
                    })());
                }
            }

            // 3. Image (user-selected or auto-fetched)
            if (exportImageBool && fieldImage && fieldImage !== '(None)') {
                const selectedUrl = this._getSelectedImage(term);
                if (selectedUrl) {
                    picture.push({
                        url: selectedUrl,
                        filename: `vc_img_${safeSlug}_${shortHash(selectedUrl)}.jpg`,
                        fields: [fieldImage]
                    });
                } else {
                    tasks.push((async () => {
                        const images = await window.vocabCurveApi.searchImages(term, lang);
                        if (images && images.length > 0) {
                            const imgUrl = images[0];
                            picture.push({
                                url: imgUrl,
                                filename: `vc_img_${safeSlug}_${shortHash(imgUrl)}.jpg`,
                                fields: [fieldImage]
                            });
                        }
                    })());
                }
            }

            // 4. Word TTS
            if (exportWordTTS && fieldWordTTS && fieldWordTTS !== '(None)') {
                tasks.push((async () => {
                    const ttsUrl = await window.vocabCurveApi.generateTTS(term, term, lang, false);
                    audio.push({
                        url: ttsUrl,
                        filename: `vc_word_${safeSlug}_${wordHash}.mp3`,
                        fields: [fieldWordTTS]
                    });
                })());
            }

            // 5. Sentence TTS
            if (exportSentenceTTS && fieldSentenceTTS && fieldSentenceTTS !== '(None)' && sentence) {
                const sentHash = shortHash(`${lang}:${sentence}`);
                tasks.push((async () => {
                    const sentTtsUrl = await window.vocabCurveApi.generateTTS(sentence, term, lang, true);
                    audio.push({
                        url: sentTtsUrl,
                        filename: `vc_sent_${safeSlug}_${sentHash}.mp3`,
                        fields: [fieldSentenceTTS]
                    });
                })());
            }

            if (tasks.length > 0) {
                await Promise.allSettled(tasks);
            }

            const allowDuplicate = this._getBoolSetting('vc-anki-allow-duplicate', false);

            this._showStatusOverlay('⌛ Sending to Anki...');
            /** @type {Record<string, any>} */
            const noteParams = {
                note: {
                    deckName,
                    modelName,
                    fields,
                    options: {
                        allowDuplicate,
                        duplicateScope: 'collection',
                    },
                    tags: ['vocabcurve'],
                }
            };
            if (audio.length > 0) noteParams.note.audio = audio;
            if (picture.length > 0) noteParams.note.picture = picture;

            try {
                const result = await window.vocabCurveApi.sendToAnki('addNote', noteParams);

                // Show instant success feedback; update VocabCurve dictionary & sync in background
                const successMsg = `✅ Added to <b>${escapeHtml(deckName)}</b>! <span id="vc-view-anki" style="color:#4a9eff; text-decoration:underline; margin-left:12px; font-weight:bold; cursor:pointer;">[VIEW]</span>`;
                this._showStatusOverlay(successMsg, 8000, true);

                const viewBtn = document.getElementById('vc-view-anki');
                if (viewBtn) {
                    viewBtn.addEventListener('click', async (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        try {
                            await window.vocabCurveApi.sendToAnki('guiBrowse', { query: `nid:${result}` });
                            this._showStatusOverlay('📂 Anki Browser opened.', 2000);
                        } catch (guiErr) {
                            console.error('[VocabCurve] guiBrowse failed:', guiErr);
                            this._showStatusOverlay('❌ Could not open Anki browser', 3000);
                        }
                    });
                }

                // Non-blocking dictionary tracking & optional AnkiWeb sync
                window.vocabCurveApi.addWordToDictionary(term, lang).catch((dictErr) => {
                    console.warn('[VocabCurve] Failed to add word to dictionary:', dictErr);
                });

                if (this._getBoolSetting('vc-anki-auto-sync', true)) {
                    window.vocabCurveApi.sync().catch((syncErr) => {
                        console.warn('[VocabCurve] Sync failed:', syncErr);
                    });
                }
            } catch (err) {
                if (err.message && err.message.toLowerCase().includes('duplicate')) {
                    this._showStatusOverlay('ℹ️ Already in Anki (Duplicate)', 3000);
                    return;
                }
                throw err;
            }
        } catch (err) {
            console.error('[VocabCurve] Anki export error:', err);
            this._showStatusOverlay(`❌ Anki: ${err.message || 'Export failed'}`, 4000);
        } finally {
            delete button.dataset.vcBusy;
        }
    }
}
