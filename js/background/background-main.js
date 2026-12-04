/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {log} from '../core/log.js';
import {WebExtension} from '../extension/web-extension.js';
import {Backend} from './backend.js';

const DEFAULT_VC_BACKEND_URL = 'http://127.0.0.1:8000/api';
const WORDS_SW_CACHE_TTL_MS = 30000;

/** @type {Map<string, {data: unknown, ts: number}>} */
const wordsCache = new Map();
/** @type {Map<string, Promise<{success: boolean, data?: unknown, error?: string}>>} */
const wordsInflight = new Map();
let cachedBackendUrl = DEFAULT_VC_BACKEND_URL;

// Register MV3 message listener synchronously at top level so cold-start wakeups never miss events
chrome.storage.local.get(['vc_backend_url'], (res) => {
    if (!chrome.runtime.lastError && res?.vc_backend_url) {
        cachedBackendUrl = res.vc_backend_url;
    }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.vc_backend_url?.newValue) {
        cachedBackendUrl = changes.vc_backend_url.newValue;
        wordsCache.clear();
    }
});

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (!request || typeof request !== 'object') { return false; }

    if (request.action === 'vocabCurveInvalidateWords') {
        if (request.lang) {
            wordsCache.delete(request.lang);
        } else {
            wordsCache.clear();
        }
        chrome.tabs.query({}, (tabs) => {
            for (const tab of tabs) {
                if (typeof tab.id === 'number') {
                    chrome.tabs.sendMessage(tab.id, {action: 'vocabCurveWordsUpdated'}, () => {
                        void chrome.runtime.lastError;
                    });
                }
            }
        });
        sendResponse({success: true});
        return false;
    }

    if (request.action === 'vocabCurveFetchWords') {
        const lang = String(request.lang || 'es');
        const now = Date.now();
        const cached = wordsCache.get(lang);
        if (cached && (now - cached.ts) < WORDS_SW_CACHE_TTL_MS) {
            sendResponse({success: true, data: cached.data});
            return false;
        }

        let promise = wordsInflight.get(lang);
        if (!promise) {
            promise = (async () => {
                const controller = new AbortController();
                const timerId = setTimeout(() => controller.abort(), 4000);
                try {
                    const base = cachedBackendUrl.replace(/\/+$/, '');
                    const res = await fetch(`${base}/user-data/words?lang=${encodeURIComponent(lang)}`, {
                        signal: controller.signal,
                    });
                    if (!res.ok) {
                        throw new Error(`HTTP ${res.status}`);
                    }
                    const data = await res.json();
                    if (data && data.status === 'success') {
                        wordsCache.set(lang, {data, ts: Date.now()});
                    }
                    return {success: true, data};
                } catch (err) {
                    return {success: false, error: err instanceof Error ? err.message : String(err)};
                } finally {
                    clearTimeout(timerId);
                    wordsInflight.delete(lang);
                }
            })();
            wordsInflight.set(lang, promise);
        }

        promise.then(sendResponse);
        return true;
    }

    return false;
});

/** Entry point. */
async function main() {
    const webExtension = new WebExtension();
    log.configure(webExtension.extensionName);

    const backend = new Backend(webExtension);
    await backend.prepare();
}

void main();
