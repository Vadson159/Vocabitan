/**
 * VocabCurve & Groq Cloud API client for Vocabitan.
 *
 * Provides direct Groq OpenAI-compatible translation (with LRU caching,
 * in-flight request deduplication, and exponential backoff) alongside
 * local VocabCurve backend & AnkiConnect integration.
 */
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
const GROQ_KEY_STORAGE = 'vocabcurve_groq_api_key';
const GROQ_MODEL_STORAGE = 'vocabcurve_groq_model';
const VC_BACKEND_URL_STORAGE = 'vc-backend-url';
const VC_DEFAULT_BACKEND_URL = 'http://127.0.0.1:8000/api';

const VC_LANGUAGE_NAMES = Object.freeze({
    en: 'English', es: 'Spanish', de: 'German', ru: 'Russian',
    pl: 'Polish', fr: 'French', it: 'Italian', pt: 'Portuguese',
    nl: 'Dutch', uk: 'Ukrainian', cs: 'Czech', tr: 'Turkish',
    sv: 'Swedish', ja: 'Japanese', zh: 'Chinese', ko: 'Korean',
    ar: 'Arabic', he: 'Hebrew', hi: 'Hindi', el: 'Greek',
    eo: 'Esperanto', eu: 'Basque', ga: 'Irish', la: 'Latin',
    ro: 'Romanian', sh: 'Serbo-Croatian', sq: 'Albanian',
    tl: 'Tagalog', vi: 'Vietnamese', yi: 'Yiddish'
});

const VC_LEGACY_LANG_CODES = Object.freeze({
    eng_Latn: 'en', spa_Latn: 'es', deu_Latn: 'de', rus_Cyrl: 'ru',
    pol_Latn: 'pl', fra_Latn: 'fr', ita_Latn: 'it', por_Latn: 'pt',
    nld_Latn: 'nl', ukr_Cyrl: 'uk', ces_Latn: 'cs', tur_Latn: 'tr',
    swe_Latn: 'sv', jpn_Jpan: 'ja', zho_Hans: 'zh', zho_Hant: 'zh',
    kor_Hang: 'ko', arb_Arab: 'ar', heb_Hebr: 'he', hin_Deva: 'hi'
});

const CJK_LANGS = new Set(['ja', 'zh', 'ko']);
const THINK_TAG_RE = /<think>[\s\S]*?<\/think>/g;
const LEADING_LABEL_RE = /^[A-Za-zА-Яа-яЁё ]{1,20}:\s*/;
const WRAPPING_QUOTES_RE = /^["'«„“”]+|["'»“”]+$/g;
const TRAILING_DOTS_RE = /\.+$/;

/**
 * Normalize legacy FLORES/NLLB codes (e.g. 'rus_Cyrl') or arbitrary tags to 2-letter ISO codes.
 * @param {string} lang
 * @returns {string}
 */
function vcToSimpleLang(lang) {
    if (!lang) return '';
    const trimmed = String(lang).trim();
    if (VC_LEGACY_LANG_CODES[trimmed]) return VC_LEGACY_LANG_CODES[trimmed];
    return trimmed.toLowerCase();
}

/**
 * Normalize backend URL and replace localhost with 127.0.0.1 to avoid Windows IPv6 fallback delays.
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeBackendUrl(rawUrl) {
    let url = (rawUrl || '').trim();
    if (!url) return VC_DEFAULT_BACKEND_URL;
    url = url.replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1').replace(/\/+$/, '');
    if (!url.endsWith('/api')) {
        url += '/api';
    }
    return url;
}

/**
 * Bounded Map helper with LRU eviction.
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} maxSize
 */
function lruSet(map, key, value, maxSize) {
    if (map.has(key)) {
        map.delete(key);
    } else if (map.size >= maxSize) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
            map.delete(oldestKey);
        }
    }
    map.set(key, value);
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

class GroqTranslator {
    constructor() {
        this._languageNames = VC_LANGUAGE_NAMES;
        this._legacyCodes = VC_LEGACY_LANG_CODES;
        /** @type {Map<string, string>} */
        this._cache = new Map();
        this._maxCacheSize = 500;
        /** @type {Map<string, Promise<{status: string, translation?: string, message?: string}>>} */
        this._inflight = new Map();
        this._supportsReasoningEffort = true;
    }

    get apiKey() {
        try {
            return (localStorage.getItem(GROQ_KEY_STORAGE) || '').trim();
        } catch {
            return '';
        }
    }

    get model() {
        try {
            return (localStorage.getItem(GROQ_MODEL_STORAGE) || '').trim() || GROQ_DEFAULT_MODEL;
        } catch {
            return GROQ_DEFAULT_MODEL;
        }
    }

    get isConfigured() {
        return this.apiKey.length > 0;
    }

    _toIso(lang) {
        return vcToSimpleLang(lang);
    }

    _languageName(iso) {
        return this._languageNames[iso] || iso;
    }

    _isSingleWord(text, srcIso) {
        if (CJK_LANGS.has(srcIso)) {
            return text.length <= 10 && !/[\s。！？、，,.!?;:：；]/.test(text);
        }
        return !/\s/.test(text) && text.length <= 45;
    }

    _cleanOutput(text, isSingleWord) {
        let result = (text || '').trim();
        if (!result) return '';
        result = result.replace(THINK_TAG_RE, '').trim();
        if (result.startsWith('<think>')) return '';
        result = result.replace(LEADING_LABEL_RE, '');
        result = result.replace(WRAPPING_QUOTES_RE, '').trim();
        if (isSingleWord) {
            result = (result.split('\n')[0] || '').trim().replace(TRAILING_DOTS_RE, '').trim();
        }
        return result;
    }

    _buildMessages(text, srcName, tgtName, isSingleWord) {
        const system = isSingleWord
            ? `You are a bilingual ${srcName}-${tgtName} dictionary. ` +
              `The user gives you a single ${srcName} word or lemma. ` +
              `Reply with its most common ${tgtName} translation and nothing else: ` +
              'no explanation, no transliteration, no punctuation, no quotes. ' +
              'For verbs give the infinitive, for nouns the nominative singular. ' +
              'At most three words.'
            : `You are a professional ${srcName}-to-${tgtName} translator. ` +
              `Translate the user's ${srcName} text into natural ${tgtName}. ` +
              'Preserve the meaning, tone and sentence structure. ' +
              'Reply with the translation only - no notes, no explanations, ' +
              'no quotes around it, no original text.';
        return [
            { role: 'system', content: system },
            { role: 'user', content: text }
        ];
    }

    clearCache() {
        this._cache.clear();
    }

    /**
     * @param {string} text
     * @param {string} srcLang
     * @param {string} tgtLang
     * @returns {Promise<{status: string, translation?: string, message?: string}>}
     */
    async translate(text, srcLang, tgtLang) {
        const srcIso = this._toIso(srcLang);
        const tgtIso = this._toIso(tgtLang);
        const cleaned = (text || '').trim();

        if (!cleaned) return { status: 'success', translation: '' };
        if (srcIso === tgtIso) return { status: 'success', translation: cleaned };
        if (!this.isConfigured) {
            return { status: 'error', message: 'No Groq API key configured' };
        }

        const model = this.model;
        const cacheKey = `${model}|${srcIso}|${tgtIso}|${cleaned}`;
        if (this._cache.has(cacheKey)) {
            const cached = this._cache.get(cacheKey);
            // Refresh LRU order
            this._cache.delete(cacheKey);
            this._cache.set(cacheKey, cached);
            return { status: 'success', translation: cached };
        }

        const existingPromise = this._inflight.get(cacheKey);
        if (existingPromise) {
            return existingPromise;
        }

        const requestPromise = this._executeTranslate(cleaned, srcIso, tgtIso, model, cacheKey);
        this._inflight.set(cacheKey, requestPromise);
        try {
            return await requestPromise;
        } finally {
            this._inflight.delete(cacheKey);
        }
    }

    async _executeTranslate(cleaned, srcIso, tgtIso, model, cacheKey) {
        const isSingleWord = this._isSingleWord(cleaned, srcIso);
        const maxTokens = isSingleWord ? 512 : Math.min(4096, 1024 + cleaned.length);

        /** @type {Record<string, unknown>} */
        const payload = {
            model,
            messages: this._buildMessages(
                cleaned, this._languageName(srcIso), this._languageName(tgtIso), isSingleWord
            ),
            temperature: 0.2,
            max_tokens: maxTokens
        };
        if (this._supportsReasoningEffort) {
            payload.reasoning_effort = 'low';
        }

        const apiKey = this.apiKey;

        for (let attempt = 0; attempt < 3; attempt++) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 30000);
            try {
                const response = await fetch(GROQ_API_URL, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });

                if (response.ok) {
                    const data = await response.json();
                    const raw = data?.choices?.[0]?.message?.content || '';
                    const translation = this._cleanOutput(raw, isSingleWord);
                    if (!translation) {
                        return { status: 'error', message: 'Groq returned an empty translation' };
                    }
                    lruSet(this._cache, cacheKey, translation, this._maxCacheSize);
                    return { status: 'success', translation };
                }

                const body = (await response.text()).slice(0, 300);

                // Model does not support reasoning_effort: drop it and retry immediately
                if (response.status === 400 && body.includes('reasoning_effort') && payload.reasoning_effort) {
                    this._supportsReasoningEffort = false;
                    delete payload.reasoning_effort;
                    continue;
                }

                // 429 / 5xx: retry with exponential backoff (respecting Retry-After when provided)
                if ((response.status === 429 || response.status >= 500) && attempt < 2) {
                    const retryAfterSec = parseFloat(response.headers.get('retry-after') || '');
                    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
                        ? Math.min(retryAfterSec * 1000, 5000)
                        : 400 * (2 ** attempt);
                    await delay(waitMs);
                    continue;
                }

                return { status: 'error', message: `Groq API ${response.status}: ${body}` };
            } catch (error) {
                if (attempt === 2) {
                    return { status: 'error', message: `Groq request failed: ${error.message}` };
                }
                await delay(300 * (2 ** attempt));
            } finally {
                clearTimeout(timeoutId);
            }
        }
        return { status: 'error', message: 'Groq API did not respond' };
    }
}

window.vcToSimpleLang = vcToSimpleLang;
window.groqTranslator = new GroqTranslator();

class VocabCurveApi {
    constructor() {
        let savedUrl = '';
        try {
            savedUrl = localStorage.getItem(VC_BACKEND_URL_STORAGE) || '';
        } catch { /* ignore */ }
        this.baseUrl = normalizeBackendUrl(savedUrl);
        this._backendOnline = false;
        this.groq = window.groqTranslator;

        /** @type {Map<string, {images: string[], ts: number}>} */
        this._imageCache = new Map();
        /** @type {Map<string, Promise<string[]>>} */
        this._imageInflight = new Map();
        /** @type {Map<string, string>} */
        this._ttsCache = new Map();
        /** @type {Map<string, Promise<string>>} */
        this._ttsInflight = new Map();

        this._syncBackendUrlToExtensionStorage(this.baseUrl);
    }

    /**
     * Update and persist the backend base URL across extension pages and Service Worker.
     * @param {string} url
     * @returns {string}
     */
    setBaseUrl(url) {
        const normalized = normalizeBackendUrl(url);
        this.baseUrl = normalized;
        try {
            localStorage.setItem(VC_BACKEND_URL_STORAGE, normalized);
        } catch { /* ignore */ }
        this._syncBackendUrlToExtensionStorage(normalized);
        return normalized;
    }

    _syncBackendUrlToExtensionStorage(url) {
        try {
            if (typeof chrome !== 'undefined' && chrome.storage?.local) {
                chrome.storage.local.set({ vc_backend_url: url });
            }
        } catch { /* ignore */ }
    }

    _emitBackendStatus(online, url = this.baseUrl) {
        try {
            window.dispatchEvent(new CustomEvent('vc-backend-status', {
                detail: { online, url }
            }));
        } catch { /* ignore */ }
    }

    toSimpleLang(lang) {
        return vcToSimpleLang(lang);
    }

    async _fetchWithTimeout(resource, options = {}) {
        const { timeout = 8000, ...fetchOptions } = options;
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(), timeout);
        try {
            return await fetch(resource, {
                ...fetchOptions,
                signal: controller.signal
            });
        } finally {
            clearTimeout(id);
        }
    }

    async _probeStatusUrl(apiUrl, timeout = 1800) {
        try {
            const response = await this._fetchWithTimeout(`${apiUrl}/status`, { timeout });
            return response.ok;
        } catch {
            return false;
        }
    }

    async checkStatus() {
        const online = await this._probeStatusUrl(this.baseUrl, 2000);
        this._backendOnline = online;
        this._emitBackendStatus(online, this.baseUrl);
        return online;
    }

    /**
     * Auto-discover a running local VocabCurve backend across common ports in parallel.
     * @returns {Promise<boolean>}
     */
    async rediscover() {
        const candidates = Array.from(new Set([
            this.baseUrl,
            'http://127.0.0.1:8000/api',
            'http://127.0.0.1:8080/api',
            'http://127.0.0.1:5000/api'
        ]));

        const results = await Promise.all(
            candidates.map(async (url) => ({
                url,
                online: await this._probeStatusUrl(url, 1500)
            }))
        );

        const match = results.find((r) => r.online);
        if (match) {
            this.setBaseUrl(match.url);
            this._backendOnline = true;
            this._emitBackendStatus(true, match.url);
            return true;
        }

        this._backendOnline = false;
        this._emitBackendStatus(false, this.baseUrl);
        return false;
    }

    get isOnline() {
        return this._backendOnline;
    }

    async searchImages(word, lang) {
        const trimmedWord = (word || '').trim();
        if (!trimmedWord) return [];

        const simpleLang = vcToSimpleLang(lang) || lang;
        const cacheKey = `${simpleLang}|${trimmedWord.toLowerCase()}`;
        const now = Date.now();
        const cached = this._imageCache.get(cacheKey);
        if (cached && (now - cached.ts) < 300000) {
            return cached.images;
        }

        const existing = this._imageInflight.get(cacheKey);
        if (existing) {
            return existing;
        }

        const promise = (async () => {
            try {
                const response = await this._fetchWithTimeout(`${this.baseUrl}/images/search`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ word: trimmedWord, lang })
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                const images = Array.isArray(data.images) ? data.images : [];
                if (images.length > 0) {
                    lruSet(this._imageCache, cacheKey, { images, ts: Date.now() }, 60);
                }
                return images;
            } catch (error) {
                console.error('VocabCurveApi searchImages error:', error);
                return [];
            } finally {
                this._imageInflight.delete(cacheKey);
            }
        })();

        this._imageInflight.set(cacheKey, promise);
        return promise;
    }

    async saveImage(url, word, lang) {
        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/images/save`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, word, lang })
            });
            return await response.json();
        } catch (error) {
            console.error('VocabCurveApi saveImage error:', error);
            return { status: 'error', message: error.message };
        }
    }

    /**
     * Translate via Groq directly when an API key is configured, falling back to local backend.
     */
    async translateSentence(sentence, src_lang, tgt_lang) {
        if (this.groq && this.groq.isConfigured) {
            const result = await this.groq.translate(sentence, src_lang, tgt_lang);
            if (result.status === 'success') return result;
            console.warn(`VocabCurveApi: direct Groq call failed (${result.message}), falling back to backend.`);
        }

        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/translate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sentence, src_lang, tgt_lang }),
                timeout: 30000
            });
            return await response.json();
        } catch (error) {
            console.error('VocabCurveApi translateSentence error:', error);
            return { status: 'error', message: error.message };
        }
    }

    async generateTTS(text, stem, lang, isContext = false, voiceOverride = null) {
        const simpleLang = vcToSimpleLang(lang) || lang;
        let voice = voiceOverride;
        if (!voice) {
            try {
                voice = localStorage.getItem(`vc-tts-voice-${simpleLang}`) ||
                        localStorage.getItem(`vc-tts-voice-${lang}`) || '';
            } catch {
                voice = '';
            }
        }

        const cacheKey = `${this.baseUrl}|${simpleLang}|${voice}|${isContext ? 1 : 0}|${text}`;
        const cachedUrl = this._ttsCache.get(cacheKey);
        if (cachedUrl) {
            return cachedUrl;
        }

        const inflight = this._ttsInflight.get(cacheKey);
        if (inflight) {
            return inflight;
        }

        const promise = (async () => {
            try {
                const response = await this._fetchWithTimeout(`${this.baseUrl}/tts`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text, stem, lang, context: isContext, voice }),
                    timeout: 15000
                });
                const data = await response.json();
                if (data.status === 'success') {
                    const baseHost = this.baseUrl.replace(/\/api\/?$/, '');
                    const finalUrl = `${baseHost}/userimages/${simpleLang}/${data.filename}`;
                    lruSet(this._ttsCache, cacheKey, finalUrl, 100);
                    return finalUrl;
                }
                throw new Error(data.message || 'Failed to generate TTS');
            } catch (error) {
                console.error('VocabCurveApi generateTTS error:', error);
                throw error;
            } finally {
                this._ttsInflight.delete(cacheKey);
            }
        })();

        this._ttsInflight.set(cacheKey, promise);
        return promise;
    }

    async clearMediaCache() {
        this._imageCache.clear();
        this._ttsCache.clear();
        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/cache/clear-media`, { method: 'POST' });
            return await response.json();
        } catch (error) {
            console.error('VocabCurveApi clearMediaCache error:', error);
            return { status: 'error', message: error.message };
        }
    }

    async clearTextsCache() {
        if (this.groq) {
            this.groq.clearCache();
        }
        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/cache/clear-texts`, { method: 'POST' });
            return await response.json();
        } catch (error) {
            console.error('VocabCurveApi clearTextsCache error:', error);
            return { status: 'error', message: error.message };
        }
    }

    async getDictionaryWords(lang) {
        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/user-data/words?lang=${encodeURIComponent(lang)}`, {
                method: 'GET',
                headers: { 'Content-Type': 'application/json' }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.error('VocabCurveApi getDictionaryWords error:', error);
            return { status: 'error', trackedWords: [], knownWords: [] };
        }
    }

    async addWordToDictionary(text, lang) {
        try {
            const response = await this._fetchWithTimeout(`${this.baseUrl}/user-data/add`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text, lang })
            });
            const result = await response.json();
            try {
                if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
                    chrome.runtime.sendMessage({ action: 'vocabCurveInvalidateWords', lang }, () => {
                        void chrome.runtime.lastError;
                    });
                }
            } catch { /* ignore */ }
            return result;
        } catch (error) {
            console.error('VocabCurveApi addWordToDictionary error:', error);
            return { status: 'error', message: error.message };
        }
    }

    async sendToAnki(action, params = {}, timeout = 8000) {
        let serverUrl = 'http://127.0.0.1:8765';
        let apiKey = '';
        try {
            const custom = localStorage.getItem('vc-anki-server');
            if (custom && custom.trim()) {
                serverUrl = custom.trim().replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1');
            }
            apiKey = (localStorage.getItem('vc-anki-key') || '').trim();
        } catch { /* ignore */ }

        /** @type {Record<string, unknown>} */
        const payload = { action, version: 6, params };
        if (apiKey) {
            payload.key = apiKey;
        }

        try {
            const response = await this._fetchWithTimeout(serverUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                timeout
            });
            const data = await response.json();
            if (data.error) throw new Error(data.error);
            return data.result;
        } catch (error) {
            console.error('VocabCurveApi sendToAnki error:', error);
            throw error;
        }
    }

    async getAnkiDecks() {
        return this.sendToAnki('deckNames');
    }

    async getAnkiModels() {
        return this.sendToAnki('modelNames');
    }

    async getAnkiModelFields(modelName) {
        return this.sendToAnki('modelFieldNames', { modelName });
    }

    async createBabbelModel() {
        const modelName = 'Vocabitan Babbel V3';
        const fields = ['Word', 'DictionaryInfo', 'Context', 'Translation', 'SentenceTranslation', 'Image', 'WordAudio', 'ContextAudio'];
        const css = `
            /* Container and Footer */
            .vc-main-container {
                display: flex;
                flex-direction: column;
                max-width: 550px;
                margin: auto;
                background: transparent;
                text-align: center;
                align-items: center;
            }
            .vc-image-container img {
                width: 100%;
                display: block;
                max-height: 400px;
                object-fit: contain;
                border-radius: 12px;
                margin-bottom: 20px;
            }
            .vc-content {
                padding: 10px 0;
                display: flex;
                flex-direction: column;
                align-items: center;
                width: 100%;
            }

            /* Typography */
            .vc-prompt {
                font-size: 20px;
                font-weight: 400 !important;
                color: #ddd;
                line-height: 1.5; /* Babbel Style v2 */
            }
            .vc-answer {
                font-size: 32px;
                font-weight: 800;
                color: #fff;
                margin-bottom: 20px;
                line-height: 1.2;
            }
            .vc-context-area {
                margin-top: 15px;
                padding-top: 20px;
                border-top: 1px solid rgba(255,255,255,0.1);
                width: 100%;
                text-align: center;
            }
            .vc-context-text {
                font-size: 20px;
                color: #ddd;
                line-height: 1.4;
                margin-bottom: 12px;
            }
            .vc-context-translation {
                font-size: 16px;
                color: #888;
                line-height: 1.4;
            }
            .vc-main-container b {
                color: inherit !important;
                font-weight: 800;
                text-decoration: none !important;
                border: none !important;
            }

            .vc-audio { margin-top: 5px; margin-bottom: 15px; }
            .vc-audio svg, .vc-audio img { filter: invert(0.8); width: 44px; height: 44px; cursor: pointer; }

            /* Bottom Spoiler (Minimalist) */
            .vc-dict-spoiler {
                text-align: left;
                margin: 30px auto 10px auto;
                max-width: 550px;
                border-top: 1px solid rgba(255,255,255,0.05);
            }
            .vc-dict-spoiler > summary {
                cursor: pointer;
                font-size: 13px;
                font-weight: 700;
                color: #444;
                padding: 12px 0;
                list-style: none;
                text-align: center;
            }
            .vc-dictionary {
                text-align: left;
                background: rgba(255,255,255,0.02);
                border-radius: 8px;
                padding: 16px;
                font-size: 14px;
                color: #999;
            }
        `;

        const front = `
            <div class="vc-main-container">
              {{#Image}}<div class="vc-image-container">{{Image}}</div>{{/Image}}
              <div class="vc-content">
                <div class="vc-prompt">{{Context}}</div>
              </div>
            </div>
        `;

        const back = `
            <div class="vc-main-container">
              {{#Image}}<div class="vc-image-container">{{Image}}</div>{{/Image}}
              <div class="vc-content">
                {{#WordAudio}}<div class="vc-audio">{{WordAudio}}</div>{{/WordAudio}}

                <div class="vc-context-area">
                  {{#Context}}<div class="vc-context-text">{{Context}}</div>{{/Context}}
                  {{#SentenceTranslation}}<div class="vc-context-translation">{{SentenceTranslation}}</div>{{/SentenceTranslation}}
                  {{#ContextAudio}}<div class="vc-audio" style="margin-top:15px;">{{ContextAudio}}</div>{{/ContextAudio}}
                </div>
              </div>
            </div>

            {{#DictionaryInfo}}
            <details class="vc-dict-spoiler">
              <summary>📖 Справка</summary>
              <div class="vc-dictionary">
                {{DictionaryInfo}}
              </div>
            </details>
            {{/DictionaryInfo}}
        `;

        try {
            const existingModels = await this.getAnkiModels();
            if (existingModels && existingModels.includes(modelName)) {
                try {
                    const existingFields = await this.getAnkiModelFields(modelName);
                    if (!existingFields.includes('SentenceTranslation')) {
                        await this.sendToAnki('modelFieldAdd', {
                            modelName,
                            fieldName: 'SentenceTranslation',
                            index: 4
                        });
                    }
                } catch { /* ignore field error */ }

                try {
                    await Promise.all([
                        this.sendToAnki('updateModelStyling', {
                            model: { name: modelName, css }
                        }),
                        this.sendToAnki('updateModelTemplates', {
                            model: {
                                name: modelName,
                                templates: { 'Card 1': { Front: front, Back: back } }
                            }
                        })
                    ]);
                } catch { /* ignore old AnkiConnect error */ }
                return true;
            }
        } catch { /* ignore check errors, try creation anyway */ }

        return this.sendToAnki('createModel', {
            modelName,
            inOrderFields: fields,
            css,
            cardTemplates: [{
                name: 'Card 1',
                Front: front,
                Back: back
            }]
        });
    }

    async sync() {
        return this.sendToAnki('sync', {}, 60000);
    }
}

window.vocabCurveApi = new VocabCurveApi();
