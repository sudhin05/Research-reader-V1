// Research Reader: content script.
// Draws highlights on the page, restores them on revisit, shows the selection toolbar,
// and reports page visits / link clicks to the background worker.
(() => {
  // If an older copy is still around (e.g. after the extension was reloaded), retire it.
  if (window.__rrInstance) {
    try { window.__rrInstance.destroy(); } catch (_) { /* old context is gone */ }
  }

  const COLORS = { yellow: '#ffd43b', green: '#51cf66', blue: '#4dabf7', pink: '#f783ac', purple: '#9775fa' };
  const HOST_ID = 'rr-host';
  // Subtrees we never read or highlight: code that isn't text, form fields, and rendered math
  // (MathJax/KaTeX rewrite their DOM after load, so text inside them is unstable).
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SVG',
    'MATH', 'CANVAS', 'IFRAME', 'TEMPLATE', 'MJX-CONTAINER', 'MJX-ASSISTIVE-MML', 'RR-HOST']);
  const SKIP_CLASSES = ['MathJax', 'MathJax_Display', 'MathJax_Preview', 'MathJax_CHTML', 'MathJax_SVG',
    'MJX_Assistive_MathML', 'katex'];

  const ac = new AbortController();
  const on = (target, type, fn, opts = {}) => target.addEventListener(type, fn, { ...opts, signal: ac.signal });

  let pageUrl = normalizeUrl(location.href);
  let highlights = [];
  let orphans = new Set();
  let statusMap = {};
  let settings = { linkBadges: true, toolbar: true };
  let lastContextLink = null;
  let observer = null;
  let applying = false;
  let debounceTimer = null;
  let urlTimer = null;

  // ---------- helpers ----------
  function normalizeUrl(href) {
    try {
      const u = new URL(href);
      u.hash = '';
      for (const p of [...u.searchParams.keys()]) {
        if (/^utm_|^(fbclid|gclid|mc_cid|mc_eid|ref_src)$/.test(p)) u.searchParams.delete(p);
      }
      let path = u.pathname.replace(/\/index\.html?$/i, '/');
      if (path.length > 1) path = path.replace(/\/+$/, '');
      u.pathname = path;
      return u.toString();
    } catch (_) {
      return href;
    }
  }
  const cleanHref = (href) => String(href).split('#')[0];

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (_) {
      return Promise.resolve(null); // extension was reloaded; this copy is orphaned
    }
  }

  function newId() {
    return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  }

  function isEditable(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(el && el.closest('input, textarea, [contenteditable=""], [contenteditable="true"]'));
  }

  // ---------- text index ----------
  function isSkipped(el) {
    if (SKIP_TAGS.has(el.nodeName.toUpperCase())) return true;
    if (el.id === HOST_ID) return true;
    const cl = el.classList;
    if (cl) for (const c of SKIP_CLASSES) if (cl.contains(c)) return true;
    return false;
  }

  // Flatten the page into one string plus the text nodes it came from.
  function buildIndex() {
    const nodes = [];
    const pos = new Map();
    let text = '';
    if (!document.body) return { nodes, pos, text };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) return isSkipped(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = walker.nextNode())) {
      pos.set(n, nodes.length);
      nodes.push({ node: n, start: text.length, len: n.nodeValue.length });
      text += n.nodeValue;
    }
    return { nodes, pos, text };
  }

  // Turn a DOM boundary point (container, offset) into an offset in the flattened text.
  function pointToOffset(idx, container, offset) {
    if (container.nodeType === 3) {
      const i = idx.pos.get(container);
      if (i !== undefined) return idx.nodes[i].start + offset;
    }
    const r = document.createRange();
    try { r.setStart(container, offset); } catch (_) { return null; }
    r.collapse(true);
    let lo = 0, hi = idx.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (r.comparePoint(idx.nodes[mid].node, 0) >= 0) hi = mid; else lo = mid + 1;
    }
    return lo < idx.nodes.length ? idx.nodes[lo].start : idx.text.length;
  }

  function rangeToHighlight(range, color) {
    if (!range || range.collapsed) return null;
    if (isEditable(range.commonAncestorContainer)) return null;
    const idx = buildIndex();
    let start = pointToOffset(idx, range.startContainer, range.startOffset);
    let end = pointToOffset(idx, range.endContainer, range.endOffset);
    if (start == null || end == null || end <= start) return null;
    while (start < end && /\s/.test(idx.text[start])) start++;
    while (end > start && /\s/.test(idx.text[end - 1])) end--;
    if (end <= start) return null;
    const h = {
      id: newId(),
      color,
      note: '',
      exact: idx.text.slice(start, end),
      prefix: idx.text.slice(Math.max(0, start - 40), start),
      suffix: idx.text.slice(end, end + 40),
      start,
      end,
      created: Date.now()
    };
    return { h, idx };
  }

  // ---------- anchoring (find a saved highlight in the current page text) ----------
  function commonSuffix(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
    return i;
  }
  function commonPrefix(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  }

  function locate(idx, h) {
    const t = idx.text;
    if (!h.exact) return null;
    if (t.slice(h.start, h.end) === h.exact) return { start: h.start, end: h.end };
    let best = -1, bestScore = -Infinity, count = 0;
    let i = t.indexOf(h.exact);
    while (i !== -1 && count < 2000) {
      const pre = t.slice(Math.max(0, i - (h.prefix || '').length), i);
      const suf = t.slice(i + h.exact.length, i + h.exact.length + (h.suffix || '').length);
      const score = commonSuffix(pre, h.prefix || '') + commonPrefix(suf, h.suffix || '') - Math.abs(i - h.start) / 1e5;
      if (score > bestScore) { bestScore = score; best = i; }
      i = t.indexOf(h.exact, i + 1);
      count++;
    }
    if (best >= 0) return { start: best, end: best + h.exact.length };
    return locateLoose(t, h);
  }

  // Whitespace-insensitive fallback for when the page's spacing changed.
  function locateLoose(t, h) {
    const q = h.exact.replace(/\s+/g, ' ').trim();
    if (!q) return null;
    const map = [];
    let norm = '';
    let prevSpace = false;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      const sp = c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === ' ';
      if (sp) {
        if (!prevSpace) { norm += ' '; map.push(i); }
        prevSpace = true;
      } else {
        norm += c; map.push(i); prevSpace = false;
      }
    }
    const j = norm.indexOf(q);
    if (j < 0) return null;
    return { start: map[j], end: map[j + q.length - 1] + 1 };
  }

  // ---------- drawing ----------
  function decorateMark(m, h) {
    m.dataset.color = h.color;
    m.classList.toggle('rr-has-note', !!h.note);
    if (h.note) m.title = h.note; else m.removeAttribute('title');
  }

  function wrap(idx, start, end, h) {
    let lo = 0, hi = idx.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const e = idx.nodes[mid];
      if (e.start + e.len <= start) lo = mid + 1; else hi = mid;
    }
    const made = [];
    for (let k = lo; k < idx.nodes.length; k++) {
      const e = idx.nodes[k];
      if (e.start >= end) break;
      const s = Math.max(start, e.start) - e.start;
      const t = Math.min(end, e.start + e.len) - e.start;
      if (t <= s) continue;
      let node = e.node;
      if (!node.parentNode || node.nodeValue.length !== e.len) continue;
      if (!node.nodeValue.slice(s, t).trim()) continue; // never wrap pure whitespace (e.g. between table cells)
      if (t < node.nodeValue.length) node.splitText(t);
      if (s > 0) node = node.splitText(s);
      const m = document.createElement('rr-mark');
      m.dataset.id = h.id;
      decorateMark(m, h);
      node.parentNode.insertBefore(m, node);
      m.appendChild(node);
      made.push(m);
    }
    return made;
  }

  const marksFor = (id) => document.querySelectorAll(`rr-mark[data-id="${CSS.escape(id)}"]`);

  function unwrap(id) {
    marksFor(id).forEach((m) => {
      const p = m.parentNode;
      if (!p) return;
      while (m.firstChild) p.insertBefore(m.firstChild, m);
      p.removeChild(m);
      p.normalize();
    });
  }

  function withObserverPaused(fn) {
    applying = true;
    try { return fn(); } finally {
      if (observer) observer.takeRecords();
      applying = false;
    }
  }

  // Draw any saved highlight that isn't on the page yet.
  function applyMissing() {
    if (!document.body) return;
    const missing = highlights.filter((h) => !marksFor(h.id).length);
    if (!missing.length) { orphans = new Set(); return; }
    withObserverPaused(() => {
      // Wrapping never changes the page text, so every location can come from one index.
      const first = buildIndex();
      const located = [];
      for (const h of missing) {
        const loc = locate(first, h);
        if (loc) located.push({ h, loc });
      }
      const found = new Set();
      located.forEach(({ h, loc }, i) => {
        const idx = i === 0 ? first : buildIndex();
        if (wrap(idx, loc.start, loc.end, h).length) found.add(h.id);
      });
      orphans = new Set(missing.filter((h) => !found.has(h.id)).map((h) => h.id));
    });
  }

  function setHighlights(list) {
    list = Array.isArray(list) ? list : [];
    const byId = new Map(list.map((h) => [h.id, h]));
    withObserverPaused(() => {
      const onPage = new Set([...document.querySelectorAll('rr-mark')].map((m) => m.dataset.id));
      onPage.forEach((id) => { if (!byId.has(id)) unwrap(id); });
      byId.forEach((h, id) => marksFor(id).forEach((m) => decorateMark(m, h)));
    });
    highlights = list;
    applyMissing();
  }

  function scrollToHighlight(id, tries = 12) {
    const m = marksFor(id)[0];
    if (!m) {
      if (tries > 0) setTimeout(() => { applyMissing(); scrollToHighlight(id, tries - 1); }, 500);
      return false;
    }
    m.scrollIntoView({ block: 'center', behavior: 'smooth' });
    marksFor(id).forEach((x) => {
      x.classList.remove('rr-flash');
      void x.offsetWidth;
      x.classList.add('rr-flash');
      setTimeout(() => x.classList.remove('rr-flash'), 1700);
    });
    return true;
  }

  // ---------- create / update / delete ----------
  function createHighlight(color, range, opts = {}) {
    const res = rangeToHighlight(range, color);
    if (!res) return null;
    withObserverPaused(() => wrap(res.idx, res.h.start, res.h.end, res.h));
    highlights = [...highlights, res.h];
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    send({
      type: 'saveHighlight',
      url: pageUrl,
      href: cleanHref(location.href),
      title: document.title,
      referrer: document.referrer,
      h: res.h
    });
    if (!opts.keepBar) hideBar();
    return res.h;
  }

  function updateHighlight(id, patch) {
    const h = highlights.find((x) => x.id === id);
    if (!h) return;
    Object.assign(h, patch);
    marksFor(id).forEach((m) => decorateMark(m, h));
    send({ type: 'updateHighlight', url: pageUrl, id, patch });
  }

  function deleteHighlight(id) {
    withObserverPaused(() => unwrap(id));
    highlights = highlights.filter((h) => h.id !== id);
    send({ type: 'deleteHighlight', url: pageUrl, id });
  }

  // ---------- links ----------
  function collectLinks() {
    const out = [];
    const seen = new Set();
    let section = '';
    if (!document.body) return out;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let n;
    while ((n = walker.nextNode())) {
      const tag = n.tagName;
      if (/^H[1-6]$/.test(tag)) {
        section = (n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        continue;
      }
      if (tag !== 'A' || typeof n.href !== 'string' || !n.href) continue;
      let u;
      try { u = new URL(n.href, location.href); } catch (_) { continue; }
      if (!/^https?:$/.test(u.protocol)) continue;
      const url = normalizeUrl(u.href);
      if (url === pageUrl || seen.has(url)) continue;
      seen.add(url);
      const text = (n.textContent || n.title || n.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      out.push({
        url,
        href: cleanHref(u.href),
        text: (text || u.hostname + u.pathname).slice(0, 220),
        section,
        sameSite: u.host === location.host
      });
    }
    return out;
  }

  function decorateLinks() {
    if (!document.body) return;
    document.querySelectorAll('a[href]').forEach((a) => {
      if (typeof a.href !== 'string') return;
      const url = normalizeUrl(a.href);
      const st = settings.linkBadges && url !== pageUrl ? statusMap[url] : null;
      if (st) { if (a.dataset.rrStatus !== st) a.dataset.rrStatus = st; }
      else if (a.dataset.rrStatus) delete a.dataset.rrStatus;
    });
  }

  function setStatusMap(pages) {
    statusMap = {};
    for (const [url, p] of Object.entries(pages || {})) if (p && p.status) statusMap[url] = p.status;
  }

  // ---------- floating toolbar ----------
  let host = null, bar = null, dots = [], delBtn = null, noteBtn = null, textarea = null;
  let mode = null, activeId = null, pendingRange = null;

  const BAR_CSS = `
    :host { all: initial; }
    .bar { position: fixed; display: none; flex-direction: column; padding: 6px; gap: 4px;
      background: #1f2328; color: #fff; border-radius: 9px; box-shadow: 0 6px 20px rgba(0,0,0,.28);
      font: 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; z-index: 2147483647; }
    .bar.show { display: flex; }
    .row { display: flex; gap: 5px; align-items: center; }
    .dot { width: 18px; height: 18px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
    .dot.sel, .dot:hover { border-color: #fff; }
    .btn { background: transparent; border: 0; color: #fff; cursor: pointer; font: inherit; font-size: 13px;
      padding: 2px 7px; border-radius: 5px; }
    .btn:hover { background: rgba(255,255,255,.16); }
    .sep { width: 1px; height: 16px; background: rgba(255,255,255,.25); margin: 0 2px; }
    .note { display: none; flex-direction: column; gap: 4px; }
    .bar.noting .note { display: flex; }
    textarea { width: 250px; min-height: 64px; font: 13px/1.4 system-ui, sans-serif; border-radius: 5px; border: 0;
      padding: 6px; resize: vertical; color: #111; background: #fff; box-sizing: border-box; }
    .actions { display: flex; justify-content: flex-end; gap: 4px; }
    .primary { background: #4dabf7; color: #0b1a2a; }
    .primary:hover { background: #74c0fc; }
    .hint { color: #adb5bd; font-size: 11px; margin-right: auto; align-self: center; }
  `;

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('rr-host');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${BAR_CSS}</style>
      <div class="bar" role="toolbar" aria-label="Highlight">
        <div class="row">
          ${Object.entries(COLORS).map(([c, hex]) =>
            `<button class="dot" data-color="${c}" title="${c}" style="background:${hex}"></button>`).join('')}
          <span class="sep"></span>
          <button class="btn" data-act="note" title="Add a note">✎ Note</button>
          <button class="btn" data-act="delete" title="Remove highlight">🗑</button>
        </div>
        <div class="note">
          <textarea placeholder="Your note…"></textarea>
          <div class="actions">
            <span class="hint">Ctrl+Enter to save</span>
            <button class="btn" data-act="cancel">Cancel</button>
            <button class="btn primary" data-act="save">Save</button>
          </div>
        </div>
      </div>`;
    bar = root.querySelector('.bar');
    dots = [...root.querySelectorAll('.dot')];
    delBtn = root.querySelector('[data-act="delete"]');
    noteBtn = root.querySelector('[data-act="note"]');
    textarea = root.querySelector('textarea');

    // Keep the page selection alive when pressing toolbar buttons.
    root.addEventListener('mousedown', (e) => { if (e.target !== textarea) e.preventDefault(); });
    root.addEventListener('click', onBarClick);
    for (const t of ['keydown', 'keyup', 'keypress']) {
      textarea.addEventListener(t, (e) => {
        e.stopPropagation(); // don't trigger the site's own keyboard shortcuts while typing
        if (t !== 'keydown') return;
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveNote(); }
        if (e.key === 'Escape') hideBar();
      });
    }
    document.documentElement.appendChild(host);
  }

  function onBarClick(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    const color = btn.dataset.color;
    const act = btn.dataset.act;
    if (color) {
      if (mode === 'select') createHighlight(color, pendingRange);
      else if (mode === 'mark' && activeId) {
        updateHighlight(activeId, { color });
        dots.forEach((d) => d.classList.toggle('sel', d.dataset.color === color));
      }
    } else if (act === 'note') {
      openNote();
    } else if (act === 'delete') {
      if (activeId) deleteHighlight(activeId);
      hideBar();
    } else if (act === 'save') {
      saveNote();
    } else if (act === 'cancel') {
      hideBar();
    }
  }

  function openNote() {
    if (mode === 'select') {
      const h = createHighlight('yellow', pendingRange, { keepBar: true });
      if (!h) return hideBar();
      mode = 'mark';
      activeId = h.id;
      pendingRange = null;
      delBtn.style.display = '';
      dots.forEach((d) => d.classList.toggle('sel', d.dataset.color === h.color));
    }
    const h = highlights.find((x) => x.id === activeId);
    if (!h) return hideBar();
    textarea.value = h.note || '';
    bar.classList.add('noting');
    reposition();
    textarea.focus();
  }

  function saveNote() {
    if (activeId) updateHighlight(activeId, { note: textarea.value.trim() });
    hideBar();
  }

  function showBar(m, rect) {
    ensureHost();
    mode = m;
    bar.classList.add('show');
    bar.classList.remove('noting');
    delBtn.style.display = m === 'mark' ? '' : 'none';
    noteBtn.textContent = m === 'mark' ? '✎ Note' : '✎ Note…';
    const h = m === 'mark' ? highlights.find((x) => x.id === activeId) : null;
    dots.forEach((d) => d.classList.toggle('sel', !!h && d.dataset.color === h.color));
    place(rect);
  }

  function place(rect) {
    if (!bar || !rect) return;
    const bw = bar.offsetWidth || 220, bh = bar.offsetHeight || 34;
    let top = rect.top - bh - 8;
    if (top < 4) top = rect.bottom + 8;
    top = Math.min(top, window.innerHeight - bh - 4);
    let left = rect.left + rect.width / 2 - bw / 2;
    left = Math.max(4, Math.min(left, window.innerWidth - bw - 4));
    bar.style.top = top + 'px';
    bar.style.left = left + 'px';
  }

  function reposition() {
    if (mode === 'select' && pendingRange) place(pendingRange.getBoundingClientRect());
    else if (mode === 'mark' && activeId) {
      const m = marksFor(activeId)[0];
      if (m) place(m.getBoundingClientRect());
    }
  }

  function hideBar() {
    if (bar) bar.classList.remove('show', 'noting');
    mode = null;
    activeId = null;
    pendingRange = null;
  }

  function maybeShowSelectionBar() {
    if (!settings.toolbar) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    if (!sel.toString().trim()) return;
    if (isEditable(sel.anchorNode)) return;
    const r = sel.getRangeAt(0);
    pendingRange = r.cloneRange();
    activeId = null;
    showBar('select', r.getBoundingClientRect());
  }

  // ---------- page events ----------
  on(document, 'mouseup', (e) => {
    if (host && e.composedPath().includes(host)) return;
    setTimeout(maybeShowSelectionBar, 0);
  });

  on(document, 'mousedown', (e) => {
    if (host && e.composedPath().includes(host)) return;
    if (mode) hideBar();
  });

  on(document, 'click', (e) => {
    const m = e.target && e.target.closest && e.target.closest('rr-mark');
    if (!m || m.closest('a')) return; // highlighted links still behave like links
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    activeId = m.dataset.id;
    pendingRange = null;
    showBar('mark', m.getBoundingClientRect());
  }, { capture: true });

  on(document, 'keydown', (e) => { if (e.key === 'Escape' && mode) hideBar(); });

  let rafPending = false;
  on(window, 'scroll', () => {
    if (!mode || rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; reposition(); });
  }, { passive: true, capture: true });

  on(document, 'contextmenu', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    lastContextLink = a && typeof a.href === 'string'
      ? { url: normalizeUrl(a.href), href: cleanHref(a.href), title: (a.textContent || '').replace(/\s+/g, ' ').trim() }
      : null;
  }, { capture: true });

  // Remember which tracked page a link was opened from, so the trail can nest pages properly.
  function onLinkClick(e) {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a || typeof a.href !== 'string' || !/^https?:/.test(a.href)) return;
    const to = normalizeUrl(a.href);
    if (to === pageUrl) return;
    send({ type: 'linkClicked', from: pageUrl, to });
  }
  on(document, 'click', onLinkClick, { capture: true });
  on(document, 'auxclick', onLinkClick, { capture: true });

  // ---------- messages from the panel / background ----------
  function onMessage(msg, _sender, sendResponse) {
    switch (msg && msg.type) {
      case 'ping':
        sendResponse({ ok: true, url: pageUrl });
        break;
      case 'highlightSelection': {
        const sel = window.getSelection();
        const h = sel && sel.rangeCount ? createHighlight(msg.color || 'yellow', sel.getRangeAt(0)) : null;
        sendResponse({ ok: !!h });
        break;
      }
      case 'scrollTo':
        sendResponse({ ok: scrollToHighlight(msg.id) });
        break;
      case 'getLinks':
        sendResponse({ url: pageUrl, title: document.title, links: collectLinks() });
        break;
      case 'getOrphans':
        sendResponse({ orphans: [...orphans] });
        break;
      case 'lastContextLink':
        sendResponse(lastContextLink);
        break;
      default:
        return false;
    }
    return false;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  function onStorage(changes, area) {
    if (area !== 'local') return;
    const key = 'hl:' + pageUrl;
    if (changes[key]) setHighlights(changes[key].newValue || []);
    if (changes.pages) { setStatusMap(changes.pages.newValue); decorateLinks(); }
    if (changes.settings) {
      settings = { ...settings, ...(changes.settings.newValue || {}) };
      if (!settings.toolbar) hideBar();
      decorateLinks();
    }
  }
  chrome.storage.onChanged.addListener(onStorage);

  // ---------- startup ----------
  async function loadForPage() {
    const key = 'hl:' + pageUrl;
    const st = await chrome.storage.local.get([key, 'pages', 'settings']);
    settings = { ...settings, ...(st.settings || {}) };
    setStatusMap(st.pages);
    setHighlights(st[key] || []);
    decorateLinks();
  }

  async function announce() {
    const res = await send({
      type: 'pageVisit',
      url: pageUrl,
      href: cleanHref(location.href),
      title: document.title,
      referrer: document.referrer
    });
    if (res && res.scrollTo) setTimeout(() => scrollToHighlight(res.scrollTo), 250);
  }

  function startObserver() {
    if (!document.body) return;
    observer = new MutationObserver(() => {
      if (applying) return;
      clearTimeout(debounceTimer);
      // Some Pages typeset math after load; redraw highlights once the DOM settles.
      debounceTimer = setTimeout(() => { applyMissing(); decorateLinks(); }, 600);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // Single-page sites change the URL without reloading; treat that as a new page.
  function watchUrl() {
    urlTimer = setInterval(() => {
      const now = normalizeUrl(location.href);
      if (now === pageUrl) return;
      withObserverPaused(() => highlights.forEach((h) => unwrap(h.id)));
      highlights = [];
      pageUrl = now;
      hideBar();
      announce();
      loadForPage().catch(() => {});
    }, 1500);
  }

  async function init() {
    await loadForPage().catch(() => {});
    startObserver();
    watchUrl();
    announce();
  }

  window.__rrInstance = {
    destroy() {
      ac.abort();
      if (observer) observer.disconnect();
      clearTimeout(debounceTimer);
      clearInterval(urlTimer);
      try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) {}
      try { chrome.storage.onChanged.removeListener(onStorage); } catch (_) {}
      if (host) host.remove();
    }
  };

  init();
})();
