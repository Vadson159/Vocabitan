/*
 * Injection script for Selection Icon (similar to Google Translate).
 * Optimized to avoid layout thrashing during mouse drag and viewport overflow.
 */
(() => {
    let iconBtn = null;
    let isVisible = false;
    let hideTimer = null;
    let mouseUpTimer = null;

    function createIcon() {
        if (iconBtn || !document.body) return;

        iconBtn = document.createElement('div');
        iconBtn.id = 'vocabitan-selection-icon';
        iconBtn.title = 'Translate with Vocabitan (Selection)';

        Object.assign(iconBtn.style, {
            position: 'absolute',
            top: '0px',
            left: '0px',
            zIndex: '2147483647',
            display: 'none',
            width: '30px',
            height: '30px',
            backgroundColor: '#ffffff',
            border: '1px solid #d9d9d9',
            borderRadius: '4px',
            boxShadow: '0 2px 4px rgba(0, 0, 0, 0.2)',
            cursor: 'pointer',
            alignItems: 'center',
            justifyContent: 'center',
            boxSizing: 'border-box',
            transition: 'opacity 0.15s ease-in-out, background-color 0.12s ease',
            opacity: '0',
            userSelect: 'none'
        });

        const img = document.createElement('img');
        img.src = chrome.runtime.getURL('images/icon32.png');
        img.width = 24;
        img.height = 24;
        img.decoding = 'async';
        img.style.cssText = 'width:24px;height:24px;display:block;pointer-events:none;';

        iconBtn.appendChild(img);

        iconBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
        });

        iconBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            hideIcon();
            const sel = window.getSelection();
            const selectionText = sel ? sel.toString().trim() : '';
            if (!selectionText) return;

            try {
                chrome.runtime.sendMessage({
                    action: 'broadcastTab',
                    params: {
                        message: { action: 'frontendScanSelectedText', params: { selectionText } }
                    }
                }, () => { void chrome.runtime.lastError; });
            } catch { /* extension context invalidated */ }
        });

        iconBtn.addEventListener('mouseenter', () => {
            if (iconBtn) iconBtn.style.backgroundColor = '#f1f1f1';
        });
        iconBtn.addEventListener('mouseleave', () => {
            if (iconBtn) iconBtn.style.backgroundColor = '#ffffff';
        });

        document.body.appendChild(iconBtn);
    }

    function showIcon(rect) {
        if (!iconBtn) createIcon();
        if (!iconBtn) return;

        if (hideTimer !== null) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }

        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
        const rawTop = window.scrollY + rect.bottom + 5;
        const rawLeft = window.scrollX + rect.right - 15;
        const clampedTop = Math.max(
            window.scrollY + 4,
            Math.min(rawTop, window.scrollY + viewportHeight - 34)
        );
        const clampedLeft = Math.max(
            window.scrollX + 4,
            Math.min(rawLeft, window.scrollX + viewportWidth - 34)
        );

        iconBtn.style.top = `${Math.round(clampedTop)}px`;
        iconBtn.style.left = `${Math.round(clampedLeft)}px`;
        iconBtn.style.display = 'flex';
        isVisible = true;

        requestAnimationFrame(() => {
            if (iconBtn && isVisible) {
                iconBtn.style.opacity = '1';
            }
        });
    }

    function hideIcon() {
        if (!isVisible || !iconBtn) return;
        isVisible = false;
        iconBtn.style.opacity = '0';
        if (hideTimer !== null) clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            hideTimer = null;
            if (iconBtn && !isVisible) {
                iconBtn.style.display = 'none';
            }
        }, 150);
    }

    document.addEventListener('mouseup', (e) => {
        if (e.button !== 0) return;
        if (iconBtn && (e.target === iconBtn || iconBtn.contains(e.target))) return;

        if (mouseUpTimer !== null) clearTimeout(mouseUpTimer);
        mouseUpTimer = setTimeout(() => {
            mouseUpTimer = null;
            const selection = window.getSelection();
            if (!selection || selection.isCollapsed) {
                hideIcon();
                return;
            }

            const activeEl = document.activeElement;
            if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
                hideIcon();
                return;
            }

            if (selection.toString().trim() === '') {
                hideIcon();
                return;
            }

            try {
                const range = selection.getRangeAt(0);
                // Anchor to the last non-empty client rect so multi-line selections
                // place the icon right at the end of the selection near the cursor.
                const rects = range.getClientRects();
                let targetRect = null;
                for (let i = rects.length - 1; i >= 0; i--) {
                    if (rects[i].width > 0 && rects[i].height > 0) {
                        targetRect = rects[i];
                        break;
                    }
                }
                if (!targetRect) {
                    const bounding = range.getBoundingClientRect();
                    if (bounding.width > 0 && bounding.height > 0) {
                        targetRect = bounding;
                    }
                }
                if (targetRect) {
                    showIcon(targetRect);
                    return;
                }
            } catch { /* ignore range errors */ }

            hideIcon();
        }, 10);
    }, { passive: true });

    document.addEventListener('mousedown', (e) => {
        if (isVisible && iconBtn && e.target !== iconBtn && !iconBtn.contains(e.target)) {
            hideIcon();
        }
    }, { passive: true });

    document.addEventListener('selectionchange', () => {
        // O(1) collapsed check avoids expensive selection.toString() layout work during drag
        if (!isVisible) return;
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed) {
            hideIcon();
        }
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
        if (isVisible && e.key === 'Escape') {
            hideIcon();
        }
    }, { passive: true });
})();
