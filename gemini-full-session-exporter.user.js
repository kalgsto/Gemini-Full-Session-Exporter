// ==UserScript==
// @name         Gemini Full Session Exporter (HTML / PDF / JSON)
// @namespace    local.gemini.full.exporter
// @version      1.4.0
// @description  Export full Gemini sessions as dark-first, low-density offline HTML, screen-dark or grayscale-print PDF, or JSON, with 1-click Privacy Scrub, draggable/touch-hold toolbar, mobile responsiveness, and WCAG 2.2 AA accessibility.
// @match        https://gemini.google.com/app*
// @match        https://gemini.google.com/u/*/app*
// @match        https://gemini.google.com/gem/*
// @match        https://gemini.google.com/u/*/gem/*
// @match        https://gemini.google.com/share/*
// @match        https://gemini.google.com/u/*/share/*
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      googleusercontent.com
// @connect      ggpht.com
// @connect      google.com
// @connect      *
// @license      MIT
// @homepageURL  https://github.com/kalgsto/Gemini-Full-Session-Exporter
// @supportURL   https://github.com/kalgsto/Gemini-Full-Session-Exporter/issues
// @updateURL    https://raw.githubusercontent.com/kalgsto/Gemini-Full-Session-Exporter/main/gemini-full-session-exporter.user.js
// @downloadURL  https://raw.githubusercontent.com/kalgsto/Gemini-Full-Session-Exporter/main/gemini-full-session-exporter.user.js
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const UI_ID = 'vm-gemini-full-export-bar';
  const STORAGE_COLLAPSED_KEY = 'vm_gemini_full_export_collapsed';
  const STORAGE_POS_KEY = 'vm_gemini_full_export_pos_v1';
  const STORAGE_PREFS_KEY = 'vm_gemini_full_export_prefs_v1';

  const VIEWPORT_MARGIN = 8;
  const MOUSE_DRAG_THRESHOLD_PX = 6;
  const TOUCH_HOLD_MS = 320;
  const TOUCH_CANCEL_MOVE_PX = 10;

  const DEFAULT_PREFS = {
    privacyScrub: false,
    scrubThinking: true,
    scrubTimestamps: true,
    customRedactions: '',
    pdfTheme: 'dark', // 'dark' (default screen/Discord) | 'light' (grayscale/black-toner print)
  };

  let isExporting = false;
  let uiApi = null;
  let currentPrefs = null;

  // =========================================================================
  // 1. Storage & Preferences Helpers (Sandboxed / file:// Safe)
  // =========================================================================

  function safeStorageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch {
      // ignore
    }
  }

  function safeStorageRemove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }

  function loadPrefs() {
    if (currentPrefs) return currentPrefs;
    try {
      const raw = safeStorageGet(STORAGE_PREFS_KEY);
      if (!raw) return { ...DEFAULT_PREFS };
      const parsed = JSON.parse(raw);
      return {
        privacyScrub: Boolean(parsed.privacyScrub),
        scrubThinking: parsed.scrubThinking !== false,
        scrubTimestamps: parsed.scrubTimestamps !== false,
        customRedactions: typeof parsed.customRedactions === 'string' ? parsed.customRedactions : '',
        pdfTheme: parsed.pdfTheme === 'light' ? 'light' : 'dark',
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  function savePrefs(prefs) {
    currentPrefs = { ...prefs };
    safeStorageSet(STORAGE_PREFS_KEY, JSON.stringify(currentPrefs));
  }

  // =========================================================================
  // 2. DOM & Shadow-DOM Traversal Helpers (Trusted Types Safe)
  // =========================================================================

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function queryAllDeep(root, selector, results = []) {
    if (!root || !root.querySelectorAll) return results;
    let matches;
    try {
      matches = root.querySelectorAll(selector);
    } catch {
      return results;
    }
    for (const el of matches) results.push(el);

    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot && el.id !== UI_ID) {
        queryAllDeep(el.shadowRoot, selector, results);
      }
    }
    return results;
  }

  function filterOutNested(elements) {
    const unique = Array.from(new Set(elements));
    return unique.filter(el => !unique.some(other => other !== el && other.contains(el)));
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function cleanText(str) {
    return String(str ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function formatExportTimestamp(isoStr, { dateOnly = false } = {}) {
    const d = new Date(isoStr);
    if (dateOnly) {
      return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  function isIgnoredChrome(el, { allowThoughts = false } = {}) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.id === UI_ID) return true;
    const tag = el.tagName.toLowerCase();

    const blockedTags = new Set([
      'script', 'style', 'noscript', 'template', 'iframe',
      'button', 'mat-icon', 'gem-icon', 'gem-icon-button',
      'mat-ripple', 'mat-progress-spinner', 'mat-progress-bar',
      'source-footnote', 'tts-control', 'message-actions',
      'response-actions', 'thumb-up-button', 'thumb-down-button',
      'copy-button', 'share-button',
    ]);
    if (!allowThoughts) {
      blockedTags.add('model-thoughts');
      blockedTags.add('thought-content');
      blockedTags.add('spark-thinking-steps');
    }
    if (blockedTags.has(tag)) return true;

    if (el.getAttribute('aria-hidden') === 'true' && tag !== 'math') {
      if (!el.classList.contains('katex-mathml')) return true;
    }

    const cls = typeof el.className === 'string' ? el.className : '';
    if (
      /\b(cdk-visually-hidden|visually-hidden|sr-only|screen-reader-model-response-label|code-block-decoration|buttons-container|action-buttons|response-footer|model-response-footer|feedback-buttons|copy-button|edit-button|thoughts-header|thoughts-header-button|thinking-header|new-file-preview-file|file-preview-container)\b/i.test(cls)
    ) {
      return true;
    }
    if (!allowThoughts && /\b(thoughts-container|model-thoughts|spark-thinking-container|thinking-collapsible)\b/i.test(cls)) {
      return true;
    }

    return false;
  }

  // =========================================================================
  // 3. Privacy Scrubbing Engine (Deterministic PII/Secrets + Custom Terms)
  // =========================================================================

  function buildScrubRules(customRedactions) {
    const rules = [
      // API keys, bearer tokens, JWTs, GitHub/Google/OpenAI/AWS tokens
      { re: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g, rep: 'Bearer [REDACTED_TOKEN]' },
      { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, rep: '[REDACTED_JWT]' },
      { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, rep: '[REDACTED_TOKEN]' },
      { re: /\bAIza[0-9A-Za-z\-_]{30,}\b/g, rep: '[REDACTED_API_KEY]' },
      { re: /\bsk-[A-Za-z0-9\-_]{20,}\b/g, rep: '[REDACTED_API_KEY]' },
      { re: /\bAKIA[0-9A-Z]{16}\b/g, rep: '[REDACTED_AWS_KEY]' },
      // Email addresses
      { re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, rep: '[REDACTED_EMAIL]' },
      // Windows / macOS / Linux home directory usernames
      { re: /([A-Za-z]:\\Users\\)([^\\\s"'<>|]+)/gi, rep: '$1[USER]' },
      { re: /(\/(?:Users|home)\/)([^/\s"'<>|]+)/g, rep: '$1[USER]' },
      // Phone numbers (US/intl formats, avoiding plain short numbers/dates)
      { re: /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g, rep: '[REDACTED_PHONE]' },
      // IPv4 addresses (excluding common localhost/version-like false positives via boundary)
      { re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, rep: '[REDACTED_IP]' },
    ];

    const customTerms = String(customRedactions || '')
      .split(/[\n,;]+/)
      .map(s => s.trim())
      .filter(s => s.length >= 2);

    for (const term of customTerms) {
      rules.push({
        re: new RegExp(escapeRegExp(term), 'gi'),
        rep: '[REDACTED]',
      });
    }

    return rules;
  }

  function scrubText(str, rules, counter) {
    if (!str) return str;
    let out = String(str);
    for (const { re, rep } of rules) {
      re.lastIndex = 0;
      out = out.replace(re, (...args) => {
        counter.redactions++;
        if (rep.includes('$1')) {
          return rep.replace('$1', args[1] || '');
        }
        return rep;
      });
    }
    return out;
  }

  function scrubHtmlTextOnly(html, rules, counter) {
    if (!html) return html;
    // Scrub only text outside HTML tags so data:image/... base64 URIs and markup attributes stay intact
    return String(html).replace(/(>|^)([^<]+)/g, (match, prefix, text) => {
      return prefix + scrubText(text, rules, counter);
    });
  }

  function applyPrivacyScrub(session, prefs) {
    const rules = buildScrubRules(prefs.customRedactions);
    const counter = { redactions: 0 };

    const scrubbedTurns = session.turns.map(turn => {
      const stripThoughts = Boolean(prefs.scrubThinking);
      const nextTurn = {
        ...turn,
        html: scrubHtmlTextOnly(turn.html, rules, counter),
        plainText: scrubText(turn.plainText, rules, counter),
        thoughtsHtml: stripThoughts ? '' : scrubHtmlTextOnly(turn.thoughtsHtml, rules, counter),
        thoughtsText: stripThoughts ? '' : scrubText(turn.thoughtsText, rules, counter),
        thoughtsTitle: stripThoughts ? '' : scrubText(turn.thoughtsTitle, rules, counter),
        thoughtsStepCount: stripThoughts ? 0 : turn.thoughtsStepCount,
        files: (turn.files || []).map(f => ({
          name: scrubText(f.name, rules, counter),
          meta: f.meta,
        })),
        images: (turn.images || []).map(img => ({
          ...img,
          alt: scrubText(img.alt, rules, counter),
        })),
      };
      return nextTurn;
    });

    const thinkingPanels = scrubbedTurns.filter(t => Boolean(t.thoughtsText)).length;

    return {
      session: {
        ...session,
        title: scrubText(session.title, rules, counter),
        sourceUrl: prefs.scrubTimestamps ? '[REDACTED_URL]' : session.sourceUrl,
        exportedAt: prefs.scrubTimestamps ? session.exportedAt.slice(0, 10) : session.exportedAt,
        privacyScrubbed: true,
        stats: {
          ...session.stats,
          thinkingPanels,
        },
        turns: scrubbedTurns,
      },
      redactionCount: counter.redactions,
    };
  }

  // =========================================================================
  // 4. Auto-Scroll History Loader (for long virtualized/lazy chats)
  // =========================================================================

  function findChatScroller() {
    const candidates = [
      ...queryAllDeep(document, 'infinite-scroller'),
      ...queryAllDeep(document, '.chat-history, [data-test-id="chat-history-container"], .conversation-container'),
    ];
    for (const el of candidates) {
      if (el.scrollHeight > el.clientHeight + 40) return el;
    }
    const firstTurn = queryAllDeep(document, 'user-query, model-response')[0];
    let cur = firstTurn ? firstTurn.parentElement : null;
    while (cur && cur !== document.body) {
      const style = getComputedStyle(cur);
      if (/(auto|scroll)/i.test(style.overflowY) && cur.scrollHeight > cur.clientHeight + 40) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  async function loadFullHistory(setStatus) {
    const scroller = findChatScroller();
    if (!scroller) return;

    const initialScrollTop = scroller.scrollTop;
    let prevCount = queryAllDeep(document, 'user-query, model-response').length;
    let stableRounds = 0;

    setStatus('Loading full history…');
    for (let i = 0; i < 18; i++) {
      scroller.scrollTop = 0;
      await sleep(350);
      const currentCount = queryAllDeep(document, 'user-query, model-response').length;
      if (currentCount > prevCount) {
        prevCount = currentCount;
        stableRounds = 0;
        setStatus(`Loading history (${currentCount} blocks)…`);
      } else {
        stableRounds++;
        if (stableRounds >= 2) break;
      }
    }

    scroller.scrollTop = initialScrollTop;
    await sleep(150);
  }

  // =========================================================================
  // 5. Auto-Expand Collapsed Gemini Thinking Panels (Standard + Task Mode)
  // =========================================================================

  function getStandardThoughtContentNodes(thoughtsEl) {
    const direct = queryAllDeep(
      thoughtsEl,
      'thought-content, .thoughts-content, .thought-content, [class*="thoughts-content"], .markdown, message-content'
    );
    return filterOutNested(direct).filter(el => {
      const txt = (el.innerText || el.textContent || '').trim();
      return txt.length > 0;
    });
  }

  function findStandardThoughtToggle(thoughtsEl) {
    const selectors = [
      'button[data-test-id="thoughts-header-button"]',
      'button.thoughts-header-button',
      'button[aria-label*="thinking" i]',
      'button[aria-label*="thought" i]',
      '.thoughts-header button',
      'button',
    ];
    for (const sel of selectors) {
      const btns = queryAllDeep(thoughtsEl, sel);
      for (const btn of btns) {
        const label = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || '')).trim();
        if (/thinking|thought/i.test(label) || sel !== 'button') return btn;
      }
    }
    return null;
  }

  function isStandardThoughtCollapsed(thoughtsEl, toggleBtn) {
    if (toggleBtn) {
      const expandedAttr = toggleBtn.getAttribute('aria-expanded');
      if (expandedAttr === 'false') return true;
      if (expandedAttr === 'true') return getStandardThoughtContentNodes(thoughtsEl).length === 0;
      const label = ((toggleBtn.getAttribute('aria-label') || '') + ' ' + (toggleBtn.textContent || '')).trim();
      if (/hide\s+thinking/i.test(label)) return false;
      if (/show\s+thinking/i.test(label)) return true;
    }
    return getStandardThoughtContentNodes(thoughtsEl).length === 0;
  }

  async function expandAllThoughts(setStatus) {
    const clickedToggles = [];

    const sparkBlocks = filterOutNested(queryAllDeep(document, 'spark-thinking-steps, .spark-thinking-container'));
    let expandedSpark = 0;
    for (const block of sparkBlocks) {
      const header = queryAllDeep(block, '.thinking-header.clickable, .thinking-header[aria-expanded]')[0];
      if (!header) continue;
      const isCollapsed =
        header.getAttribute('aria-expanded') === 'false' ||
        Boolean(queryAllDeep(block, '.thinking-collapsible.collapsed')[0]);

      if (isCollapsed) {
        expandedSpark++;
        setStatus(`Expanding steps (${expandedSpark}/${sparkBlocks.length})…`);
        try { header.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch { /* ignore */ }
        header.click();
        clickedToggles.push(header);
        await sleep(220);
      }
    }

    const thoughtBlocks = filterOutNested(queryAllDeep(document, 'model-thoughts, .thoughts-container'));
    let expandedStd = 0;
    for (const block of thoughtBlocks) {
      const btn = findStandardThoughtToggle(block);
      if (!btn) continue;
      if (isStandardThoughtCollapsed(block, btn)) {
        expandedStd++;
        setStatus(`Expanding thinking (${expandedStd}/${thoughtBlocks.length})…`);
        try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch { /* ignore */ }
        btn.click();
        clickedToggles.push(btn);

        const deadline = Date.now() + 2200;
        while (Date.now() < deadline) {
          await sleep(90);
          if (getStandardThoughtContentNodes(block).length > 0) break;
        }
      }
    }

    if (clickedToggles.length > 0) await sleep(200);
    return clickedToggles;
  }

  async function restoreCollapsedThoughts(clickedToggles) {
    for (const el of clickedToggles) {
      try {
        if (document.contains(el)) el.click();
      } catch {
        // ignore
      }
    }
  }

  // =========================================================================
  // 6. Image Embedding Pipeline (CORS-Bypassing via GM_xmlhttpRequest)
  // =========================================================================

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('FileReader failed'));
      reader.readAsDataURL(blob);
    });
  }

  function gmFetchBlob(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest unavailable'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        anonymous: false,
        timeout: 20000,
        onload: res => {
          if (res.status >= 200 && res.status < 300 && res.response) {
            resolve(res.response);
          } else {
            reject(new Error(`GM HTTP ${res.status}`));
          }
        },
        onerror: () => reject(new Error('GM network error')),
        ontimeout: () => reject(new Error('GM timeout')),
      });
    });
  }

  function canvasToDataUrl(imgEl) {
    try {
      const w = imgEl.naturalWidth || imgEl.width;
      const h = imgEl.naturalHeight || imgEl.height;
      if (!w || !h) return null;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(imgEl, 0, 0, w, h);
      return canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }

  async function imageElementToDataUrl(imgEl, cache) {
    const src = imgEl.currentSrc || imgEl.getAttribute('src') || '';
    if (!src) return { dataUrl: '', originalSrc: '', embedded: false };
    if (src.startsWith('data:')) return { dataUrl: src, originalSrc: src, embedded: true };
    if (cache.has(src)) return cache.get(src);

    let result = { dataUrl: src, originalSrc: src, embedded: false };

    if (src.startsWith('blob:') || src.startsWith(window.location.origin)) {
      try {
        const res = await fetch(src, { credentials: 'include' });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) {
            result = { dataUrl: await blobToDataUrl(blob), originalSrc: src, embedded: true };
            cache.set(src, result);
            return result;
          }
        }
      } catch { /* fall through */ }
    }

    try {
      const blob = await gmFetchBlob(src);
      if (blob && blob.size > 0) {
        result = { dataUrl: await blobToDataUrl(blob), originalSrc: src, embedded: true };
        cache.set(src, result);
        return result;
      }
    } catch { /* fall through */ }

    try {
      const res = await fetch(src, { credentials: 'include', mode: 'cors' });
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) {
          result = { dataUrl: await blobToDataUrl(blob), originalSrc: src, embedded: true };
          cache.set(src, result);
          return result;
        }
      }
    } catch { /* fall through */ }

    const fromCanvas = canvasToDataUrl(imgEl);
    if (fromCanvas) result = { dataUrl: fromCanvas, originalSrc: src, embedded: true };

    cache.set(src, result);
    return result;
  }

  function isContentImage(imgEl) {
    if (!imgEl || imgEl.tagName.toLowerCase() !== 'img') return false;
    const src = imgEl.currentSrc || imgEl.getAttribute('src') || '';
    if (!src) return false;

    if (
      imgEl.closest(
        'mat-icon, gem-icon, gem-icon-button, response-actions, message-actions, .response-footer, .action-buttons, .feedback-buttons'
      )
    ) {
      return false;
    }

    const alt = (imgEl.getAttribute('alt') || '').trim().toLowerCase();
    if (/\b(icon|logo|avatar|profile\s*photo|google\s*account|sparkle|badge|favicon)\b/i.test(alt)) {
      return false;
    }
    if (/gstatic\.com\/.*(mediatype|icon|favicon|symbol)/i.test(src)) return false;

    const w = imgEl.naturalWidth || imgEl.clientWidth || 0;
    const h = imgEl.naturalHeight || imgEl.clientHeight || 0;
    if (w > 0 && h > 0 && w <= 44 && h <= 44) return false;

    return true;
  }

  // =========================================================================
  // 7. Safe Semantic HTML Serializer (from live Gemini DOM)
  // =========================================================================

  function extractCodeBlockHtml(el) {
    const codeEl = el.querySelector('pre code, code') || el.querySelector('pre');
    if (!codeEl) return '';

    let lang = '';
    const langMatch = (codeEl.className || '').match(/language-([a-z0-9_+#.-]+)/i);
    if (langMatch) {
      lang = langMatch[1];
    } else {
      const header = el.querySelector('.code-block-decoration span, .code-block-header span, [class*="language"]');
      if (header) {
        const txt = header.textContent.trim().toLowerCase();
        if (txt && txt !== 'copy code' && txt.length < 24) lang = txt;
      }
    }

    const code = (codeEl.textContent || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
    const displayLang = lang || 'text';
    return (
      `<div class="code-card">` +
      `<div class="code-card-head">` +
      `<span class="code-lang">${escapeHtml(displayLang)}</span>` +
      `<button type="button" class="copy-code-btn" data-copy-code data-tip="Copy code block to clipboard">Copy</button>` +
      `</div>` +
      `<pre><code class="language-${escapeHtml(displayLang)}">${escapeHtml(code)}</code></pre>` +
      `</div>`
    );
  }

  function extractMathHtml(el) {
    const mathEl = el.querySelector('math');
    if (mathEl) {
      const clone = mathEl.cloneNode(true);
      return `<span class="math-expr">${clone.outerHTML}</span>`;
    }
    const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
    if (annotation && annotation.textContent) {
      return `<code class="math-fallback">${escapeHtml(annotation.textContent.trim())}</code>`;
    }
    return escapeHtml(el.textContent || '');
  }

  function extractCanvasChipTitle(node) {
    const titleEl = queryAllDeep(
      node,
      '[class*="title"], [data-test-id*="title"], h1, h2, h3, .chip-title'
    ).find(el => {
      const t = (el.innerText || el.textContent || '').trim();
      return t.length > 0 && t.length < 140;
    });
    const raw = titleEl
      ? cleanText(titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ')
      : (cleanText(node.innerText || node.textContent || '')
          .split('\n')
          .map(l => l.trim())
          .filter(l => l && !/^(Open|Download|Copy|Share)$/i.test(l))[0] || 'Canvas Artifact');

    return raw.replace(/\s+(Download|Open|Copy)$/i, '').trim().slice(0, 120);
  }

  async function serializeImageElement(imgEl, ctx) {
    if (!isContentImage(imgEl)) return '';
    const info = await imageElementToDataUrl(imgEl, ctx.imgCache);
    if (!info.dataUrl) return '';
    if (ctx.seenInlineImgs.has(info.originalSrc)) return '';
    ctx.seenInlineImgs.add(info.originalSrc);
    ctx.embeddedImageCount++;
    const alt = imgEl.getAttribute('alt') || 'Image';
    const dims = imgEl.naturalWidth && imgEl.naturalHeight ? ` · ${imgEl.naturalWidth}×${imgEl.naturalHeight}` : '';
    const note = info.embedded ? '' : ' (external link: image could not be embedded)';
    const caption = (alt && alt !== 'Image' ? alt : 'Image') + dims + note;
    return (
      `<figure class="inline-figure">` +
      `<img src="${escapeHtml(info.dataUrl)}" alt="${escapeHtml(alt)}" loading="lazy" tabindex="0" role="button" aria-label="View full-size image: ${escapeHtml(alt)}" data-lightbox-img data-tip="Open full-size preview">` +
      `<figcaption>${escapeHtml(caption)}</figcaption>` +
      `</figure>`
    );
  }

  async function serializeNodeToHtml(node, ctx) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.nodeValue || '');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();
    const cls = typeof node.className === 'string' ? node.className : '';

    if (tag === 'button') {
      const imgs = queryAllDeep(node, 'img').filter(isContentImage);
      if (imgs.length > 0) {
        let out = '';
        for (const img of imgs) out += await serializeImageElement(img, ctx);
        return out;
      }
      return '';
    }

    if (isIgnoredChrome(node, { allowThoughts: ctx.allowThoughts })) return '';

    if (
      tag === 'immersive-entry-chip' ||
      tag === 'canvas-entry-chip' ||
      /\b(immersive-entry-chip|canvas-chip|artifact-chip)\b/i.test(cls)
    ) {
      const label = extractCanvasChipTitle(node);
      if (!label) return '';
      return (
        `<div class="canvas-chip">` +
        `<span class="canvas-chip-badge">Canvas</span>` +
        `<span class="canvas-chip-title">${escapeHtml(label)}</span>` +
        `</div>`
      );
    }

    if (tag === 'code-block' || (tag === 'pre' && !node.closest('code-block'))) {
      return extractCodeBlockHtml(node);
    }

    if (cls.includes('katex') && !node.closest('.katex-mathml')) {
      if (node.classList.contains('katex-display')) return `<div class="math-block">${extractMathHtml(node)}</div>`;
      if (node.classList.contains('katex')) return extractMathHtml(node);
    }

    if (tag === 'img') return serializeImageElement(node, ctx);

    if (tag === 'table') {
      const inner = await serializeChildrenToHtml(node, ctx);
      return `<div class="table-wrap"><table>${inner}</table></div>`;
    }

    if (tag === 'br') return '<br>';
    if (tag === 'hr') return '<hr>';

    const inner = await serializeChildrenToHtml(node, ctx);

    const simpleTags = new Set([
      'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'ul', 'ol', 'li', 'blockquote',
      'strong', 'b', 'em', 'i', 'del', 's', 'u', 'sub', 'sup', 'mark', 'code',
      'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'dl', 'dt', 'dd',
    ]);

    if (simpleTags.has(tag)) {
      if (tag === 'p' && !inner.trim()) return '';
      return `<${tag}>${inner}</${tag}>`;
    }

    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      const safeHref = /^(https?:|mailto:|#)/i.test(href) ? href : '';
      if (!safeHref) return inner;
      const label = inner.trim() || escapeHtml(safeHref);
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    }

    return inner;
  }

  async function serializeChildrenToHtml(el, ctx) {
    let out = '';
    for (const child of el.childNodes) out += await serializeNodeToHtml(child, ctx);
    return out;
  }

  // =========================================================================
  // 8. Structured Turn Extraction (User + Attachments + Thoughts + Gemini)
  // =========================================================================

  async function extractAttachmentsFromUserEl(userEl, imgCache) {
    const images = [];
    const files = [];
    const seenImgSrcs = new Set();
    const seenFileNames = new Set();

    const imgs = queryAllDeep(userEl, 'img').filter(isContentImage);
    for (const img of imgs) {
      const info = await imageElementToDataUrl(img, imgCache);
      if (!info.dataUrl || seenImgSrcs.has(info.originalSrc)) continue;
      seenImgSrcs.add(info.originalSrc);
      images.push({
        dataUrl: info.dataUrl,
        alt: img.getAttribute('alt') || 'Uploaded image',
        embedded: info.embedded,
        width: img.naturalWidth || null,
        height: img.naturalHeight || null,
      });
    }

    const fileButtons = queryAllDeep(userEl, 'button.new-file-preview-file, [class*="new-file-preview-file"]');
    for (const btn of fileButtons) {
      if (queryAllDeep(btn, 'img').some(isContentImage)) continue;
      const ariaName = (btn.getAttribute('aria-label') || '').trim();
      const rawText = cleanText(btn.innerText || btn.textContent || '');
      const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);

      let badge = '';
      let name = ariaName;
      if (lines.length >= 2 && lines[0].length <= 8 && /^[A-Z0-9._-]+$/.test(lines[0])) {
        badge = lines[0];
        if (!name) name = lines.slice(1).join(' ');
      } else if (!name) {
        name = lines[0] || rawText;
      }

      if (!name || seenFileNames.has(name)) continue;
      seenFileNames.add(name);
      files.push({ name, meta: badge });
    }

    if (!files.length) {
      const fileNodes = filterOutNested(
        queryAllDeep(
          userEl,
          'user-query-file-preview, uploader-file-preview, file-preview, [data-test-id*="file-preview"], [class*="attachment-card"]'
        )
      );
      for (const node of fileNodes) {
        if (queryAllDeep(node, 'img').some(isContentImage)) continue;
        const rawText = cleanText(node.innerText || node.textContent || '');
        if (!rawText) continue;
        const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
        let name = lines[0] || rawText;
        let meta = lines.slice(1).join(' · ');
        if (lines.length >= 2 && lines[0].length <= 8 && /^[A-Z0-9._-]+$/.test(lines[0])) {
          meta = lines[0];
          name = lines.slice(1).join(' ');
        }
        if (seenFileNames.has(name)) continue;
        seenFileNames.add(name);
        files.push({ name, meta });
      }
    }

    return { images, files, seenImgSrcs };
  }

  async function extractUserTurn(userEl, imgCache, counters) {
    const { images, files, seenImgSrcs } = await extractAttachmentsFromUserEl(userEl, imgCache);
    counters.images += images.length;
    counters.files += files.length;

    const textContainer =
      queryAllDeep(userEl, '.query-text, [class*="query-text"], user-query-content')[0] || userEl;

    const ctx = {
      allowThoughts: false,
      imgCache,
      seenInlineImgs: new Set(seenImgSrcs),
      embeddedImageCount: 0,
    };

    const html = (await serializeNodeToHtml(textContainer, ctx)).trim();
    const plainFromDom = cleanText(
      Array.from(queryAllDeep(textContainer, 'p, .query-text-line'))
        .map(el => el.innerText || el.textContent || '')
        .filter(Boolean)
        .join('\n') ||
        (textContainer.innerText || textContainer.textContent || '').replace(/^You said\s*/i, '')
    );

    counters.images += ctx.embeddedImageCount;

    const finalHtml = /<(p|div|ul|ol|pre|blockquote|h[1-6]|table)\b/i.test(html)
      ? html
      : plainFromDom
        ? `<p>${escapeHtml(plainFromDom).replace(/\n/g, '<br>')}</p>`
        : '';

    return {
      role: 'user',
      html: finalHtml,
      plainText: plainFromDom,
      images,
      files,
      thoughtsHtml: '',
      thoughtsText: '',
      thoughtsTitle: '',
      thoughtsStepCount: 0,
    };
  }

  async function extractSparkThinking(container, imgCache, counters) {
    const sparkBlocks = filterOutNested(queryAllDeep(container, 'spark-thinking-steps, .spark-thinking-container'));
    if (!sparkBlocks.length) return null;

    let title = '';
    const stepItemsHtml = [];
    const stepTexts = [];

    for (const block of sparkBlocks) {
      const headerEl = queryAllDeep(block, '.thinking-header')[0];
      if (headerEl && !title) {
        title = cleanText(headerEl.getAttribute('aria-label') || headerEl.innerText || headerEl.textContent || '');
      }

      const rows = queryAllDeep(block, '.step-row');
      if (rows.length > 0) {
        for (const row of rows) {
          const isToolStep = Boolean(row.querySelector('gem-icon, .step-icon, mat-icon'));
          const textNode = row.querySelector('.step-text') || row;
          const tCtx = { allowThoughts: true, imgCache, seenInlineImgs: new Set(), embeddedImageCount: 0 };
          const rowHtml = (await serializeNodeToHtml(textNode, tCtx)).trim();
          const rowTxt = cleanText(textNode.innerText || textNode.textContent || '');
          counters.images += tCtx.embeddedImageCount;
          if (!rowHtml && !rowTxt) continue;

          stepTexts.push(rowTxt);
          stepItemsHtml.push(
            `<li class="spark-step ${isToolStep ? 'spark-step-tool' : 'spark-step-thought'}">` +
            `<span class="spark-step-dot" aria-hidden="true">${isToolStep ? '⚙' : '•'}</span>` +
            `<div class="spark-step-body">${rowHtml || escapeHtml(rowTxt)}</div>` +
            `</li>`
          );
        }
      } else {
        const collapsible = queryAllDeep(block, '.thinking-collapsible, .steps-list')[0];
        if (collapsible) {
          const tCtx = { allowThoughts: true, imgCache, seenInlineImgs: new Set(), embeddedImageCount: 0 };
          const h = (await serializeNodeToHtml(collapsible, tCtx)).trim();
          const txt = cleanText(collapsible.innerText || collapsible.textContent || '');
          counters.images += tCtx.embeddedImageCount;
          if (h || txt) {
            stepTexts.push(txt);
            stepItemsHtml.push(`<li class="spark-step"><div class="spark-step-body">${h || escapeHtml(txt)}</div></li>`);
          }
        }
      }
    }

    if (!stepItemsHtml.length) return null;

    return {
      title: title || 'Gemini Thinking & Steps',
      html: `<ol class="spark-steps-list">${stepItemsHtml.join('')}</ol>`,
      text: cleanText(stepTexts.join('\n')),
      stepCount: stepItemsHtml.length,
    };
  }

  async function extractStandardThinking(container, imgCache, counters) {
    const thoughtBlocks = filterOutNested(queryAllDeep(container, 'model-thoughts, .thoughts-container'));
    if (!thoughtBlocks.length) return null;

    const htmlParts = [];
    const textParts = [];

    for (const tb of thoughtBlocks) {
      const contentNodes = getStandardThoughtContentNodes(tb);
      for (const target of contentNodes) {
        const tCtx = { allowThoughts: true, imgCache, seenInlineImgs: new Set(), embeddedImageCount: 0 };
        const tHtml = (await serializeNodeToHtml(target, tCtx)).trim();
        const tTxt = cleanText(target.innerText || target.textContent || '');
        counters.images += tCtx.embeddedImageCount;
        if (tHtml || tTxt) {
          htmlParts.push(tHtml || `<p>${escapeHtml(tTxt).replace(/\n/g, '<br>')}</p>`);
          textParts.push(tTxt);
        }
      }
    }

    if (!htmlParts.length) return null;

    return {
      title: 'Gemini Thinking Process',
      html: htmlParts.join('\n'),
      text: cleanText(textParts.join('\n\n')),
      stepCount: 0,
    };
  }

  async function extractModelTurn(container, imgCache, counters) {
    const sparkThoughts = await extractSparkThinking(container, imgCache, counters);
    const stdThoughts = await extractStandardThinking(container, imgCache, counters);

    let thoughtsTitle = '';
    let thoughtsHtml = '';
    let thoughtsText = '';
    let thoughtsStepCount = 0;

    if (sparkThoughts && stdThoughts) {
      thoughtsTitle = sparkThoughts.title;
      thoughtsHtml = sparkThoughts.html + '\n' + stdThoughts.html;
      thoughtsText = cleanText(sparkThoughts.text + '\n\n' + stdThoughts.text);
      thoughtsStepCount = sparkThoughts.stepCount;
    } else if (sparkThoughts) {
      thoughtsTitle = sparkThoughts.title;
      thoughtsHtml = sparkThoughts.html;
      thoughtsText = sparkThoughts.text;
      thoughtsStepCount = sparkThoughts.stepCount;
    } else if (stdThoughts) {
      thoughtsTitle = stdThoughts.title;
      thoughtsHtml = stdThoughts.html;
      thoughtsText = stdThoughts.text;
    }

    if (thoughtsText) counters.thoughts++;

    const thoughtAncestorSel = 'model-thoughts, thought-content, .thoughts-container, spark-thinking-steps, .spark-thinking-container';
    let contentBlocks = queryAllDeep(container, 'message-content').filter(el => !el.closest(thoughtAncestorSel));
    if (!contentBlocks.length) {
      contentBlocks = queryAllDeep(container, '.markdown, .model-response-text').filter(
        el => !el.closest(thoughtAncestorSel)
      );
    }
    const targets = contentBlocks.length ? filterOutNested(contentBlocks) : [container];

    const seenInlineImgs = new Set();
    const rCtx = { allowThoughts: false, imgCache, seenInlineImgs, embeddedImageCount: 0 };

    const htmlParts = [];
    const textParts = [];
    for (const t of targets) {
      const h = (await serializeNodeToHtml(t, rCtx)).trim();
      const txt = cleanText(t.innerText || t.textContent || '');
      if (h) htmlParts.push(h);
      if (txt) textParts.push(txt);
    }
    counters.images += rCtx.embeddedImageCount;

    const extraImages = [];
    const allImgs = queryAllDeep(container, 'img').filter(
      img => !img.closest(thoughtAncestorSel) && isContentImage(img)
    );
    for (const img of allImgs) {
      const info = await imageElementToDataUrl(img, imgCache);
      if (!info.dataUrl || seenInlineImgs.has(info.originalSrc)) continue;
      seenInlineImgs.add(info.originalSrc);
      extraImages.push({
        dataUrl: info.dataUrl,
        alt: img.getAttribute('alt') || 'Generated image',
        embedded: info.embedded,
        width: img.naturalWidth || null,
        height: img.naturalHeight || null,
      });
      counters.images++;
    }

    return {
      role: 'model',
      html: htmlParts.join('\n'),
      plainText: cleanText(textParts.join('\n\n')),
      images: extraImages,
      files: [],
      thoughtsHtml,
      thoughtsText,
      thoughtsTitle,
      thoughtsStepCount,
    };
  }

  async function extractSessionData(setStatus) {
    const imgCache = new Map();
    const counters = { images: 0, files: 0, thoughts: 0 };
    const turns = [];

    const shareTurns = filterOutNested(queryAllDeep(document, 'share-turn-viewer'));
    if (shareTurns.length > 0) {
      for (let i = 0; i < shareTurns.length; i++) {
        setStatus(`Capturing turn ${i + 1}/${shareTurns.length}…`);
        const viewer = shareTurns[i];
        const userEl = queryAllDeep(viewer, 'user-query')[0];
        if (userEl) {
          const u = await extractUserTurn(userEl, imgCache, counters);
          if (u.plainText || u.images.length || u.files.length) turns.push(u);
        }
        const respEl =
          queryAllDeep(viewer, 'model-response')[0] ||
          queryAllDeep(viewer, 'response-container')[0] ||
          queryAllDeep(viewer, 'message-content')[0];
        if (respEl) {
          const m = await extractModelTurn(respEl, imgCache, counters);
          if (m.plainText || m.thoughtsText || m.images.length) turns.push(m);
        }
      }
    } else {
      const nodes = filterOutNested(
        queryAllDeep(document, 'user-query, model-response, response-container')
      );
      for (let i = 0; i < nodes.length; i++) {
        setStatus(`Capturing block ${i + 1}/${nodes.length}…`);
        const el = nodes[i];
        const tag = el.tagName.toLowerCase();
        if (tag === 'user-query') {
          const u = await extractUserTurn(el, imgCache, counters);
          if (u.plainText || u.images.length || u.files.length) turns.push(u);
        } else {
          const m = await extractModelTurn(el, imgCache, counters);
          if (m.plainText || m.thoughtsText || m.images.length) turns.push(m);
        }
      }
    }

    const title = (document.title || 'Gemini Session')
      .replace(/\s*[-|–—]\s*Google Gemini.*$/i, '')
      .replace(/^\s*Gemini\s*[-|–—]?\s*/i, '')
      .trim() || 'Gemini Session';

    return {
      schemaVersion: '1.4',
      title,
      sourceUrl: window.location.href,
      exportedAt: new Date().toISOString(),
      privacyScrubbed: false,
      stats: {
        totalTurns: turns.length,
        userTurns: turns.filter(t => t.role === 'user').length,
        modelTurns: turns.filter(t => t.role === 'model').length,
        thinkingPanels: counters.thoughts,
        embeddedImages: counters.images,
        attachedFiles: counters.files,
      },
      turns,
    };
  }

  // =========================================================================
  // 9. Standalone Offline HTML Archive Generator (Dark-First, 66ch, Grayscale-Safe Print)
  // =========================================================================

  function renderAttachmentsHtml(turn, { forPrint = false } = {}) {
    const parts = [];

    if (turn.files && turn.files.length > 0) {
      const chips = turn.files
        .map(
          f =>
            `<div class="file-chip">` +
            (f.meta
              ? `<span class="file-chip-badge">${escapeHtml(f.meta)}</span>`
              : `<span class="file-chip-badge">FILE</span>`) +
            `<span class="file-chip-name">${escapeHtml(f.name)}</span>` +
            `</div>`
        )
        .join('');
      parts.push(`<div class="file-chips">${chips}</div>`);
    }

    if (turn.images && turn.images.length > 0) {
      const cards = turn.images
        .map((img, idx) => {
          const altText = img.alt || `Attachment ${idx + 1}`;
          const interactiveAttrs = forPrint
            ? ''
            : ` loading="lazy" tabindex="0" role="button" aria-label="View full-size image: ${escapeHtml(altText)}" data-lightbox-img data-tip="Open full-size preview"`;
          return (
            `<figure class="media-card">` +
            `<img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(altText)}"${interactiveAttrs}>` +
            `<figcaption>${escapeHtml(img.alt || `Image ${idx + 1}`)}${img.width && img.height ? ` · ${img.width}×${img.height}` : ''}${img.embedded ? '' : ' (external)'}</figcaption>` +
            `</figure>`
          );
        })
        .join('');
      parts.push(`<div class="media-grid">${cards}</div>`);
    }

    return parts.join('');
  }

  function buildStandaloneHtml(session, prefs) {
    const exportedReadable = formatExportTimestamp(session.exportedAt, {
      dateOnly: Boolean(session.privacyScrubbed && prefs.scrubTimestamps),
    });
    const hasThoughts = session.stats.thinkingPanels > 0;
    const tocItems = [];
    let promptNum = 0;

    const turnsHtml = session.turns
      .map((turn, idx) => {
        const turnId = `turn-${idx + 1}`;
        const isUser = turn.role === 'user';

        const rawPreview = (
          turn.plainText ||
          turn.thoughtsTitle ||
          (turn.images.length ? '[Image attachment]' : turn.files.length ? `[File: ${turn.files[0].name}]` : '')
        ).replace(/\s+/g, ' ').trim();

        const shortPreview = rawPreview.slice(0, 90) + (rawPreview.length > 90 ? '…' : '');
        const previewTipAttr = rawPreview.length > 90 ? ` data-tip="${escapeHtml(rawPreview.slice(0, 240))}"` : '';

        if (isUser) {
          promptNum++;
          const tocPreview = rawPreview.slice(0, 68) + (rawPreview.length > 68 ? '…' : '');
          const tocTipAttr = rawPreview.length > 68 ? ` data-tip="${escapeHtml(rawPreview.slice(0, 200))}"` : '';
          tocItems.push(
            `<a class="toc-item" href="#${turnId}"${tocTipAttr}><span class="toc-num">${promptNum}</span><span class="toc-label">${escapeHtml(tocPreview)}</span></a>`
          );
        }

        const thinkingWordCount = turn.thoughtsText
          ? turn.thoughtsText.split(/\s+/).filter(Boolean).length
          : 0;
        const thinkingMetaText = turn.thoughtsStepCount
          ? `${turn.thoughtsStepCount} steps · ${thinkingWordCount.toLocaleString()} words`
          : `${thinkingWordCount.toLocaleString()} words`;

        const thoughtsBlock = turn.thoughtsHtml
          ? `<details class="thinking-panel" open>` +
            `<summary class="thinking-summary">` +
            `<span class="thinking-chevron" aria-hidden="true">▸</span>` +
            `<span class="thinking-title">${escapeHtml(turn.thoughtsTitle || 'Gemini Thinking Process')}</span>` +
            `<span class="thinking-meta">${escapeHtml(thinkingMetaText)}</span>` +
            `</summary>` +
            `<div class="thinking-body prose">${turn.thoughtsHtml}</div>` +
            `</details>`
          : '';

        const attachmentsBlock = renderAttachmentsHtml(turn, { forPrint: false });

        const inlineImgCount = (turn.html.match(/<figure class="inline-figure">/g) || []).length;
        const totalTurnImgs = (turn.images ? turn.images.length : 0) + inlineImgCount;

        const cardMetaParts = [];
        if (turn.thoughtsHtml) {
          cardMetaParts.push(turn.thoughtsStepCount ? `${turn.thoughtsStepCount} steps` : 'thinking');
        }
        if (totalTurnImgs > 0) cardMetaParts.push(`${totalTurnImgs} img`);
        if (turn.files && turn.files.length) {
          cardMetaParts.push(`${turn.files.length} file${turn.files.length > 1 ? 's' : ''}`);
        }
        const cardMetaHtml = cardMetaParts.length
          ? `<span class="turn-meta-pill">${escapeHtml(cardMetaParts.join(' · '))}</span>`
          : '';

        return (
          `<details class="turn turn-${turn.role}" id="${turnId}" data-turn-role="${turn.role}" open>` +
          `<summary class="turn-head">` +
          `<span class="turn-chevron" aria-hidden="true">▸</span>` +
          `<span class="role-badge role-${turn.role}">${isUser ? 'User' : 'Gemini'}</span>` +
          `<span class="turn-preview"${previewTipAttr}>${escapeHtml(shortPreview)}</span>` +
          `<span class="turn-head-right">${cardMetaHtml}<span class="turn-index">#${idx + 1}</span></span>` +
          `</summary>` +
          `<div class="turn-content">` +
          (isUser ? attachmentsBlock : thoughtsBlock) +
          (turn.html ? `<div class="prose">${turn.html}</div>` : '') +
          (!isUser ? attachmentsBlock : '') +
          `</div>` +
          `</details>`
        );
      })
      .join('\n');

    return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(session.title)} | Gemini Full Session Archive</title>
<style>
  :root {
    --bg: oklch(0.155 0.012 255);
    --surface: oklch(0.195 0.014 255);
    --surface-2: oklch(0.235 0.016 255);
    --surface-float: oklch(0.25 0.018 255);
    --surface-user: oklch(0.22 0.026 250);
    --surface-thought: oklch(0.18 0.016 285);
    --border: oklch(0.32 0.015 255);
    --border-thought: oklch(0.37 0.042 285);
    --text: oklch(0.91 0.008 255);
    --text-muted: oklch(0.73 0.015 255);
    --accent: oklch(0.74 0.14 240);
    --accent-thought: oklch(0.77 0.12 295);
    --code-bg: oklch(0.13 0.012 255);
    --shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
    --radius: 12px;
    --measure: 65ch;
    --font-sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    --font-mono: ui-monospace, "Cascadia Code", "Fira Code", Consolas, monospace;
  }

  [data-theme="light"] {
    --bg: oklch(0.975 0.004 255);
    --surface: oklch(1 0 0);
    --surface-2: oklch(0.955 0.007 255);
    --surface-float: oklch(0.21 0.016 255);
    --surface-user: oklch(0.955 0.02 245);
    --surface-thought: oklch(0.965 0.014 290);
    --border: oklch(0.84 0.012 255);
    --border-thought: oklch(0.82 0.036 290);
    --text: oklch(0.20 0.015 255);
    --text-muted: oklch(0.44 0.018 255);
    --accent: oklch(0.48 0.17 245);
    --accent-thought: oklch(0.46 0.15 292);
    --code-bg: oklch(0.96 0.006 255);
    --shadow: 0 6px 20px rgba(15, 23, 42, 0.1);
  }

  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: clamp(15px, 0.4vw + 14.5px, 16px);
    line-height: 1.68;
    -webkit-font-smoothing: antialiased;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .topbar {
    position: sticky;
    top: 0;
    z-index: 40;
    background: color-mix(in oklch, var(--surface) 92%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 10px 16px;
  }
  .topbar-inner {
    max-width: 1140px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
    justify-content: space-between;
  }
  .brand-block { min-width: 0; flex: 1 1 220px; }
  .session-title {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .session-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    font-size: 12px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    margin-top: 2px;
  }
  .clean-pill {
    font-size: 11px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid var(--accent);
    color: var(--accent);
  }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
  .search-wrap { position: relative; display: inline-flex; align-items: center; }
  .search-input {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 10px;
    font-size: 13px;
    min-height: 32px;
    width: 185px;
    max-width: 100%;
    outline: none;
    transition: border-color 140ms ease-out;
  }
  .search-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-color: var(--accent); }
  .filter-status {
    font-size: 12px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .tool-btn {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 10px;
    font-size: 12.5px;
    font-weight: 550;
    cursor: pointer;
    min-height: 32px;
    user-select: none;
    transition: background 140ms ease-out, border-color 140ms ease-out, opacity 140ms ease-out;
  }
  .tool-btn:hover:not([aria-disabled="true"]) { border-color: var(--accent); }
  .tool-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .tool-btn[aria-disabled="true"] { opacity: 0.48; cursor: not-allowed; }

  .shell {
    max-width: 1140px;
    margin: 0 auto;
    display: grid;
    grid-template-columns: 232px minmax(0, 1fr);
    gap: 24px;
    padding: 22px 16px 64px;
    align-items: start;
  }
  .shell.toc-hidden { grid-template-columns: minmax(0, 1fr); }
  .shell.toc-hidden .toc { display: none; }

  .toc {
    position: sticky;
    top: 80px;
    max-height: calc(100vh - 100px);
    overflow-y: auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px;
  }
  .toc-heading {
    font-size: 11.5px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
    font-weight: 650;
    margin: 0 0 8px 4px;
  }
  .toc-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 7px;
    text-decoration: none;
    color: var(--text);
    font-size: 12.5px;
    line-height: 1.35;
    transition: background 120ms ease-out;
  }
  .toc-item:hover { background: var(--surface-2); }
  .toc-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .toc-num {
    flex: 0 0 auto;
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    font-weight: 650;
    color: var(--accent);
    background: color-mix(in oklch, var(--accent) 14%, transparent);
    border-radius: 5px;
    padding: 1px 6px;
    margin-top: 1px;
  }
  .toc-label {
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
  }

  .stream { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
  .empty-filter {
    display: none;
    padding: 28px 20px;
    text-align: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text-muted);
  }
  .empty-filter.visible { display: block; }
  .empty-filter p { margin: 0 0 12px; font-size: 14px; }

  .turn {
    scroll-margin-top: 88px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .turn-user {
    background: var(--surface-user);
    border-color: color-mix(in oklch, var(--accent) 32%, var(--border));
    border-left: 3px solid var(--accent);
  }
  .turn.is-filtered-out { display: none; }
  .turn-head {
    list-style: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 18px;
    user-select: none;
    transition: background 140ms ease-out;
  }
  .turn-head::-webkit-details-marker { display: none; }
  .turn-head:hover { background: color-mix(in oklch, var(--text) 4%, transparent); }
  .turn-head:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .turn-chevron {
    flex: 0 0 auto;
    font-size: 12px;
    color: var(--text-muted);
    transition: transform 150ms ease-out;
  }
  .turn[open] > .turn-head .turn-chevron { transform: rotate(90deg); }
  .role-badge {
    flex: 0 0 auto;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.02em;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid transparent;
  }
  .role-user {
    background: color-mix(in oklch, var(--accent) 18%, transparent);
    color: var(--accent);
    border-color: color-mix(in oklch, var(--accent) 40%, transparent);
  }
  .role-model {
    background: color-mix(in oklch, var(--accent-thought) 18%, transparent);
    color: var(--accent-thought);
    border-color: color-mix(in oklch, var(--accent-thought) 40%, transparent);
  }
  .turn-preview {
    min-width: 0;
    flex: 1 1 auto;
    font-size: 13px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .turn[open] > .turn-head .turn-preview { opacity: 0.5; }
  .turn-head-right {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }
  .turn-meta-pill {
    font-size: 11px;
    color: var(--text-muted);
    background: color-mix(in oklch, var(--surface-2) 85%, transparent);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 1px 8px;
    font-variant-numeric: tabular-nums;
  }
  .turn-index { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .turn-content {
    padding: 6px 22px 22px;
    border-top: 1px solid color-mix(in oklch, var(--border) 55%, transparent);
  }
  .turn-content > :first-child { margin-top: 14px; }

  .thinking-panel {
    margin: 0 0 18px;
    max-width: var(--measure);
    background: var(--surface-thought);
    border: 1px solid var(--border-thought);
    border-radius: 10px;
    overflow: hidden;
  }
  .thinking-summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 13px;
    font-size: 13px;
    font-weight: 600;
    color: var(--accent-thought);
    user-select: none;
  }
  .thinking-summary::-webkit-details-marker { display: none; }
  .thinking-summary:focus-visible { outline: 2px solid var(--accent-thought); outline-offset: -2px; }
  .thinking-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .thinking-chevron { flex: 0 0 auto; display: inline-block; transition: transform 150ms ease-out; }
  .thinking-panel[open] .thinking-chevron { transform: rotate(90deg); }
  .thinking-meta {
    flex: 0 0 auto;
    margin-left: auto;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .thinking-body {
    border-top: 1px solid color-mix(in oklch, var(--border-thought) 65%, transparent);
    padding: 12px 15px;
    font-size: 13.5px;
    color: color-mix(in oklch, var(--text) 85%, var(--text-muted));
  }
  .spark-steps-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 7px;
    max-width: none;
  }
  .spark-step {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    background: color-mix(in oklch, var(--surface) 55%, transparent);
    border: 1px solid color-mix(in oklch, var(--border-thought) 45%, transparent);
  }
  .spark-step-tool {
    background: color-mix(in oklch, var(--accent) 8%, var(--surface));
    border-color: color-mix(in oklch, var(--accent) 26%, var(--border));
  }
  .spark-step-dot { flex: 0 0 auto; font-size: 12px; line-height: 1.5; color: var(--accent-thought); }
  .spark-step-tool .spark-step-dot { color: var(--accent); }
  .spark-step-body { min-width: 0; flex: 1 1 auto; }

  .file-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  .file-chip, .canvas-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 11px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    font-size: 12.5px;
  }
  .canvas-chip { margin: 8px 0; }
  .file-chip-badge, .canvas-chip-badge {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    padding: 2px 6px;
    border-radius: 5px;
    background: color-mix(in oklch, var(--accent) 18%, transparent);
    color: var(--accent);
  }
  .file-chip-name, .canvas-chip-title { font-weight: 600; overflow-wrap: anywhere; }

  .media-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 12px;
    margin: 10px 0 14px;
  }
  .media-card, .inline-figure {
    margin: 0;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
  }
  .inline-figure { margin: 16px 0; max-width: 100%; display: block; }
  .media-card img, .inline-figure img {
    display: block;
    width: 100%;
    max-height: 520px;
    object-fit: contain;
    background: rgba(0, 0, 0, 0.2);
    cursor: zoom-in;
  }
  .media-card img:focus-visible, .inline-figure img:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .media-card figcaption, .inline-figure figcaption {
    padding: 6px 10px;
    font-size: 11.5px;
    color: var(--text-muted);
    border-top: 1px solid var(--border);
  }

  /* Low-Density Readable Measure (65ch) */
  .prose > :first-child { margin-top: 0; }
  .prose > :last-child { margin-bottom: 0; }
  .prose p { margin: 0 0 1.05em; max-width: var(--measure); overflow-wrap: break-word; text-wrap: pretty; }
  .prose h1, .prose h2, .prose h3, .prose h4 { margin: 1.35em 0 0.55em; line-height: 1.3; font-weight: 650; max-width: var(--measure); text-wrap: balance; }
  .prose h1 { font-size: 1.35em; }
  .prose h2 { font-size: 1.2em; }
  .prose h3 { font-size: 1.08em; }
  .prose ul, .prose ol { margin: 0 0 1.05em; padding-left: 1.45em; max-width: var(--measure); }
  .prose li { margin: 0.35em 0; }
  .prose blockquote {
    margin: 1.05em 0;
    max-width: var(--measure);
    padding: 10px 16px;
    border-left: 3px solid var(--accent);
    background: var(--surface-2);
    border-radius: 0 8px 8px 0;
  }
  .prose a { color: var(--accent); text-underline-offset: 2px; overflow-wrap: anywhere; }
  .prose code {
    font-family: var(--font-mono);
    font-size: 0.88em;
    background: var(--surface-2);
    padding: 1px 5px;
    border-radius: 5px;
    overflow-wrap: anywhere;
  }
  .prose hr { border: 0; border-top: 1px solid var(--border); margin: 1.3em 0; max-width: var(--measure); }

  .code-card {
    margin: 14px 0;
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    background: var(--code-bg);
  }
  .code-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px;
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
    font-size: 12px;
    color: var(--text-muted);
  }
  .code-lang { font-family: var(--font-mono); text-transform: lowercase; }
  .copy-code-btn {
    background: transparent;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 3px 9px;
    min-height: 26px;
    font-size: 12px;
    cursor: pointer;
    transition: border-color 140ms ease-out;
  }
  .copy-code-btn:hover { border-color: var(--accent); }
  .copy-code-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .code-card pre { margin: 0; padding: 12px 14px; overflow-x: auto; font-size: 13px; line-height: 1.5; }
  .code-card pre code { background: transparent; padding: 0; font-size: inherit; overflow-wrap: normal; }

  .table-wrap { overflow-x: auto; margin: 14px 0; border: 1px solid var(--border); border-radius: 10px; }
  .prose table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  .prose th, .prose td { padding: 8px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  .prose th { background: var(--surface-2); font-weight: 650; }
  .prose tr:last-child td { border-bottom: 0; }

  .math-block { margin: 14px 0; overflow-x: auto; text-align: center; }

  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(0, 0, 0, 0.86);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .lightbox.open { display: flex; }
  .lightbox img { max-width: 94vw; max-height: 88vh; object-fit: contain; border-radius: 8px; box-shadow: var(--shadow); }
  .lightbox-close {
    position: fixed;
    top: 16px;
    right: 20px;
    background: rgba(20, 24, 34, 0.94);
    color: #fff;
    border: 1px solid rgba(255, 255, 255, 0.3);
    border-radius: 8px;
    padding: 8px 14px;
    min-height: 36px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .lightbox-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  /* WCAG 2.2 SC 1.4.13 Custom Tooltip */
  .ui-tooltip {
    position: fixed;
    z-index: 120;
    max-width: 280px;
    padding: 6px 10px;
    border-radius: 8px;
    background: var(--surface-float);
    color: oklch(0.96 0.006 255);
    border: 1px solid oklch(1 0 0 / 0.14);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36);
    font-size: 12px;
    line-height: 1.4;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transform: scale(0.97);
    transition: opacity 130ms ease-out, transform 130ms ease-out, visibility 130ms ease-out;
  }
  .ui-tooltip.open { opacity: 1; visibility: visible; pointer-events: auto; transform: scale(1); }
  .ui-tooltip[data-instant="true"] { transition-duration: 0ms; }
  .ui-tooltip kbd {
    font-family: var(--font-mono);
    font-size: 11px;
    padding: 1px 5px;
    border-radius: 4px;
    background: oklch(1 0 0 / 0.14);
    border: 1px solid oklch(1 0 0 / 0.2);
    color: oklch(0.97 0.005 255);
    flex-shrink: 0;
  }

  @media (pointer: coarse) {
    .tool-btn, .copy-code-btn, .lightbox-close { min-height: 44px; padding: 10px 14px; }
    .search-input { min-height: 44px; }
    .toc-item { min-height: 44px; align-items: center; }
  }
  @media (max-width: 900px) {
    .shell { grid-template-columns: minmax(0, 1fr); padding: 16px 12px 48px; }
    .toc { display: none; position: static; max-height: none; margin-bottom: 12px; }
    .shell.toc-mobile-open .toc { display: block; }
    .turn-content { padding: 6px 14px 16px; }
    .turn-head { padding: 11px 14px; }
    .search-input { width: 150px; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; scroll-behavior: auto !important; }
    .ui-tooltip { transform: none !important; }
  }
  /* Grayscale & Black-Toner Friendly Print Fallback */
  @media print {
    @page { size: A4; margin: 20mm 22mm 22mm; }
    .topbar, .toc, .copy-code-btn, .lightbox, .ui-tooltip, .empty-filter { display: none !important; }
    body { background: #fff !important; color: #111 !important; font-size: 10.5pt; line-height: 1.65; }
    .shell { display: block; padding: 0; max-width: 65ch; margin: 0 auto; }
    .turn {
      break-inside: auto;
      page-break-inside: auto;
      background: #fff !important;
      border: 1px solid #444 !important;
      margin-bottom: 16px;
    }
    .turn-user { border-left: 4px solid #111 !important; }
    .turn-model { border-left: 1px solid #444 !important; }
    .turn-head { break-after: avoid; page-break-after: avoid; background: #f3f4f6 !important; border-bottom: 1px solid #666 !important; }
    .role-badge { background: #fff !important; color: #111 !important; border: 1.5px solid #111 !important; }
    .role-model { border-style: dashed !important; }
    .turn-preview, .turn-chevron { display: none; }
    .thinking-panel { background: #f9fafb !important; border: 1px dashed #666 !important; }
    .thinking-summary { color: #111 !important; }
    .code-card { background: #f9fafb !important; border: 1px solid #666 !important; }
    .code-card pre, .code-card code { white-space: pre-wrap !important; overflow-wrap: anywhere !important; color: #111 !important; }
    figure, tr { break-inside: avoid; page-break-inside: avoid; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand-block">
        <h1 class="session-title" tabindex="0" data-tip="${escapeHtml(session.title)}">${escapeHtml(session.title)}</h1>
        <div class="session-meta">
          <span>Exported ${escapeHtml(exportedReadable)}</span>
          <span>${session.stats.userTurns} User · ${session.stats.modelTurns} Gemini</span>
          <span>${session.stats.thinkingPanels} Thinking</span>
          <span>${session.stats.embeddedImages} Images</span>
          ${session.stats.attachedFiles ? `<span>${session.stats.attachedFiles} Files</span>` : ''}
          ${session.privacyScrubbed ? `<span class="clean-pill">Privacy Scrubbed</span>` : ''}
        </div>
      </div>
      <div class="controls" role="toolbar" aria-label="Archive controls">
        <div class="search-wrap">
          <label for="searchInput" class="sr-only">Filter conversation turns</label>
          <input type="search" id="searchInput" class="search-input" placeholder="Filter turns… (/)" data-tip="Filter turns by keyword" data-kbd="/">
        </div>
        <span class="filter-status" id="filterStatus" role="status" aria-live="polite"></span>
        <button type="button" class="tool-btn" id="toggleCardsBtn" data-tip="Collapse or expand all conversation turns" data-kbd="C">Collapse Cards</button>
        <button type="button" class="tool-btn" id="toggleThoughtsBtn"${hasThoughts ? ' data-tip="Collapse or expand all thinking panels" data-kbd="T"' : ' aria-disabled="true" data-tip="No thinking panels are present in this export"'}>Collapse Thinking</button>
        <button type="button" class="tool-btn" id="toggleTocBtn" aria-expanded="true" data-tip="Show or hide the prompt index">Index</button>
        <button type="button" class="tool-btn" id="themeBtn" data-tip="Switch between dark and light reading themes">Light</button>
        <button type="button" class="tool-btn" id="printBtn" data-tip="Print in black-toner grayscale-safe layout or save as PDF">Print / PDF</button>
      </div>
    </div>
  </header>

  <div class="shell" id="shell">
    <aside class="toc" id="tocPanel" aria-label="Prompt index">
      <div class="toc-heading">Prompts (${promptNum})</div>
      ${tocItems.join('\n') || '<div style="font-size:12px;color:var(--text-muted);padding:4px;">No prompts indexed</div>'}
    </aside>
    <main class="stream" id="stream">
      <div class="empty-filter" id="emptyFilter" role="status" aria-live="polite">
        <p id="emptyFilterMsg">No turns match your filter.</p>
        <button type="button" class="tool-btn" id="clearFilterBtn">Clear filter</button>
      </div>
      ${turnsHtml}
    </main>
  </div>

  <div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="Image preview">
    <button type="button" class="lightbox-close" id="lightboxClose" data-tip="Close preview" data-kbd="Esc">Close</button>
    <img id="lightboxImg" alt="">
  </div>

  <div class="ui-tooltip" id="uiTooltip" role="tooltip" aria-hidden="true"></div>

<script>
(() => {
  const htmlEl = document.documentElement;
  const themeBtn = document.getElementById('themeBtn');
  const toggleCardsBtn = document.getElementById('toggleCardsBtn');
  const toggleThoughtsBtn = document.getElementById('toggleThoughtsBtn');
  const toggleTocBtn = document.getElementById('toggleTocBtn');
  const printBtn = document.getElementById('printBtn');
  const searchInput = document.getElementById('searchInput');
  const filterStatus = document.getElementById('filterStatus');
  const emptyFilter = document.getElementById('emptyFilter');
  const emptyFilterMsg = document.getElementById('emptyFilterMsg');
  const clearFilterBtn = document.getElementById('clearFilterBtn');
  const shell = document.getElementById('shell');
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightboxImg');
  const lightboxClose = document.getElementById('lightboxClose');
  const tooltipEl = document.getElementById('uiTooltip');

  const totalTurns = document.querySelectorAll('details.turn').length;

  let tipTimer = null;
  let tipHideTimer = null;
  let tipActiveTrigger = null;
  let tipLastClosedAt = 0;

  function positionTooltip(trigger) {
    const rect = trigger.getBoundingClientRect();
    const tipRect = tooltipEl.getBoundingClientRect();
    const gap = 8;
    let top = rect.bottom + gap;
    if (top + tipRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - tipRect.height - gap);
    }
    let left = rect.left + (rect.width - tipRect.width) / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
    tooltipEl.style.top = Math.round(top) + 'px';
    tooltipEl.style.left = Math.round(left) + 'px';
  }

  function showTooltip(trigger, immediate) {
    const text = trigger.getAttribute('data-tip');
    if (!text) return;
    clearTimeout(tipTimer);
    clearTimeout(tipHideTimer);

    const kbd = trigger.getAttribute('data-kbd') || '';
    const instant = immediate || (Date.now() - tipLastClosedAt < 320);

    const openNow = () => {
      if (tipActiveTrigger && tipActiveTrigger !== trigger) {
        tipActiveTrigger.removeAttribute('aria-describedby');
      }
      tipActiveTrigger = trigger;
      tooltipEl.textContent = '';
      const span = document.createElement('span');
      span.textContent = text;
      tooltipEl.appendChild(span);
      if (kbd) {
        const kbdEl = document.createElement('kbd');
        kbdEl.textContent = kbd;
        tooltipEl.appendChild(kbdEl);
      }
      tooltipEl.dataset.instant = instant ? 'true' : 'false';
      tooltipEl.setAttribute('aria-hidden', 'false');
      tooltipEl.classList.add('open');
      positionTooltip(trigger);
      trigger.setAttribute('aria-describedby', 'uiTooltip');
    };

    if (instant) openNow();
    else tipTimer = setTimeout(openNow, 260);
  }

  function hideTooltip(immediate) {
    clearTimeout(tipTimer);
    clearTimeout(tipHideTimer);
    const closeNow = () => {
      if (tipActiveTrigger) {
        tipActiveTrigger.removeAttribute('aria-describedby');
        tipActiveTrigger = null;
      }
      tooltipEl.classList.remove('open');
      tooltipEl.setAttribute('aria-hidden', 'true');
      tipLastClosedAt = Date.now();
    };
    if (immediate) closeNow();
    else tipHideTimer = setTimeout(closeNow, 110);
  }

  document.addEventListener('pointerenter', e => {
    const trigger = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (trigger && e.pointerType !== 'touch') showTooltip(trigger, false);
  }, true);
  document.addEventListener('pointerleave', e => {
    const trigger = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (trigger && trigger === tipActiveTrigger) hideTooltip(false);
  }, true);
  tooltipEl.addEventListener('pointerenter', () => clearTimeout(tipHideTimer));
  tooltipEl.addEventListener('pointerleave', () => hideTooltip(false));
  document.addEventListener('focusin', e => {
    const trigger = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (trigger && trigger.matches(':focus-visible')) showTooltip(trigger, true);
  });
  document.addEventListener('focusout', () => hideTooltip(true));

  let savedTheme = null;
  try { savedTheme = localStorage.getItem('gemini_archive_theme'); } catch {}
  if (savedTheme === 'light' || savedTheme === 'dark') htmlEl.setAttribute('data-theme', savedTheme);
  function syncThemeLabel() {
    themeBtn.textContent = htmlEl.getAttribute('data-theme') !== 'light' ? 'Light' : 'Dark';
  }
  syncThemeLabel();
  themeBtn.addEventListener('click', () => {
    const next = htmlEl.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    htmlEl.setAttribute('data-theme', next);
    try { localStorage.setItem('gemini_archive_theme', next); } catch {}
    syncThemeLabel();
  });

  let allCardsExpanded = true;
  function syncCardsButton() {
    const cards = Array.from(document.querySelectorAll('details.turn'));
    allCardsExpanded = cards.some(c => c.open);
    toggleCardsBtn.textContent = allCardsExpanded ? 'Collapse Cards' : 'Expand Cards';
  }
  function toggleAllCards() {
    const cards = document.querySelectorAll('details.turn');
    const nextOpen = !allCardsExpanded;
    cards.forEach(c => { c.open = nextOpen; });
    allCardsExpanded = nextOpen;
    toggleCardsBtn.textContent = allCardsExpanded ? 'Collapse Cards' : 'Expand Cards';
  }
  toggleCardsBtn.addEventListener('click', toggleAllCards);

  let allThoughtsExpanded = true;
  function syncThoughtsButton() {
    const panels = Array.from(document.querySelectorAll('details.thinking-panel'));
    if (!panels.length) return;
    allThoughtsExpanded = panels.some(p => p.open);
    toggleThoughtsBtn.textContent = allThoughtsExpanded ? 'Collapse Thinking' : 'Expand Thinking';
  }
  function toggleAllThoughts() {
    if (toggleThoughtsBtn.getAttribute('aria-disabled') === 'true') return;
    const panels = document.querySelectorAll('details.thinking-panel');
    if (!panels.length) return;
    const nextOpen = !allThoughtsExpanded;
    panels.forEach(p => { p.open = nextOpen; });
    allThoughtsExpanded = nextOpen;
    toggleThoughtsBtn.textContent = allThoughtsExpanded ? 'Collapse Thinking' : 'Expand Thinking';
  }
  toggleThoughtsBtn.addEventListener('click', toggleAllThoughts);

  document.addEventListener('toggle', e => {
    if (e.target.matches('details.turn')) syncCardsButton();
    if (e.target.matches('details.thinking-panel')) syncThoughtsButton();
  }, true);

  document.querySelectorAll('.toc-item').forEach(link => {
    link.addEventListener('click', () => {
      const targetId = (link.getAttribute('href') || '').replace(/^#/, '');
      const card = document.getElementById(targetId);
      if (card && card.tagName === 'DETAILS') card.open = true;
      if (window.matchMedia('(max-width: 900px)').matches) {
        shell.classList.remove('toc-mobile-open');
        toggleTocBtn.setAttribute('aria-expanded', 'false');
      }
    });
  });

  toggleTocBtn.addEventListener('click', () => {
    if (window.matchMedia('(max-width: 900px)').matches) {
      const open = shell.classList.toggle('toc-mobile-open');
      toggleTocBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    } else {
      const hidden = shell.classList.toggle('toc-hidden');
      toggleTocBtn.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    }
  });

  printBtn.addEventListener('click', () => window.print());

  function applyFilter() {
    const q = searchInput.value.trim().toLowerCase();
    let visibleCount = 0;
    document.querySelectorAll('details.turn').forEach(turn => {
      if (!q) {
        turn.classList.remove('is-filtered-out');
        visibleCount++;
      } else {
        const hit = (turn.textContent || '').toLowerCase().includes(q);
        turn.classList.toggle('is-filtered-out', !hit);
        if (hit) {
          turn.open = true;
          visibleCount++;
        }
      }
    });
    if (!q) {
      filterStatus.textContent = '';
      emptyFilter.classList.remove('visible');
    } else {
      filterStatus.textContent = visibleCount + ' of ' + totalTurns + ' turns';
      if (visibleCount === 0) {
        emptyFilterMsg.textContent = 'No turns match "' + searchInput.value.trim() + '".';
        emptyFilter.classList.add('visible');
      } else {
        emptyFilter.classList.remove('visible');
      }
    }
  }
  searchInput.addEventListener('input', applyFilter);
  clearFilterBtn.addEventListener('click', () => {
    searchInput.value = '';
    applyFilter();
    searchInput.focus();
  });

  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-copy-code]');
    if (!btn) return;
    const code = btn.closest('.code-card')?.querySelector('pre code')?.textContent || '';
    const orig = btn.textContent;
    try {
      await navigator.clipboard.writeText(code);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = orig; }, 1600);
    } catch {
      btn.textContent = 'Failed';
      setTimeout(() => { btn.textContent = orig; }, 1600);
    }
  });

  let lastLightboxTrigger = null;
  function openLightbox(img) {
    lastLightboxTrigger = img;
    lightboxImg.src = img.src;
    lightboxImg.alt = img.alt || '';
    lightbox.classList.add('open');
    lightboxClose.focus();
  }
  function closeLightbox() {
    lightbox.classList.remove('open');
    lightboxImg.removeAttribute('src');
    if (lastLightboxTrigger && typeof lastLightboxTrigger.focus === 'function') {
      lastLightboxTrigger.focus();
      lastLightboxTrigger = null;
    }
  }
  document.addEventListener('click', e => {
    const img = e.target.closest('[data-lightbox-img]');
    if (img) openLightbox(img);
  });
  document.addEventListener('keydown', e => {
    const img = e.target && e.target.closest ? e.target.closest('[data-lightbox-img]') : null;
    if (img && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openLightbox(img);
    }
  });
  lightboxClose.addEventListener('click', closeLightbox);
  lightbox.addEventListener('click', e => {
    if (e.target === lightbox) closeLightbox();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (tooltipEl.classList.contains('open')) { hideTooltip(true); return; }
      if (lightbox.classList.contains('open')) { closeLightbox(); return; }
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
    if (e.key === '/') { e.preventDefault(); searchInput.focus(); }
    else if (e.key.toLowerCase() === 't') toggleAllThoughts();
    else if (e.key.toLowerCase() === 'c') toggleAllCards();
  });
})();
<\/script>
</body>
</html>`;
  }

  // =========================================================================
  // 10. Low-Density PDF Document Generator (Dark Default + Grayscale-Safe Light Mode)
  // =========================================================================

  function buildPrintablePdfHtml(session, filenameStem, prefs, { autoPrintOnLoad = false } = {}) {
    const isDark = prefs.pdfTheme !== 'light';
    const exportedReadable = formatExportTimestamp(session.exportedAt, {
      dateOnly: Boolean(session.privacyScrubbed && prefs.scrubTimestamps),
    });

    const turnsHtml = session.turns
      .map((turn, idx) => {
        const isUser = turn.role === 'user';
        const attachmentsBlock = renderAttachmentsHtml(turn, { forPrint: true });

        const thoughtsBlock = turn.thoughtsHtml
          ? `<div class="thinking-box">` +
            `<div class="thinking-heading">Thinking: ${escapeHtml(turn.thoughtsTitle || 'Gemini Thinking Process')}</div>` +
            `<div class="thinking-body">${turn.thoughtsHtml}</div>` +
            `</div>`
          : '';

        const cleanBodyHtml = (turn.html || '')
          .replace(/<button[^>]*data-copy-code[^>]*>.*?<\/button>/gi, '');

        return (
          `<section class="turn-block ${isUser ? 'turn-user' : 'turn-gemini'}">` +
          `<div class="turn-header">` +
          `<span class="role-pill ${isUser ? 'role-user' : 'role-gemini'}">${isUser ? 'User' : 'Gemini'}</span>` +
          `<span class="turn-num">#${idx + 1}</span>` +
          `</div>` +
          (isUser ? attachmentsBlock : thoughtsBlock) +
          (cleanBodyHtml ? `<div class="prose">${cleanBodyHtml}</div>` : '') +
          (!isUser ? attachmentsBlock : '') +
          `</section>`
        );
      })
      .join('\n');

    const autoPrintScript = autoPrintOnLoad
      ? `<script>window.addEventListener('load', () => { setTimeout(() => { window.focus(); window.print(); }, 250); });<\/script>`
      : '';

    const themeVars = isDark
      ? `
    --page-bg: #111827;
    --surface: #1a2234;
    --user-bg: #182338;
    --thought-bg: #181c2e;
    --primary: #f1f5f9;
    --accent: #7dd3fc;
    --accent-border: #38bdf8;
    --thought: #c4b5fd;
    --thought-border: #5b4b8a;
    --border: #2e3a50;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --code-head: #243047;
    --pill-user-bg: #162c46;
    --pill-gemini-bg: #231e3c;`
      : `
    --page-bg: #ffffff;
    --surface: #f8fafc;
    --user-bg: #f3f4f6;
    --thought-bg: #f9fafb;
    --primary: #111827;
    --accent: #111827;
    --accent-border: #111827;
    --thought: #1f2937;
    --thought-border: #6b7280;
    --border: #9ca3af;
    --text: #111827;
    --muted: #4b5563;
    --code-head: #e5e7eb;
    --pill-user-bg: #ffffff;
    --pill-gemini-bg: #ffffff;`;

    return `<!DOCTYPE html>
<html lang="en" data-pdf-theme="${isDark ? 'dark' : 'light'}">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(filenameStem)}</title>
<style>
  :root {${themeVars}
  }

  @page {
    size: A4;
    margin: 22mm 24mm 22mm;
    background: var(--page-bg);
    @bottom-left {
      content: "${escapeHtml(session.title).replace(/"/g, '\\"')}";
      font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 9pt;
      color: var(--muted);
    }
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 9pt;
      white-space: nowrap;
      color: var(--muted);
    }
  }
  @page :first {
    @bottom-left { content: none; }
  }

  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--page-bg);
    color: var(--text);
  }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 11pt;
    line-height: 1.68;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  main.document-flow {
    max-width: 64ch;
    margin: 0 auto;
  }

  @media screen {
    body { padding: 32px 24px 56px; }
  }

  .print-tip-banner {
    max-width: 64ch;
    margin: 0 auto 20px;
    padding: 10px 14px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    font-size: 9.5pt;
    line-height: 1.45;
  }
  @media print {
    .print-tip-banner { display: none !important; }
  }

  .doc-header {
    padding-bottom: 14px;
    margin-bottom: 26px;
    border-bottom: 2px solid var(--border);
  }
  h1 {
    font-size: 20pt;
    font-weight: 700;
    line-height: 1.25;
    margin: 0 0 8px 0;
    color: var(--primary);
    text-wrap: balance;
  }
  .doc-meta {
    font-size: 9.5pt;
    color: var(--muted);
    margin: 0;
    font-variant-numeric: tabular-nums;
  }

  .turn-block {
    margin-bottom: 26px;
    padding-bottom: 20px;
    border-bottom: 1px solid var(--border);
    break-inside: auto;
    page-break-inside: auto;
  }
  .turn-block:last-child { border-bottom: none; margin-bottom: 0; }
  .turn-user {
    background: var(--user-bg);
    border: 1px solid var(--border);
    border-left: 3.5px solid var(--accent-border);
    border-radius: 8px;
    padding: 14px 18px;
  }
  .turn-gemini {
    padding-left: 14px;
    border-left: 1.5px solid var(--border);
  }

  .turn-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
    break-after: avoid;
    page-break-after: avoid;
  }
  .role-pill {
    display: inline-block;
    font-size: 9.5pt;
    font-weight: 700;
    padding: 2px 10px;
    border-radius: 999px;
    letter-spacing: 0.02em;
  }
  .role-user {
    background: var(--pill-user-bg);
    color: var(--accent);
    border: 1.5px solid var(--accent-border);
  }
  .role-gemini {
    background: var(--pill-gemini-bg);
    color: var(--thought);
    border: 1.5px dashed var(--thought-border);
  }
  .turn-num { font-size: 9.5pt; color: var(--muted); font-variant-numeric: tabular-nums; }

  .thinking-box {
    background: var(--thought-bg);
    border: 1px dashed var(--thought-border);
    border-left: 3px solid var(--thought-border);
    border-radius: 6px;
    padding: 9px 13px;
    margin: 0 0 16px 0;
    break-inside: auto;
  }
  .thinking-heading {
    font-size: 9.5pt;
    font-weight: 700;
    color: var(--thought);
    margin: 0 0 5px 0;
    break-after: avoid;
  }
  .thinking-body { font-size: 9.5pt; line-height: 1.48; color: var(--muted); }
  .spark-steps-list { margin: 0; padding-left: 18px; }
  .spark-step { margin-bottom: 3px; }
  .spark-step-dot { display: none; }
  .spark-step-body { display: inline; }

  .file-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
  .file-chip, .canvas-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 9.5pt;
  }
  .file-chip-badge, .canvas-chip-badge {
    font-size: 8.5pt;
    font-weight: 700;
    text-transform: uppercase;
    color: var(--accent);
  }

  .media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; margin: 12px 0 16px; }
  figure { margin: 14px 0; break-inside: avoid; page-break-inside: avoid; }
  figure img { display: block; max-width: 100%; max-height: 420px; object-fit: contain; border-radius: 4px; border: 1px solid var(--border); }
  figcaption { font-size: 9pt; color: var(--muted); margin-top: 5px; }

  .prose p { margin: 0 0 14px 0; overflow-wrap: break-word; }
  .prose p:last-child { margin-bottom: 0; }
  .prose h1, .prose h2, .prose h3, .prose h4 { color: var(--primary); break-after: avoid; page-break-after: avoid; margin: 18px 0 8px; }
  .prose ul, .prose ol { margin: 0 0 14px 0; padding-left: 20px; }
  .prose li { margin-bottom: 5px; }
  .prose blockquote { margin: 14px 0; padding: 9px 14px; border-left: 3px solid var(--accent-border); background: var(--surface); }
  .prose a { color: var(--accent); overflow-wrap: anywhere; }
  .prose code {
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-size: 9.5pt;
    background: var(--surface);
    padding: 1px 5px;
    border-radius: 4px;
    overflow-wrap: anywhere;
  }
  .code-card {
    margin: 14px 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    background: var(--surface);
  }
  .code-card-head {
    padding: 4px 10px;
    background: var(--code-head);
    font-size: 9pt;
    font-family: ui-monospace, Consolas, monospace;
    color: var(--muted);
  }
  .code-card pre {
    margin: 0;
    padding: 10px 12px;
    font-size: 9.5pt;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text);
  }
  .code-card pre code { background: transparent; padding: 0; }
  .table-wrap { margin: 14px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 10pt; }
  th, td { padding: 7px 9px; border: 1px solid var(--border); text-align: left; vertical-align: top; overflow-wrap: break-word; }
  th { background: var(--surface); font-weight: 700; color: var(--primary); }
  tr { break-inside: avoid; page-break-inside: avoid; }
</style>
</head>
<body>
  ${isDark ? `<div class="print-tip-banner">Tip: In Chrome's Save as PDF dialog, keep <strong>More settings &gt; Background graphics</strong> checked so dark-mode pages render cleanly.</div>` : ''}
  <main class="document-flow">
    <header class="doc-header">
      <h1>${escapeHtml(session.title)}</h1>
      <p class="doc-meta">Gemini Full Session Archive &middot; Exported ${escapeHtml(exportedReadable)} &middot; ${session.stats.userTurns} User &middot; ${session.stats.modelTurns} Gemini${session.stats.embeddedImages ? ` &middot; ${session.stats.embeddedImages} Images` : ''}${session.privacyScrubbed ? ' &middot; Privacy Scrubbed' : ''}</p>
    </header>
    ${turnsHtml}
  </main>
  ${autoPrintScript}
</body>
</html>`;
  }

  // =========================================================================
  // 11. Export Orchestrator & File Download / Print-to-PDF
  // =========================================================================

  function buildFilenameStem(title, prefs) {
    const safe = (title || 'gemini-session')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 56) || 'gemini-session';

    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const datePart = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const timePart = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

    if (prefs.privacyScrub) {
      return prefs.scrubTimestamps
        ? `${safe}_Clean_${datePart}`
        : `${safe}_Clean_${datePart}_${timePart}`;
    }
    return `${safe}_FullSession_${datePart}_${timePart}`;
  }

  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function exportAsPdf(session, filenameStem, prefs, setStatus, showFallbackAction) {
    return new Promise(resolve => {
      const printHtml = buildPrintablePdfHtml(session, filenameStem, prefs, { autoPrintOnLoad: false });
      const blob = new Blob([printHtml], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);

      const iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      Object.assign(iframe.style, {
        position: 'fixed',
        width: '0',
        height: '0',
        border: '0',
        opacity: '0',
        pointerEvents: 'none',
        left: '-9999px',
        top: '0',
      });

      let settled = false;
      const cleanupIframe = () => {
        try { iframe.remove(); } catch { /* ignore */ }
      };

      const triggerTabFallback = () => {
        cleanupIframe();
        URL.revokeObjectURL(blobUrl);
        const tabHtml = buildPrintablePdfHtml(session, filenameStem, prefs, { autoPrintOnLoad: true });
        const tabBlob = new Blob([tabHtml], { type: 'text/html;charset=utf-8' });
        const tabUrl = URL.createObjectURL(tabBlob);
        const win = window.open(tabUrl, '_blank');
        if (win) {
          setStatus('Opened PDF print view');
          setTimeout(() => URL.revokeObjectURL(tabUrl), 60000);
          resolve(true);
        } else {
          setStatus('Popup blocked: click Open PDF View');
          if (typeof showFallbackAction === 'function') {
            showFallbackAction('Open PDF View', () => {
              window.open(tabUrl, '_blank');
              setTimeout(() => URL.revokeObjectURL(tabUrl), 60000);
            });
          }
          resolve(false);
        }
      };

      const failTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          triggerTabFallback();
        }
      }, 1800);

      iframe.onload = () => {
        if (settled) return;
        clearTimeout(failTimer);
        settled = true;
        try {
          const cw = iframe.contentWindow;
          if (!cw || !cw.document || !cw.document.body || !cw.document.body.textContent.trim()) {
            triggerTabFallback();
            return;
          }
          const origTitle = document.title;
          document.title = filenameStem;

          let restored = false;
          const restore = () => {
            if (restored) return;
            restored = true;
            document.title = origTitle;
            cleanupIframe();
            URL.revokeObjectURL(blobUrl);
          };

          cw.addEventListener('afterprint', restore, { once: true });
          window.addEventListener('afterprint', restore, { once: true });
          setTimeout(restore, 45000);

          cw.focus();
          cw.print();
          resolve(true);
        } catch {
          triggerTabFallback();
        }
      };

      iframe.onerror = () => {
        if (!settled) {
          clearTimeout(failTimer);
          settled = true;
          triggerTabFallback();
        }
      };

      iframe.src = blobUrl;
      document.body.appendChild(iframe);
    });
  }

  async function runExport(format) {
    if (isExporting) return;
    isExporting = true;
    const prefs = loadPrefs();
    uiApi?.setBusy(true, format);
    uiApi?.clearFallbackAction();

    const setStatus = (msg, isError = false) => {
      uiApi?.setStatus(msg, isError);
    };

    let clickedThoughtToggles = [];
    try {
      await loadFullHistory(setStatus);
      if (!(prefs.privacyScrub && prefs.scrubThinking)) {
        clickedThoughtToggles = await expandAllThoughts(setStatus);
      }
      let session = await extractSessionData(setStatus);

      if (!session.turns.length) {
        setStatus('No conversation turns found on this page', true);
        return;
      }

      let redactionCount = 0;
      if (prefs.privacyScrub) {
        setStatus('Scrubbing private data…');
        const res = applyPrivacyScrub(session, prefs);
        session = res.session;
        redactionCount = res.redactionCount;
      }

      const stem = buildFilenameStem(session.title, prefs);
      const s = session.stats;
      const scrubSuffix = prefs.privacyScrub
        ? ` · ${redactionCount} redacted${s.embeddedImages ? ' (check imgs)' : ''}`
        : '';

      if (format === 'json') {
        setStatus('Building JSON…');
        const json = JSON.stringify(session, null, 2);
        downloadBlob(json, `${stem}.json`, 'application/json');
        setStatus(`Saved ${prefs.privacyScrub ? 'Clean ' : ''}JSON (${s.userTurns}U · ${s.modelTurns}G${scrubSuffix})`);
      } else if (format === 'pdf') {
        setStatus(`Preparing ${prefs.pdfTheme === 'light' ? 'Light' : 'Dark'} PDF…`);
        const ok = await exportAsPdf(session, stem, prefs, setStatus, (label, onClick) => {
          uiApi?.showFallbackAction(label, onClick);
        });
        if (ok) {
          setStatus(`${prefs.privacyScrub ? 'Clean ' : ''}PDF ready (${s.userTurns}U · ${s.modelTurns}G${scrubSuffix})`);
        }
      } else {
        setStatus('Building HTML archive…');
        const html = buildStandaloneHtml(session, prefs);
        downloadBlob(html, `${stem}.html`, 'text/html');
        setStatus(`Saved ${prefs.privacyScrub ? 'Clean ' : ''}HTML (${s.userTurns}U · ${s.modelTurns}G${scrubSuffix})`);
      }

      setTimeout(() => {
        if (!isExporting) setStatus('');
      }, 6000);
    } catch (err) {
      console.error('[Gemini Full Session Exporter]', err);
      setStatus('Export failed (check browser console)', true);
      setTimeout(() => {
        if (!isExporting) setStatus('');
      }, 5500);
    } finally {
      if (clickedThoughtToggles.length) {
        await restoreCollapsedThoughts(clickedThoughtToggles);
      }
      isExporting = false;
      uiApi?.setBusy(false, null);
    }
  }

  // =========================================================================
  // 12. Floating Control Bar UI (Shadow DOM, Draggable, Privacy Toggle + Settings)
  // =========================================================================

  function loadSavedPosition() {
    try {
      const raw = safeStorageGet(STORAGE_POS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.left === 'number' && typeof parsed?.top === 'number' &&
          Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
        return { left: parsed.left, top: parsed.top };
      }
    } catch { /* ignore */ }
    return null;
  }

  function savePosition(left, top) {
    safeStorageSet(STORAGE_POS_KEY, JSON.stringify({ left: Math.round(left), top: Math.round(top) }));
  }

  function clearSavedPosition() {
    safeStorageRemove(STORAGE_POS_KEY);
  }

  function mountUI() {
    if (document.getElementById(UI_ID) || !document.body) return;

    currentPrefs = loadPrefs();
    const prefs = currentPrefs;

    const host = document.createElement('div');
    host.id = UI_ID;
    Object.assign(host.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: '2147483647',
      touchAction: 'manipulation',
      maxWidth: 'calc(100vw - 16px)',
    });

    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = `
      :host {
        --bg: oklch(0.18 0.016 255 / 0.95);
        --surface: oklch(0.24 0.018 255);
        --surface-hover: oklch(0.29 0.02 255);
        --primary: oklch(0.57 0.19 258);
        --primary-hover: oklch(0.51 0.20 258);
        --safe-bg: oklch(0.38 0.12 158);
        --safe-border: oklch(0.66 0.15 158);
        --border: oklch(0.38 0.02 255 / 0.85);
        --border-strong: oklch(0.68 0.14 252);
        --text: oklch(0.96 0.006 255);
        --text-muted: oklch(0.77 0.015 255);
        --danger: oklch(0.72 0.18 25);
        --tip-bg: oklch(0.14 0.015 255);
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color: var(--text);
        user-select: none;
        -webkit-user-select: none;
      }
      * { box-sizing: border-box; }

      .bar {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        padding: 6px;
        max-width: calc(100vw - 16px);
        background: var(--bg);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid var(--border);
        border-radius: 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38), 0 1px 2px rgba(0, 0, 0, 0.25);
        transition: box-shadow 150ms ease-out, border-color 150ms ease-out, transform 150ms ease-out;
      }
      .bar.is-dragging {
        border-color: var(--border-strong);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.52), 0 0 0 2px oklch(0.65 0.16 252 / 0.35);
        transform: scale(1.02);
        cursor: grabbing;
      }

      .drag-handle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 30px;
        padding: 0;
        border: 1px solid transparent;
        border-radius: 7px;
        background: transparent;
        color: var(--text-muted);
        cursor: grab;
        flex-shrink: 0;
        transition: color 120ms ease-out, background 120ms ease-out;
      }
      .drag-handle:hover { color: var(--text); background: oklch(1 0 0 / 0.08); }
      .drag-handle:active, .bar.is-dragging .drag-handle { cursor: grabbing; }
      .drag-handle:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 2px; color: var(--text); }
      .grip-dots { display: grid; grid-template-columns: repeat(2, 3px); gap: 3px; }
      .grip-dots span { width: 3px; height: 3px; border-radius: 50%; background: currentColor; }

      .status {
        color: var(--text-muted);
        font-size: 12px;
        padding: 0 4px;
        font-variant-numeric: tabular-nums;
        max-width: 260px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .status:empty { display: none; }
      .status.is-error { color: var(--danger); font-weight: 550; }

      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        background: var(--surface);
        color: var(--text);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 6px 10px;
        min-height: 30px;
        min-width: 30px;
        font-size: 12px;
        font-weight: 600;
        font-family: inherit;
        line-height: 1.2;
        white-space: nowrap;
        cursor: pointer;
        transition: background 130ms ease-out, border-color 130ms ease-out, opacity 130ms ease-out;
      }
      .btn:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--border-strong); }
      .btn:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 2px; }
      .btn:disabled { opacity: 0.52; cursor: wait; }
      .btn-primary { background: var(--primary); border-color: oklch(0.66 0.17 258); }
      .btn-primary:hover:not(:disabled) { background: var(--primary-hover); border-color: oklch(0.72 0.17 258); }
      .btn-safe[aria-pressed="true"] {
        background: var(--safe-bg);
        border-color: var(--safe-border);
        color: oklch(0.97 0.01 158);
      }
      .btn-icon { padding: 6px 8px; font-size: 13.5px; }
      .btn-fallback { background: oklch(0.48 0.15 150); border-color: oklch(0.62 0.15 150); }

      /* Settings Popover */
      .popover {
        position: fixed;
        z-index: 2147483647;
        width: 296px;
        max-width: calc(100vw - 16px);
        padding: 14px;
        border-radius: 12px;
        background: var(--bg);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        border: 1px solid var(--border);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.52);
        color: var(--text);
        font-size: 12.5px;
        line-height: 1.45;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: scale(0.97);
        transition: opacity 140ms ease-out, transform 140ms ease-out, visibility 140ms ease-out;
      }
      .popover.open {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: scale(1);
      }
      .pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 10px;
        padding-bottom: 8px;
        border-bottom: 1px solid var(--border);
      }
      .pop-title { font-size: 13px; font-weight: 700; margin: 0; }
      .pop-section { margin-bottom: 12px; }
      .pop-section:last-child { margin-bottom: 0; }
      .pop-label {
        display: block;
        font-size: 11.5px;
        font-weight: 650;
        color: var(--text-muted);
        margin-bottom: 6px;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .check-row {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 7px;
        cursor: pointer;
        font-size: 12.5px;
      }
      .check-row input { width: 15px; height: 15px; accent-color: var(--primary); cursor: pointer; }
      .text-input {
        width: 100%;
        padding: 7px 9px;
        border-radius: 8px;
        border: 1px solid var(--border);
        background: oklch(0.14 0.014 255);
        color: var(--text);
        font-family: inherit;
        font-size: 12.5px;
        user-select: text;
        -webkit-user-select: text;
      }
      .text-input:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 1px; }
      .helper { font-size: 11.5px; color: var(--text-muted); margin-top: 4px; }
      .seg-row { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
      .seg-btn {
        padding: 6px 8px;
        border-radius: 8px;
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--text);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .seg-btn[aria-pressed="true"] {
        background: var(--primary);
        border-color: oklch(0.70 0.16 258);
      }
      .seg-btn:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 2px; }

      /* WCAG 2.2 SC 1.4.13 Custom Tooltip */
      .tip {
        position: fixed;
        z-index: 2147483647;
        max-width: 260px;
        padding: 6px 10px;
        border-radius: 8px;
        background: var(--tip-bg);
        color: var(--text);
        border: 1px solid var(--border);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
        font-size: 12px;
        line-height: 1.35;
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transform: scale(0.97);
        transition: opacity 125ms ease-out, transform 125ms ease-out, visibility 125ms ease-out;
      }
      .tip.open { opacity: 1; visibility: visible; pointer-events: auto; transform: scale(1); }
      .tip[data-instant="true"] { transition-duration: 0ms; }

      @media (pointer: coarse) {
        .btn, .seg-btn { min-height: 44px; min-width: 44px; padding: 10px 12px; font-size: 13px; }
        .drag-handle { width: 34px; height: 44px; }
        .check-row { min-height: 36px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .bar, .btn, .drag-handle, .tip, .popover { transition: none !important; transform: none !important; }
      }
    `;

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Gemini Full Session Exporter');

    const dragHandle = document.createElement('button');
    dragHandle.type = 'button';
    dragHandle.className = 'drag-handle';
    dragHandle.setAttribute('aria-label', 'Move export toolbar. Drag or use arrow keys. Double-click or press Home to reset.');
    dragHandle.setAttribute('data-tip', 'Drag to move (tap and hold on touch). Double-click to reset.');
    const gripDots = document.createElement('span');
    gripDots.className = 'grip-dots';
    gripDots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 6; i++) gripDots.appendChild(document.createElement('span'));
    dragHandle.appendChild(gripDots);

    const statusSpan = document.createElement('span');
    statusSpan.className = 'status';
    statusSpan.setAttribute('role', 'status');
    statusSpan.setAttribute('aria-live', 'polite');

    const fallbackSlot = document.createElement('span');
    fallbackSlot.style.display = 'none';

    const makeBarBtn = (label, { cls = 'btn', tip = '', ariaLabel = '' } = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = cls;
      btn.textContent = label;
      if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
      if (tip) btn.setAttribute('data-tip', tip);
      return btn;
    };

    const cleanBtn = makeBarBtn('Clean', {
      cls: 'btn btn-safe',
      tip: 'Toggle Privacy Scrub: redacts emails, phones, user paths, API tokens, custom terms, and optional thinking/timestamps',
      ariaLabel: 'Toggle Privacy Scrub for safe sharing',
    });
    const htmlBtn = makeBarBtn('HTML', {
      cls: 'btn btn-primary',
      tip: 'Export full session as dark-first offline HTML archive',
      ariaLabel: 'Export full session as offline HTML',
    });
    const pdfBtn = makeBarBtn('PDF', {
      cls: 'btn',
      tip: 'Export full session as low-density PDF (Dark by default; switchable to Light Grayscale in Settings)',
      ariaLabel: 'Export full session as PDF',
    });
    const jsonBtn = makeBarBtn('JSON', {
      cls: 'btn',
      tip: 'Export structured session data as JSON',
      ariaLabel: 'Export full session as JSON',
    });
    const settingsBtn = makeBarBtn('⚙', {
      cls: 'btn btn-icon',
      tip: 'Export settings: PDF theme and privacy scrub options',
      ariaLabel: 'Open export settings',
    });
    settingsBtn.setAttribute('aria-expanded', 'false');

    const collapseBtn = makeBarBtn('×', {
      cls: 'btn btn-icon',
      tip: 'Minimize export toolbar',
      ariaLabel: 'Minimize export toolbar',
    });

    // --- Settings Popover DOM (Zero innerHTML) ---
    const popover = document.createElement('div');
    popover.className = 'popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Export settings');
    popover.setAttribute('aria-hidden', 'true');

    const popHead = document.createElement('div');
    popHead.className = 'pop-head';
    const popTitle = document.createElement('h2');
    popTitle.className = 'pop-title';
    popTitle.textContent = 'Export Settings';
    const popClose = makeBarBtn('×', { cls: 'btn btn-icon', ariaLabel: 'Close settings', tip: 'Close settings' });
    popHead.appendChild(popTitle);
    popHead.appendChild(popClose);

    // Section 1: PDF Theme
    const secTheme = document.createElement('div');
    secTheme.className = 'pop-section';
    const lblTheme = document.createElement('span');
    lblTheme.className = 'pop-label';
    lblTheme.textContent = 'PDF Theme';
    const segRow = document.createElement('div');
    segRow.className = 'seg-row';
    const darkPdfBtn = document.createElement('button');
    darkPdfBtn.type = 'button';
    darkPdfBtn.className = 'seg-btn';
    darkPdfBtn.textContent = 'Dark (Screen)';
    const lightPdfBtn = document.createElement('button');
    lightPdfBtn.type = 'button';
    lightPdfBtn.className = 'seg-btn';
    lightPdfBtn.textContent = 'Light (Print)';
    segRow.appendChild(darkPdfBtn);
    segRow.appendChild(lightPdfBtn);
    const themeHelper = document.createElement('div');
    themeHelper.className = 'helper';
    themeHelper.textContent = 'Dark is optimized for Discord/screens. Light is tuned for black-toner grayscale printing.';
    secTheme.appendChild(lblTheme);
    secTheme.appendChild(segRow);
    secTheme.appendChild(themeHelper);

    // Section 2: Privacy Scrub Options
    const secScrub = document.createElement('div');
    secScrub.className = 'pop-section';
    const lblScrub = document.createElement('span');
    lblScrub.className = 'pop-label';
    lblScrub.textContent = 'Privacy Scrub Rules';

    const makeCheckbox = (id, labelText) => {
      const row = document.createElement('label');
      row.className = 'check-row';
      row.setAttribute('for', id);
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.id = id;
      const span = document.createElement('span');
      span.textContent = labelText;
      row.appendChild(cb);
      row.appendChild(span);
      return { row, cb };
    };

    const chkThink = makeCheckbox('vm-scrub-thinking', 'Strip Thinking panels when Clean is on');
    const chkTime = makeCheckbox('vm-scrub-time', 'Strip clock time & URLs when Clean is on');

    const customLbl = document.createElement('label');
    customLbl.className = 'pop-label';
    customLbl.setAttribute('for', 'vm-custom-redact');
    customLbl.style.marginTop = '8px';
    customLbl.textContent = 'Custom Redaction Terms';
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.id = 'vm-custom-redact';
    customInput.className = 'text-input';
    customInput.placeholder = 'e.g. Alex, Springfield, secret-project';
    const customHelper = document.createElement('div');
    customHelper.className = 'helper';
    customHelper.textContent = 'Comma-separated words redacted when Clean is enabled. Saved locally in your browser.';

    secScrub.appendChild(lblScrub);
    secScrub.appendChild(chkThink.row);
    secScrub.appendChild(chkTime.row);
    secScrub.appendChild(customLbl);
    secScrub.appendChild(customInput);
    secScrub.appendChild(customHelper);

    popover.appendChild(popHead);
    popover.appendChild(secTheme);
    popover.appendChild(secScrub);

    const tipEl = document.createElement('div');
    tipEl.className = 'tip';
    tipEl.id = 'vm-bar-tooltip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.setAttribute('aria-hidden', 'true');

    bar.appendChild(dragHandle);
    bar.appendChild(statusSpan);
    bar.appendChild(fallbackSlot);
    bar.appendChild(cleanBtn);
    bar.appendChild(htmlBtn);
    bar.appendChild(pdfBtn);
    bar.appendChild(jsonBtn);
    bar.appendChild(settingsBtn);
    bar.appendChild(collapseBtn);
    shadow.appendChild(styleEl);
    shadow.appendChild(bar);
    shadow.appendChild(popover);
    shadow.appendChild(tipEl);
    document.body.appendChild(host);

    // --- Sync Prefs UI ---
    function syncPrefsUI() {
      cleanBtn.setAttribute('aria-pressed', prefs.privacyScrub ? 'true' : 'false');
      cleanBtn.textContent = prefs.privacyScrub ? 'Clean: On' : 'Clean';
      darkPdfBtn.setAttribute('aria-pressed', prefs.pdfTheme !== 'light' ? 'true' : 'false');
      lightPdfBtn.setAttribute('aria-pressed', prefs.pdfTheme === 'light' ? 'true' : 'false');
      chkThink.cb.checked = prefs.scrubThinking;
      chkTime.cb.checked = prefs.scrubTimestamps;
      if (customInput.value !== prefs.customRedactions) customInput.value = prefs.customRedactions;
    }
    syncPrefsUI();

    cleanBtn.addEventListener('click', () => {
      prefs.privacyScrub = !prefs.privacyScrub;
      savePrefs(prefs);
      syncPrefsUI();
      uiApi?.setStatus(prefs.privacyScrub ? 'Privacy Scrub ON' : 'Privacy Scrub OFF');
      setTimeout(() => { if (!isExporting) uiApi?.setStatus(''); }, 2200);
    });
    darkPdfBtn.addEventListener('click', () => {
      prefs.pdfTheme = 'dark';
      savePrefs(prefs);
      syncPrefsUI();
    });
    lightPdfBtn.addEventListener('click', () => {
      prefs.pdfTheme = 'light';
      savePrefs(prefs);
      syncPrefsUI();
    });
    chkThink.cb.addEventListener('change', () => {
      prefs.scrubThinking = chkThink.cb.checked;
      savePrefs(prefs);
    });
    chkTime.cb.addEventListener('change', () => {
      prefs.scrubTimestamps = chkTime.cb.checked;
      savePrefs(prefs);
    });
    customInput.addEventListener('input', () => {
      prefs.customRedactions = customInput.value;
      savePrefs(prefs);
    });

    // --- Settings Popover Positioning & Toggle ---
    function positionPopover() {
      const bRect = bar.getBoundingClientRect();
      const pRect = popover.getBoundingClientRect();
      const gap = 8;
      let top = bRect.top - pRect.height - gap;
      if (top < VIEWPORT_MARGIN) top = Math.min(bRect.bottom + gap, window.innerHeight - pRect.height - VIEWPORT_MARGIN);
      let left = bRect.right - pRect.width;
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - pRect.width - VIEWPORT_MARGIN));
      popover.style.top = `${Math.round(Math.max(VIEWPORT_MARGIN, top))}px`;
      popover.style.left = `${Math.round(left)}px`;
    }

    function openPopover() {
      hideBarTooltip(true);
      popover.classList.add('open');
      popover.setAttribute('aria-hidden', 'false');
      settingsBtn.setAttribute('aria-expanded', 'true');
      positionPopover();
      darkPdfBtn.focus();
    }

    function closePopover(restoreFocus = false) {
      if (!popover.classList.contains('open')) return;
      popover.classList.remove('open');
      popover.setAttribute('aria-hidden', 'true');
      settingsBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) settingsBtn.focus();
    }

    settingsBtn.addEventListener('click', () => {
      if (popover.classList.contains('open')) closePopover(true);
      else openPopover();
    });
    popClose.addEventListener('click', () => closePopover(true));
    document.addEventListener('pointerdown', e => {
      if (!popover.classList.contains('open')) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.includes(popover) && !path.includes(settingsBtn)) closePopover(false);
    });

    // --- Custom WCAG 1.4.13 Tooltip Controller ---
    let tipTimer = null;
    let tipHideTimer = null;
    let activeTipTrigger = null;
    let tipLastClosed = 0;

    function positionBarTooltip(trigger) {
      const rect = trigger.getBoundingClientRect();
      const tRect = tipEl.getBoundingClientRect();
      const gap = 8;
      let top = rect.top - tRect.height - gap;
      if (top < VIEWPORT_MARGIN) top = rect.bottom + gap;
      let left = rect.left + (rect.width - tRect.width) / 2;
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - tRect.width - VIEWPORT_MARGIN));
      tipEl.style.top = `${Math.round(top)}px`;
      tipEl.style.left = `${Math.round(left)}px`;
    }

    function showBarTooltip(trigger, immediate) {
      if (dragState.dragging) return;
      const text = trigger.getAttribute('data-tip');
      if (!text) return;
      clearTimeout(tipTimer);
      clearTimeout(tipHideTimer);
      const instant = immediate || (Date.now() - tipLastClosed < 320);

      const openNow = () => {
        if (dragState.dragging) return;
        if (activeTipTrigger && activeTipTrigger !== trigger) {
          activeTipTrigger.removeAttribute('aria-describedby');
        }
        activeTipTrigger = trigger;
        tipEl.textContent = text;
        tipEl.dataset.instant = instant ? 'true' : 'false';
        tipEl.setAttribute('aria-hidden', 'false');
        tipEl.classList.add('open');
        positionBarTooltip(trigger);
        trigger.setAttribute('aria-describedby', tipEl.id);
      };

      if (instant) openNow();
      else tipTimer = setTimeout(openNow, 260);
    }

    function hideBarTooltip(immediate) {
      clearTimeout(tipTimer);
      clearTimeout(tipHideTimer);
      const closeNow = () => {
        if (activeTipTrigger) {
          activeTipTrigger.removeAttribute('aria-describedby');
          activeTipTrigger = null;
        }
        tipEl.classList.remove('open');
        tipEl.setAttribute('aria-hidden', 'true');
        tipLastClosed = Date.now();
      };
      if (immediate) closeNow();
      else tipHideTimer = setTimeout(closeNow, 100);
    }

    shadow.addEventListener('pointerenter', e => {
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t && e.pointerType !== 'touch') showBarTooltip(t, false);
    }, true);
    shadow.addEventListener('pointerleave', e => {
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t && t === activeTipTrigger) hideBarTooltip(false);
    }, true);
    tipEl.addEventListener('pointerenter', () => clearTimeout(tipHideTimer));
    tipEl.addEventListener('pointerleave', () => hideBarTooltip(false));
    shadow.addEventListener('focusin', e => {
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t && t.matches(':focus-visible')) showBarTooltip(t, true);
    });
    shadow.addEventListener('focusout', () => hideBarTooltip(true));
    shadow.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (tipEl.classList.contains('open')) {
          e.stopPropagation();
          hideBarTooltip(true);
        } else if (popover.classList.contains('open')) {
          e.stopPropagation();
          closePopover(true);
        }
      }
    });

    // --- Position Persistence & Clamping ---
    function clampToViewport(left, top) {
      const rect = host.getBoundingClientRect();
      const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
      const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
      return {
        left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
        top: Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop),
      };
    }

    function applySavedPosition(pos) {
      if (!pos) return;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      const clamped = clampToViewport(pos.left, pos.top);
      host.style.left = `${Math.round(clamped.left)}px`;
      host.style.top = `${Math.round(clamped.top)}px`;
    }

    function resetPosition() {
      clearSavedPosition();
      closePopover(false);
      host.style.left = '';
      host.style.top = '';
      host.style.right = '16px';
      host.style.bottom = '16px';
      host.style.transform = '';
      host.style.willChange = '';
      uiApi?.setStatus('Position reset');
      setTimeout(() => { if (!isExporting) uiApi?.setStatus(''); }, 2000);
    }

    function reclampIfPositioned() {
      if (host.style.left && host.style.top) {
        const curLeft = parseFloat(host.style.left);
        const curTop = parseFloat(host.style.top);
        if (Number.isFinite(curLeft) && Number.isFinite(curTop)) {
          const clamped = clampToViewport(curLeft, curTop);
          host.style.left = `${Math.round(clamped.left)}px`;
          host.style.top = `${Math.round(clamped.top)}px`;
        }
      }
      if (popover.classList.contains('open')) positionPopover();
    }

    // --- Collapse / Expand State ---
    let collapsed = safeStorageGet(STORAGE_COLLAPSED_KEY) === '1';

    function applyCollapsedState() {
      if (collapsed) closePopover(false);
      cleanBtn.style.display = collapsed ? 'none' : '';
      htmlBtn.style.display = collapsed ? 'none' : '';
      pdfBtn.style.display = collapsed ? 'none' : '';
      jsonBtn.style.display = collapsed ? 'none' : '';
      settingsBtn.style.display = collapsed ? 'none' : '';
      statusSpan.style.display = collapsed ? 'none' : '';
      fallbackSlot.style.display = (!collapsed && fallbackSlot.childNodes.length) ? '' : 'none';
      collapseBtn.textContent = collapsed ? 'Export' : '×';
      collapseBtn.className = collapsed ? 'btn btn-primary' : 'btn btn-icon';
      collapseBtn.setAttribute('aria-label', collapsed ? 'Expand Gemini export toolbar' : 'Minimize export toolbar');
      collapseBtn.setAttribute('data-tip', collapsed ? 'Expand Gemini export toolbar (drag or tap-hold to move)' : 'Minimize export toolbar');
      requestAnimationFrame(reclampIfPositioned);
    }

    // --- Click-and-Drag (Mouse/Pen) + Tap-and-Hold (Touchscreen) ---
    const dragState = {
      active: false,
      dragging: false,
      pointerId: null,
      pointerType: 'mouse',
      startX: 0,
      startY: 0,
      origLeft: 0,
      origTop: 0,
      dx: 0,
      dy: 0,
      holdTimer: null,
      suppressClickUntil: 0,
    };

    function beginDragVisual() {
      if (dragState.dragging) return;
      dragState.dragging = true;
      hideBarTooltip(true);
      closePopover(false);
      const rect = host.getBoundingClientRect();
      dragState.origLeft = rect.left;
      dragState.origTop = rect.top;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      host.style.left = `${Math.round(rect.left)}px`;
      host.style.top = `${Math.round(rect.top)}px`;
      host.style.touchAction = 'none';
      host.style.willChange = 'transform';
      bar.classList.add('is-dragging');
      if (dragState.pointerType === 'touch' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(18); } catch { /* ignore */ }
      }
      try { bar.setPointerCapture(dragState.pointerId); } catch { /* ignore */ }
    }

    function finishDrag(commit) {
      clearTimeout(dragState.holdTimer);
      dragState.holdTimer = null;
      if (dragState.dragging) {
        bar.classList.remove('is-dragging');
        host.style.touchAction = 'manipulation';
        host.style.transform = '';
        host.style.willChange = '';
        if (commit) {
          const clamped = clampToViewport(dragState.origLeft + dragState.dx, dragState.origTop + dragState.dy);
          host.style.left = `${Math.round(clamped.left)}px`;
          host.style.top = `${Math.round(clamped.top)}px`;
          savePosition(clamped.left, clamped.top);
        }
        dragState.suppressClickUntil = Date.now() + 350;
        try { bar.releasePointerCapture(dragState.pointerId); } catch { /* ignore */ }
      }
      dragState.active = false;
      dragState.dragging = false;
      dragState.pointerId = null;
      dragState.dx = 0;
      dragState.dy = 0;
    }

    bar.addEventListener('pointerdown', e => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragState.active = true;
      dragState.dragging = false;
      dragState.pointerId = e.pointerId;
      dragState.pointerType = e.pointerType || 'mouse';
      dragState.startX = e.clientX;
      dragState.startY = e.clientY;
      dragState.dx = 0;
      dragState.dy = 0;

      if (dragState.pointerType === 'touch') {
        clearTimeout(dragState.holdTimer);
        dragState.holdTimer = setTimeout(() => {
          if (dragState.active && !dragState.dragging) beginDragVisual();
        }, TOUCH_HOLD_MS);
      }
    });

    bar.addEventListener('pointermove', e => {
      if (!dragState.active || e.pointerId !== dragState.pointerId) return;
      const moveX = e.clientX - dragState.startX;
      const moveY = e.clientY - dragState.startY;
      const dist = Math.hypot(moveX, moveY);

      if (dragState.pointerType === 'touch') {
        if (!dragState.dragging) {
          if (dist > TOUCH_CANCEL_MOVE_PX) {
            clearTimeout(dragState.holdTimer);
            dragState.active = false;
          }
          return;
        }
      } else if (!dragState.dragging) {
        if (dist < MOUSE_DRAG_THRESHOLD_PX) return;
        beginDragVisual();
      }

      e.preventDefault();
      const clamped = clampToViewport(dragState.origLeft + moveX, dragState.origTop + moveY);
      dragState.dx = clamped.left - dragState.origLeft;
      dragState.dy = clamped.top - dragState.origTop;
      host.style.transform = `translate3d(${Math.round(dragState.dx)}px, ${Math.round(dragState.dy)}px, 0)`;
    });

    bar.addEventListener('pointerup', e => {
      if (e.pointerId === dragState.pointerId) finishDrag(true);
    });
    bar.addEventListener('pointercancel', e => {
      if (e.pointerId === dragState.pointerId) finishDrag(false);
    });
    bar.addEventListener('contextmenu', e => {
      if (dragState.dragging || Date.now() < dragState.suppressClickUntil) e.preventDefault();
    });
    bar.addEventListener('click', e => {
      if (Date.now() < dragState.suppressClickUntil) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    dragHandle.addEventListener('dblclick', e => {
      e.preventDefault();
      resetPosition();
    });
    dragHandle.addEventListener('keydown', e => {
      if (e.key === 'Home') { e.preventDefault(); resetPosition(); return; }
      const step = e.shiftKey ? 48 : 16;
      const deltas = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      }[e.key];
      if (!deltas) return;
      e.preventDefault();
      const rect = host.getBoundingClientRect();
      const clamped = clampToViewport(rect.left + deltas[0], rect.top + deltas[1]);
      applySavedPosition(clamped);
      savePosition(clamped.left, clamped.top);
    });

    // --- Button Actions ---
    htmlBtn.addEventListener('click', () => runExport('html'));
    pdfBtn.addEventListener('click', () => runExport('pdf'));
    jsonBtn.addEventListener('click', () => runExport('json'));
    collapseBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      safeStorageSet(STORAGE_COLLAPSED_KEY, collapsed ? '1' : '0');
      applyCollapsedState();
    });

    applyCollapsedState();
    const savedPos = loadSavedPosition();
    if (savedPos) requestAnimationFrame(() => applySavedPosition(savedPos));

    window.addEventListener('resize', reclampIfPositioned);

    uiApi = {
      setStatus(msg, isError = false) {
        statusSpan.textContent = msg || '';
        statusSpan.classList.toggle('is-error', Boolean(isError));
        requestAnimationFrame(reclampIfPositioned);
      },
      setBusy(busy, activeFormat) {
        cleanBtn.disabled = busy;
        htmlBtn.disabled = busy;
        pdfBtn.disabled = busy;
        jsonBtn.disabled = busy;
        settingsBtn.disabled = busy;
        bar.setAttribute('aria-busy', busy ? 'true' : 'false');
        htmlBtn.textContent = busy && activeFormat === 'html' ? 'HTML…' : 'HTML';
        pdfBtn.textContent = busy && activeFormat === 'pdf' ? 'PDF…' : 'PDF';
        jsonBtn.textContent = busy && activeFormat === 'json' ? 'JSON…' : 'JSON';
      },
      showFallbackAction(label, onClick) {
        fallbackSlot.textContent = '';
        const btn = makeBarBtn(label, {
          cls: 'btn btn-fallback',
          tip: 'Open print-ready PDF view in a new tab',
        });
        btn.addEventListener('click', () => {
          onClick();
          uiApi.clearFallbackAction();
        });
        fallbackSlot.appendChild(btn);
        if (!collapsed) fallbackSlot.style.display = '';
        requestAnimationFrame(reclampIfPositioned);
      },
      clearFallbackAction() {
        fallbackSlot.textContent = '';
        fallbackSlot.style.display = 'none';
      },
      resetPosition,
    };
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Export Full Gemini Session (.html)', () => runExport('html'));
    GM_registerMenuCommand('Export Full Gemini Session (.pdf)', () => runExport('pdf'));
    GM_registerMenuCommand('Export Full Gemini Session (.json)', () => runExport('json'));
    GM_registerMenuCommand('Reset Export Toolbar Position', () => uiApi?.resetPosition());
  }

  mountUI();
  const observer = new MutationObserver(() => mountUI());
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
