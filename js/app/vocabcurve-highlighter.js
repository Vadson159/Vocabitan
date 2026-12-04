/**
 * VocabCurve Highlighter — highlights dictionary words on web pages.
 * Activated by holding Shift. Reactively caches highlight mode and profile language
 * so disabled/typing states incur zero IPC or allocation overhead.
 */
const WORD_REGEX = /[\p{L}\p{M}'-]+/gu;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SVG']);
const WORDS_CACHE_TTL_MS = 60000;

class VocabCurveHighlighter {
    constructor() {
        this._isActive = false;
        this._activationToken = 0;
        /** @type {'none'|'tracked'|'known'|'all'} */
        this._highlightMode = 'none';
        /** @type {?string} */
        this._cachedSourceLang = null;
        this._stylesInjected = false;

        /** @type {?{lang: string, fetchTime: number, trackedSet: Set<string>, knownSet: Set<string>, minLen: number, maxLen: number}} */
        this._wordData = null;

        this._boundKeyDown = this._onKeyDown.bind(this);
        this._boundKeyUp = this._onKeyUp.bind(this);
        this._boundBlur = () => this._deactivate();

        window.addEventListener('keydown', this._boundKeyDown, { passive: true });
        window.addEventListener('keyup', this._boundKeyUp, { passive: true });
        window.addEventListener('blur', this._boundBlur, { passive: true });

        this._initReactiveState();
    }

    _initReactiveState() {
        try {
            chrome.storage.local.get(['vocabcurve_highlight_mode'], (res) => {
                if (!chrome.runtime.lastError && res) {
                    this._highlightMode = res.vocabcurve_highlight_mode || 'none';
                }
            });

            chrome.storage.onChanged.addListener((changes, areaName) => {
                if (areaName === 'local' && changes.vocabcurve_highlight_mode) {
                    this._highlightMode = changes.vocabcurve_highlight_mode.newValue || 'none';
                    if (this._highlightMode === 'none') {
                        this._deactivate();
                    }
                }
            });

            chrome.runtime.onMessage.addListener((message) => {
                if (!message || typeof message !== 'object') return;
                if (message.action === 'applicationOptionsUpdated') {
                    this._cachedSourceLang = null;
                } else if (message.action === 'vocabCurveWordsUpdated') {
                    this._wordData = null;
                }
            });
        } catch { /* extension context invalidated */ }
    }

    _ensureStyles() {
        if (this._stylesInjected || document.getElementById('vc-highlighter-styles')) {
            this._stylesInjected = true;
            return;
        }
        const root = document.head || document.documentElement;
        if (!root) return;

        const style = document.createElement('style');
        style.id = 'vc-highlighter-styles';
        style.textContent =
            '::highlight(vc-tracked-highlight){background-color:rgba(255,165,0,0.35);text-decoration:underline wavy rgba(255,165,0,0.8);}' +
            '::highlight(vc-known-highlight){background-color:rgba(76,175,80,0.3);text-decoration:underline solid rgba(76,175,80,0.8);}';
        root.appendChild(style);
        this._stylesInjected = true;
    }

    /**
     * @returns {Promise<string>}
     */
    async _getSourceLanguage() {
        if (this._cachedSourceLang) {
            return this._cachedSourceLang;
        }
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage(
                    { action: 'optionsGet', params: { optionsContext: { current: true } } },
                    (response) => {
                        if (chrome.runtime.lastError) {
                            resolve('es');
                            return;
                        }
                        const lang = response?.general?.language || 'es';
                        this._cachedSourceLang = lang;
                        resolve(lang);
                    }
                );
            } catch {
                resolve('es');
            }
        });
    }

    _clearHighlights() {
        try {
            if (typeof CSS !== 'undefined' && CSS.highlights) {
                CSS.highlights.delete('vc-tracked-highlight');
                CSS.highlights.delete('vc-known-highlight');
            }
        } catch { /* ignore */ }
    }

    _deactivate() {
        if (!this._isActive) return;
        this._isActive = false;
        this._activationToken++;
        this._clearHighlights();
    }

    /**
     * @param {KeyboardEvent} e
     */
    async _onKeyDown(e) {
        // Fast synchronous exit: zero allocations or IPC when feature is off or user is typing
        if (e.key !== 'Shift' || e.repeat || this._isActive) return;
        const mode = this._highlightMode;
        if (mode === 'none') return;
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        const activeEl = /** @type {?HTMLElement} */ (document.activeElement);
        if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
            return;
        }

        if (typeof CSS === 'undefined' || !CSS.highlights || !document.body) {
            return;
        }

        this._isActive = true;
        const token = ++this._activationToken;

        const lang = await this._getSourceLanguage();
        if (!this._isActive || this._activationToken !== token) return;

        const now = Date.now();
        const needsFetch = !this._wordData ||
                           this._wordData.lang !== lang ||
                           (now - this._wordData.fetchTime) > WORDS_CACHE_TTL_MS;

        if (needsFetch) {
            try {
                const fetchResult = await new Promise((resolve) => {
                    chrome.runtime.sendMessage({ action: 'vocabCurveFetchWords', lang }, (response) => {
                        if (chrome.runtime.lastError) {
                            resolve({ success: false });
                        } else {
                            resolve(response);
                        }
                    });
                });

                if (fetchResult?.success && fetchResult.data?.status === 'success') {
                    this._wordData = this._compileWordData(lang, fetchResult.data);
                } else {
                    if (this._activationToken === token) this._isActive = false;
                    return;
                }
            } catch {
                if (this._activationToken === token) this._isActive = false;
                return;
            }
        }

        // Bail out if user released or re-pressed Shift while awaiting
        if (!this._isActive || this._activationToken !== token || !this._wordData) return;

        this._ensureStyles();
        this._applyHighlights(mode, this._wordData);
    }

    _compileWordData(lang, data) {
        const trackedSet = new Set();
        const knownSet = new Set();
        let minLen = Infinity;
        let maxLen = 0;

        const tracked = data.trackedWords || [];
        for (let i = 0, ii = tracked.length; i < ii; i++) {
            const w = String(tracked[i]).toLowerCase();
            if (!w) continue;
            trackedSet.add(w);
            if (w.length < minLen) minLen = w.length;
            if (w.length > maxLen) maxLen = w.length;
        }

        const known = data.knownWords || [];
        for (let i = 0, ii = known.length; i < ii; i++) {
            const w = String(known[i]).toLowerCase();
            if (!w) continue;
            knownSet.add(w);
            if (w.length < minLen) minLen = w.length;
            if (w.length > maxLen) maxLen = w.length;
        }

        return {
            lang,
            fetchTime: Date.now(),
            trackedSet,
            knownSet,
            minLen: minLen === Infinity ? 1 : minLen,
            maxLen
        };
    }

    /**
     * @param {KeyboardEvent} e
     */
    _onKeyUp(e) {
        if (e.key === 'Shift') {
            this._deactivate();
        }
    }

    _applyHighlights(mode, wordData) {
        const useTracked = mode === 'tracked' || mode === 'all';
        const useKnown = mode === 'known' || mode === 'all';
        const { trackedSet, knownSet, minLen, maxLen } = wordData;

        const hasTracked = useTracked && trackedSet.size > 0;
        const hasKnown = useKnown && knownSet.size > 0;
        if (!hasTracked && !hasKnown) return;

        const rangesTracked = [];
        const rangesKnown = [];

        // SHOW_ELEMENT | SHOW_TEXT allows FILTER_REJECT on hidden/ignored elements
        // to prune entire DOM subtrees in O(1) without visiting descendant text nodes.
        const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
            {
                acceptNode(node) {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        const el = /** @type {HTMLElement} */ (node);
                        if (SKIP_TAGS.has(el.tagName) ||
                            el.hidden ||
                            el.isContentEditable ||
                            el.id === 'vocabitan-selection-icon' ||
                            el.classList.contains('yomitan-popup') ||
                            el.getAttribute('aria-hidden') === 'true') {
                            return NodeFilter.FILTER_REJECT;
                        }
                        return NodeFilter.FILTER_SKIP;
                    }
                    return NodeFilter.FILTER_ACCEPT;
                }
            }
        );

        let textNode;
        while ((textNode = walker.nextNode())) {
            const text = textNode.nodeValue;
            if (!text || text.length < minLen) continue;

            WORD_REGEX.lastIndex = 0;
            let match;
            while ((match = WORD_REGEX.exec(text)) !== null) {
                const rawWord = match[0];
                const len = rawWord.length;
                if (len < minLen || len > maxLen) continue;

                const word = rawWord.toLowerCase();
                const isTracked = hasTracked && trackedSet.has(word);
                const isKnown = !isTracked && hasKnown && knownSet.has(word);

                if (isTracked || isKnown) {
                    try {
                        const range = new Range();
                        range.setStart(textNode, match.index);
                        range.setEnd(textNode, match.index + len);
                        if (isTracked) {
                            rangesTracked.push(range);
                        } else {
                            rangesKnown.push(range);
                        }
                    } catch { /* skip detached node */ }
                }
            }
        }

        this._clearHighlights();

        if (rangesTracked.length > 0) {
            CSS.highlights.set('vc-tracked-highlight', new Highlight(...rangesTracked));
        }
        if (rangesKnown.length > 0) {
            CSS.highlights.set('vc-known-highlight', new Highlight(...rangesKnown));
        }
    }
}

try {
    new VocabCurveHighlighter();
} catch (e) {
    console.warn('[VocabCurve Highlighter] Failed to initialize:', e);
}
