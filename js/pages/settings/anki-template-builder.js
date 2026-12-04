import {AnkiConnect} from '../../comm/anki-connect.js';

const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
};
const HTML_ESCAPE_RE = /[&<>"']/g;

function escapeHtml(str) {
    return String(str || '').replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

export class AnkiTemplateBuilder {
    /**
     * @param {import('./settings-controller.js').SettingsController} [settingsController]
     */
    constructor(settingsController = undefined) {
        this._settingsController = settingsController;
        this._ankiConnect = new AnkiConnect();

        this._elements = {
            modelSelect: /** @type {?HTMLSelectElement} */ (document.querySelector('#anki-builder-model-select')),
            cardSelect: /** @type {?HTMLSelectElement} */ (document.querySelector('#anki-builder-card-select')),
            editor: /** @type {?HTMLTextAreaElement} */ (document.querySelector('#anki-builder-editor')),
            previewArea: /** @type {?HTMLElement} */ (document.querySelector('#anki-builder-preview-area')),
            saveBtn: /** @type {?HTMLButtonElement} */ (document.querySelector('#anki-template-save')),
            tabRadios: /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[name="anki-builder-tab"]')),
            previewRadios: /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[name="anki-builder-preview"]'))
        };

        this._state = {
            models: [],
            currentModel: null,
            templates: {},
            css: '',
            fields: [],
            currentTab: 'front',
            currentPreview: 'front'
        };

        this._previewRafId = 0;
        this._listenersBound = false;
        this._connectionFailed = false;
        this._loadingModels = false;
        this._shadowRoot = this._elements.previewArea
            ? this._elements.previewArea.attachShadow({mode: 'open'})
            : null;
    }

    async init() {
        const {modelSelect} = this._elements;
        if (!modelSelect || !this._shadowRoot) return;

        this._setupEventListeners();
        await this._loadModels();
    }

    async _syncAnkiConfig() {
        let server = 'http://127.0.0.1:8765';
        let apiKey = null;

        try {
            if (this._settingsController) {
                const options = await this._settingsController.getOptions();
                if (options?.anki?.server) {
                    server = options.anki.server;
                }
                if (options?.anki?.apiKey) {
                    apiKey = options.anki.apiKey;
                }
            } else {
                const ankiServerInput = /** @type {?HTMLInputElement} */ (document.querySelector('[data-setting="anki.server"]'));
                if (ankiServerInput?.value) {
                    server = ankiServerInput.value;
                }
            }
        } catch { /* ignore */ }

        this._ankiConnect.server = server;
        this._ankiConnect.apiKey = apiKey;
        this._ankiConnect.enabled = true;

        try {
            localStorage.setItem('vc-anki-server', server);
            if (apiKey) {
                localStorage.setItem('vc-anki-key', apiKey);
            } else {
                localStorage.removeItem('vc-anki-key');
            }
        } catch { /* ignore */ }
    }

    async _loadModels() {
        const {modelSelect} = this._elements;
        if (!modelSelect || this._loadingModels) return;
        this._loadingModels = true;

        try {
            await this._syncAnkiConfig();
            this._state.models = await this._ankiConnect.getModelNames();
            this._connectionFailed = false;

            const previousValue = this._state.currentModel;
            const fragment = document.createDocumentFragment();
            const placeholder = new Option('Select an Anki Model...', '', !previousValue, !previousValue);
            placeholder.disabled = true;
            fragment.appendChild(placeholder);

            for (const model of this._state.models) {
                const selected = Boolean(previousValue && model === previousValue);
                fragment.appendChild(new Option(model, model, selected, selected));
            }
            modelSelect.textContent = '';
            modelSelect.appendChild(fragment);
        } catch {
            this._connectionFailed = true;
            modelSelect.textContent = '';
            const errOpt = new Option('Anki offline — click after starting Anki', '', true, true);
            errOpt.disabled = true;
            modelSelect.appendChild(errOpt);
        } finally {
            this._loadingModels = false;
        }
    }

    _setupEventListeners() {
        if (this._listenersBound) return;
        this._listenersBound = true;

        this._elements.modelSelect?.addEventListener('change', () => { void this._onModelSelected(); });
        this._elements.modelSelect?.addEventListener('mousedown', () => {
            if (this._connectionFailed) {
                void this._loadModels();
            }
        });
        this._elements.cardSelect?.addEventListener('change', () => this._onCardSelected());
        this._elements.editor?.addEventListener('input', () => this._onEditorInput());

        for (const radio of this._elements.tabRadios) {
            radio.addEventListener('change', (e) => this._onTabChanged(/** @type {HTMLInputElement} */ (e.target).value));
        }

        for (const radio of this._elements.previewRadios) {
            radio.addEventListener('change', (e) => this._onPreviewChanged(/** @type {HTMLInputElement} */ (e.target).value));
        }

        this._elements.saveBtn?.addEventListener('click', () => { void this._onSave(); });

        window.addEventListener('vc-anki-refresh-requested', () => {
            void this._loadModels();
        });
        if (this._settingsController) {
            this._settingsController.on('optionsChanged', () => {
                void this._syncAnkiConfig();
                if (this._connectionFailed) {
                    void this._loadModels();
                }
            });
        }
    }

    async _onModelSelected() {
        const modelSelect = this._elements.modelSelect;
        const cardSelect = this._elements.cardSelect;
        if (!modelSelect || !cardSelect) return;

        const modelName = modelSelect.value;
        this._state.currentModel = modelName;

        try {
            const [templates, stylingObj, fields] = await Promise.all([
                this._ankiConnect.getModelTemplates(modelName),
                this._ankiConnect.getModelStyling(modelName),
                this._ankiConnect.getModelFieldNames(modelName)
            ]);

            this._state.templates = templates;
            this._state.css = stylingObj.css || '';
            this._state.fields = fields;

            const fragment = document.createDocumentFragment();
            const cardNames = Object.keys(templates);
            for (const cardName of cardNames) {
                fragment.appendChild(new Option(cardName, cardName));
            }
            cardSelect.textContent = '';
            cardSelect.appendChild(fragment);

            if (cardNames.length > 0) {
                cardSelect.value = cardNames[0];
            }

            this._updateEditorContent();
            this._updatePreview();
        } catch (e) {
            console.error('Failed to load model details from Anki', e);
            alert('Error loading model details from Anki: ' + e.message);
        }
    }

    _onCardSelected() {
        this._updateEditorContent();
        this._updatePreview();
    }

    _onTabChanged(tabName) {
        this._state.currentTab = tabName;
        this._updateEditorContent();
    }

    _onPreviewChanged(previewName) {
        this._state.currentPreview = previewName;
        this._updatePreview();
    }

    _onEditorInput() {
        const editor = this._elements.editor;
        const cardSelect = this._elements.cardSelect;
        if (!editor || !cardSelect) return;

        const value = editor.value;
        const cardName = cardSelect.value;
        if (!cardName) return;

        if (this._state.currentTab === 'css') {
            this._state.css = value;
        } else if (this._state.currentTab === 'front') {
            this._state.templates[cardName].Front = value;
        } else if (this._state.currentTab === 'back') {
            this._state.templates[cardName].Back = value;
        }

        // Coalesce Shadow DOM updates to animation frames so rapid typing stays 60/120fps
        if (this._previewRafId === 0) {
            this._previewRafId = requestAnimationFrame(() => {
                this._previewRafId = 0;
                this._updatePreview();
            });
        }
    }

    _updateEditorContent() {
        const editor = this._elements.editor;
        const cardSelect = this._elements.cardSelect;
        if (!editor || !cardSelect) return;

        const cardName = cardSelect.value;
        if (!cardName) return;

        const template = this._state.templates[cardName];
        if (!template) return;

        if (this._state.currentTab === 'css') {
            editor.value = this._state.css;
        } else if (this._state.currentTab === 'front') {
            editor.value = template.Front;
        } else if (this._state.currentTab === 'back') {
            editor.value = template.Back;
        }
    }

    _updatePreview() {
        if (!this._shadowRoot || !this._elements.cardSelect) return;

        const cardName = this._elements.cardSelect.value;
        if (!cardName) {
            this._shadowRoot.innerHTML = '';
            return;
        }

        const template = this._state.templates[cardName];
        if (!template) return;

        let html = this._state.currentPreview === 'front' ? template.Front : template.Back;
        const css = this._state.css;

        if (this._state.currentPreview === 'back') {
            html = html.replace(/\{\{FrontSide\}\}/g, template.Front);
        }

        let output = html;
        output = output.replace(
            /\{\{type:(.*?)\}\}/g,
            '<input type="text" placeholder="Type answer..." class="demo-type-input" style="width:100%; border:1px solid #ccc; background:#fff; padding:5px; margin: 10px 0;">'
        );
        // Support nested conditionals cleanly with bounded passes
        for (let pass = 0; pass < 5; pass++) {
            const prev = output;
            output = output.replace(/\{\{#([^{}]+?)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_match, _field, content) => content);
            output = output.replace(/\{\{\^([^{}]+?)\}\}([\s\S]*?)\{\{\/\1\}\}/g, '');
            if (output === prev) break;
        }

        output = output.replace(/\{\{([^{}]+?)\}\}/g, (_match, rawField) => {
            let field = rawField.trim();
            if (field.startsWith('text:')) field = field.slice(5).trim();
            const lower = field.toLowerCase();
            const safeField = escapeHtml(field);

            if (lower.includes('image') || lower === 'picture') {
                return `<div style="max-width: 100%; height: 150px; background-color: rgba(255, 255, 255, 0.1); border: 1px dashed rgba(255, 255, 255, 0.3); display: flex; align-items: center; justify-content: center; color: #888;">[ ${safeField} Placeholder ]</div>`;
            }
            if (lower.includes('audio') || lower.includes('sound')) {
                return '<div style="display:inline-flex; width: 36px; height: 36px; border-radius: 50%; background-color: #333; align-items: center; justify-content: center; color: #fff; cursor: pointer;">▶</div>';
            }

            return `<span style="background: rgba(255,255,0,0.15); border-bottom: 1px dashed #ff0; padding: 1px 4px; color: #ffeb3b; border-radius: 3px;">[${safeField}]</span>`;
        });

        this._shadowRoot.innerHTML = `
            <style>
                :host {
                    display: block;
                    width: 100%;
                    height: 100%;
                }
                body {
                    margin: 0;
                    padding: 0;
                }
                ${css}
            </style>
            ${output}
        `;
    }

    async _onSave() {
        const saveBtn = this._elements.saveBtn;
        if (!this._state.currentModel || !saveBtn) return;

        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';

        try {
            await Promise.all([
                this._ankiConnect.updateModelStyling(this._state.currentModel, this._state.css),
                this._ankiConnect.updateModelTemplates(this._state.currentModel, this._state.templates)
            ]);

            saveBtn.textContent = 'Saved!';
            setTimeout(() => {
                saveBtn.textContent = 'Save to Anki';
                saveBtn.disabled = false;
            }, 2000);
        } catch (e) {
            console.error('Save failed', e);
            alert('Failed to save to Anki: ' + e.message);
            saveBtn.textContent = 'Save to Anki';
            saveBtn.disabled = false;
        }
    }
}
