// Research Reader: background service worker.
// Every write to storage goes through here, one at a time, so tabs and the panel never race.

const DEFAULT_SETTINGS = {
  trackMode: 'domains',      // 'domains' | 'all' | 'off'
  domains: ['aman.ai'],
  followLinks: true,         // also track pages opened from a tracked page (e.g. arXiv links in a post)
  linkBadges: true,
  toolbar: true
};
const TRAIL_CAP = 5000;
const STATUSES = new Set(['reading', 'done', 'later']);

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

const local = chrome.storage.local;
const session = chrome.storage.session;

async function getSettings() {
  const { settings } = await local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

let chain = Promise.resolve();
function locked(fn) {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
}

function shouldTrack(url, s) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (!/^(https?|file):$/.test(u.protocol)) return false;
  if (s.trackMode === 'all') return true;
  if (s.trackMode === 'off') return false;
  const h = u.hostname.toLowerCase();
  return (s.domains || []).some((d) => {
    d = String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/\/.*$/, '');
    return d && (h === d || h.endsWith('.' + d));
  });
}

function newPage(url, href, title, parent) {
  const now = Date.now();
  return {
    url,
    href: href || url,
    title: title || url,
    first: now,
    last: now,
    visits: 1,
    status: 'reading',
    parent: parent || null,
    note: '',
    hlCount: 0
  };
}

function isAncestor(candidate, of, pages) {
  let cur = of;
  const seen = new Set();
  while (cur && pages[cur] && !seen.has(cur)) {
    if (cur === candidate) return true;
    seen.add(cur);
    cur = pages[cur].parent;
  }
  return cur === candidate;
}

function pushTrail(trail, url, title, now) {
  if (!trail.length || trail[trail.length - 1].url !== url) {
    trail.push({ url, title, ts: now });
    if (trail.length > TRAIL_CAP) trail.splice(0, trail.length - TRAIL_CAP);
  }
}

// Work out which page the reader came from.
async function findParent(url, referrer, tab, pages) {
  const now = Date.now();
  const { clicks = {}, tabClicks = {} } = await session.get(['clicks', 'tabClicks']);
  const c = clicks[url];
  if (c && now - c.ts < 15 * 60e3 && pages[c.from] && c.from !== url) return c.from;
  for (const id of [tab && tab.id, tab && tab.openerTabId]) {
    const t = id != null && tabClicks[id];
    if (t && now - t.ts < 30e3 && pages[t.from] && t.from !== url) return t.from; // covers redirects
  }
  if (referrer) {
    const r = normalizeUrl(referrer);
    if (r !== url && pages[r]) return r;
  }
  return null;
}

async function takePending(tabId, url) {
  if (tabId == null) return null;
  const key = 'pending:' + tabId;
  const { [key]: p } = await session.get(key);
  if (!p) return null;
  if (Date.now() - p.ts > 2 * 60e3) { await session.remove(key); return null; }
  if (p.url !== url) return null;
  await session.remove(key);
  return p.id;
}

async function ensureContent(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    return true;
  } catch (_) { /* not injected yet */ }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch (_) {
    return false; // edge:// pages, the web store, PDFs, etc.
  }
}

// ---------- message handlers ----------
const handlers = {
  async pageVisit({ url, href, title, referrer }, sender) {
    url = normalizeUrl(url);
    const tab = sender.tab;
    return locked(async () => {
      const s = await getSettings();
      const { pages = {}, queue = [], trail = [] } = await local.get(['pages', 'queue', 'trail']);
      const parent = await findParent(url, referrer, tab, pages);
      let page = pages[url];
      const tracked = !!page || shouldTrack(url, s) || (s.followLinks && !!parent) || queue.some((q) => q.url === url);
      const scrollTo = await takePending(tab && tab.id, url);
      if (!tracked) return { tracked: false, scrollTo };
      const now = Date.now();
      if (!page) {
        page = pages[url] = newPage(url, href, title, parent);
      } else {
        if (now - page.last > 5 * 60e3) page.visits = (page.visits || 1) + 1;
        page.last = now;
        if (title) page.title = title;
        if (href) page.href = href;
        if (!page.parent && parent && !isAncestor(url, parent, pages)) page.parent = parent;
      }
      pushTrail(trail, url, page.title, now);
      await local.set({ pages, trail });
      return { tracked: true, scrollTo };
    });
  },

  async linkClicked({ from, to }, sender) {
    from = normalizeUrl(from);
    to = normalizeUrl(to);
    const { pages = {} } = await local.get('pages');
    if (!pages[from]) return { ok: false };
    const now = Date.now();
    const { clicks = {}, tabClicks = {} } = await session.get(['clicks', 'tabClicks']);
    clicks[to] = { from, ts: now };
    for (const [k, v] of Object.entries(clicks)) if (now - v.ts > 30 * 60e3) delete clicks[k];
    if (sender.tab) tabClicks[sender.tab.id] = { from, ts: now };
    await session.set({ clicks, tabClicks });
    return { ok: true };
  },

  async saveHighlight({ url, href, title, referrer, h }, sender) {
    url = normalizeUrl(url);
    return locked(async () => {
      const key = 'hl:' + url;
      const st = await local.get([key, 'pages', 'trail']);
      const arr = st[key] || [];
      const pages = st.pages || {};
      const trail = st.trail || [];
      if (!arr.some((x) => x.id === h.id)) arr.push(h);
      if (!pages[url]) {
        // Highlighting a page adds it to the trail even if its site isn't tracked.
        pages[url] = newPage(url, href, title, await findParent(url, referrer, sender.tab, pages));
        pushTrail(trail, url, pages[url].title, Date.now());
      }
      pages[url].hlCount = arr.length;
      await local.set({ [key]: arr, pages, trail });
      return { ok: true };
    });
  },

  async updateHighlight({ url, id, patch }) {
    url = normalizeUrl(url);
    return locked(async () => {
      const key = 'hl:' + url;
      const { [key]: arr = [] } = await local.get(key);
      const h = arr.find((x) => x.id === id);
      if (!h) return { ok: false };
      if (typeof patch.note === 'string') h.note = patch.note;
      if (typeof patch.color === 'string') h.color = patch.color;
      h.updated = Date.now();
      await local.set({ [key]: arr });
      return { ok: true };
    });
  },

  async deleteHighlight({ url, id }) {
    url = normalizeUrl(url);
    return locked(async () => {
      const key = 'hl:' + url;
      const st = await local.get([key, 'pages']);
      const arr = (st[key] || []).filter((x) => x.id !== id);
      const pages = st.pages || {};
      if (pages[url]) pages[url].hlCount = arr.length;
      if (arr.length) await local.set({ [key]: arr, pages });
      else { await local.remove(key); await local.set({ pages }); }
      return { ok: true };
    });
  },

  async trackPage({ url, href, title }) {
    url = normalizeUrl(url);
    return locked(async () => {
      const { pages = {}, trail = [] } = await local.get(['pages', 'trail']);
      if (!pages[url]) {
        pages[url] = newPage(url, href, title, null);
        pushTrail(trail, url, pages[url].title, Date.now());
        await local.set({ pages, trail });
      }
      return { ok: true };
    });
  },

  async setPageStatus({ url, href, title, status }) {
    url = normalizeUrl(url);
    if (!STATUSES.has(status)) return { ok: false };
    return locked(async () => {
      const { pages = {} } = await local.get('pages');
      if (!pages[url]) pages[url] = newPage(url, href, title, null);
      pages[url].status = status;
      if (status === 'done') pages[url].doneAt = Date.now();
      await local.set({ pages });
      return { ok: true };
    });
  },

  async updatePage({ url, patch }) {
    url = normalizeUrl(url);
    return locked(async () => {
      const { pages = {} } = await local.get('pages');
      const p = pages[url];
      if (!p) return { ok: false };
      if (typeof patch.note === 'string') p.note = patch.note;
      if (typeof patch.title === 'string' && patch.title.trim()) p.title = patch.title.trim();
      await local.set({ pages });
      return { ok: true };
    });
  },

  async removePage({ url, deleteHighlights }) {
    url = normalizeUrl(url);
    return locked(async () => {
      const { pages = {}, trail = [] } = await local.get(['pages', 'trail']);
      const p = pages[url];
      if (!p) return { ok: false };
      // Children move up to the removed page's parent so the tree stays intact.
      for (const q of Object.values(pages)) if (q.parent === url) q.parent = p.parent || null;
      delete pages[url];
      const t = trail.filter((x) => x.url !== url);
      await local.set({ pages, trail: t });
      if (deleteHighlights) await local.remove('hl:' + url);
      return { ok: true };
    });
  },

  async queueAdd({ items }) {
    return locked(async () => {
      const { queue = [] } = await local.get('queue');
      let added = 0;
      for (const it of items || []) {
        if (!it || !it.url) continue;
        const url = normalizeUrl(it.url);
        if (queue.some((q) => q.url === url)) continue;
        queue.push({ url, href: it.href || it.url, title: it.title || url, from: it.from || null, added: Date.now() });
        added++;
      }
      await local.set({ queue });
      return { added };
    });
  },

  async queueRemove({ urls }) {
    const set = new Set((urls || []).map(normalizeUrl));
    return locked(async () => {
      const { queue = [] } = await local.get('queue');
      await local.set({ queue: queue.filter((q) => !set.has(q.url)) });
      return { ok: true };
    });
  },

  async queueMove({ from, to }) {
    return locked(async () => {
      const { queue = [] } = await local.get('queue');
      if (from < 0 || from >= queue.length) return { ok: false };
      const [item] = queue.splice(from, 1);
      queue.splice(Math.max(0, Math.min(to, queue.length)), 0, item);
      await local.set({ queue });
      return { ok: true };
    });
  },

  async openAndScroll({ tabId, url, href, id }) {
    url = normalizeUrl(url);
    const tab = await chrome.tabs.get(tabId);
    if (tab && normalizeUrl(tab.url || '') === url) {
      if (await ensureContent(tabId)) {
        try {
          const r = await chrome.tabs.sendMessage(tabId, { type: 'scrollTo', id });
          if (r) return { ok: true };
        } catch (_) { /* fall through to reload */ }
      }
    }
    await session.set({ ['pending:' + tabId]: { url, id, ts: Date.now() } });
    await chrome.tabs.update(tabId, { url: href || url });
    return { ok: true };
  },

  async ensureContent({ tabId }) {
    return { ok: await ensureContent(tabId) };
  },

  async saveSettings({ settings }) {
    return locked(async () => {
      const cur = await getSettings();
      const next = { ...cur, ...settings };
      next.domains = (next.domains || []).map((d) => String(d).trim()).filter(Boolean);
      await local.set({ settings: next });
      return { ok: true };
    });
  },

  async importData({ data, mode }) {
    if (!data || typeof data !== 'object') throw new Error('Not a Research Reader backup');
    return locked(async () => {
      if (mode === 'replace') {
        await local.clear();
        await local.set(data);
        return { ok: true };
      }
      const cur = await local.get(null);
      const out = {};
      out.pages = { ...(data.pages || {}), ...(cur.pages || {}) };
      const qUrls = new Set((cur.queue || []).map((q) => q.url));
      out.queue = [...(cur.queue || []), ...(data.queue || []).filter((q) => !qUrls.has(q.url))];
      const seen = new Set();
      out.trail = [...(data.trail || []), ...(cur.trail || [])]
        .sort((a, b) => a.ts - b.ts)
        .filter((t) => { const k = t.url + '|' + t.ts; if (seen.has(k)) return false; seen.add(k); return true; })
        .slice(-TRAIL_CAP);
      for (const [k, v] of Object.entries(data)) {
        if (!k.startsWith('hl:') || !Array.isArray(v)) continue;
        const mine = cur[k] || [];
        const ids = new Set(mine.map((h) => h.id));
        out[k] = [...mine, ...v.filter((h) => !ids.has(h.id))];
        const url = k.slice(3);
        if (out.pages[url]) out.pages[url].hlCount = out[k].length;
      }
      if (!cur.settings && data.settings) out.settings = data.settings;
      await local.set(out);
      return { ok: true };
    });
  },

  async clearAll() {
    return locked(async () => {
      await local.clear();
      await local.set({ settings: DEFAULT_SETTINGS });
      return { ok: true };
    });
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const fn = msg && handlers[msg.type];
  if (!fn) return false;
  Promise.resolve()
    .then(() => fn(msg, sender))
    .then(sendResponse, (e) => sendResponse({ error: String(e && e.message || e) }));
  return true;
});

// ---------- menus, shortcuts, panel ----------
function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'rr-highlight', title: 'Highlight selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'rr-queue-link', title: 'Add link to reading queue', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'rr-track', title: 'Add this page to my reading trail', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'rr-panel', title: 'Open Research Reader panel', contexts: ['page', 'selection', 'link'] });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  setupMenus();
  const { settings } = await local.get('settings');
  if (!settings) await local.set({ settings: DEFAULT_SETTINGS });
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (info.menuItemId === 'rr-panel') {
    chrome.sidePanel.open({ tabId: tab.id }).catch(() => {}); // must stay synchronous (user gesture)
    return;
  }
  (async () => {
    if (info.menuItemId === 'rr-highlight') {
      if (await ensureContent(tab.id)) chrome.tabs.sendMessage(tab.id, { type: 'highlightSelection' }).catch(() => {});
    } else if (info.menuItemId === 'rr-queue-link') {
      let link = null;
      try { link = await chrome.tabs.sendMessage(tab.id, { type: 'lastContextLink' }); } catch (_) {}
      const url = info.linkUrl;
      const title = link && normalizeUrl(link.url) === normalizeUrl(url) && link.title ? link.title : (info.selectionText || url);
      await handlers.queueAdd({ items: [{ url, href: url.split('#')[0], title, from: normalizeUrl(info.pageUrl || '') }] });
    } else if (info.menuItemId === 'rr-track') {
      await handlers.trackPage({ url: tab.url, href: (tab.url || '').split('#')[0], title: tab.title });
    }
  })();
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'highlight-selection') return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && await ensureContent(tab.id)) chrome.tabs.sendMessage(tab.id, { type: 'highlightSelection' }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  session.remove('pending:' + tabId).catch(() => {});
});
