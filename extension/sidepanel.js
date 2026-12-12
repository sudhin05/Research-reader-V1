// Research Reader: side panel.
const COLORS = { yellow: '#ffd43b', green: '#51cf66', blue: '#4dabf7', pink: '#f783ac', purple: '#9775fa' };
const STATUS = {
  reading: { icon: '◐', label: 'Reading' },
  done: { icon: '✓', label: 'Done' },
  later: { icon: '⏲', label: 'Later' }
};

const $view = document.getElementById('view');
const $tabs = document.querySelectorAll('.tabs button');

let data = {};          // mirror of chrome.storage.local
let view = localStorage.getItem('rrView') || 'page';
let tab = null;         // { id, url, href, title }
let myWindowId = null;
let links = null;       // links on the current page, in document order
let linksFor = null;
let contentOk = null;
let orphans = new Set();
let editingNote = null; // highlight id whose note is open in the panel
let trailLimit = 300;
let dirty = false;

const ui = Object.assign({
  linkFilter: '', sameSite: true, hideDone: false,
  trailMode: 'tree', trailSearch: '', trailStatus: 'all',
  hlSearch: '', hlColor: '', hlSort: 'reading',
  collapsed: {}
}, safeJson(localStorage.getItem('rrUi')));

function safeJson(s) { try { return JSON.parse(s) || {}; } catch (_) { return {}; } }
function saveUi() { localStorage.setItem('rrUi', JSON.stringify(ui)); }

// ---------- utils ----------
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

function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    e.append(kid instanceof Node ? kid : String(kid));
  }
  return e;
}

const bg = (type, payload = {}) => chrome.runtime.sendMessage({ type, ...payload }).catch(() => null);

async function tabMessage(msg) {
  if (!tab) return null;
  try { return await chrome.tabs.sendMessage(tab.id, msg); } catch (_) { return null; }
}

const isWeb = (url) => /^(https?|file):/.test(url || '');
const pages = () => data.pages || {};
const queue = () => data.queue || [];
const hlsFor = (url) => data['hl:' + url] || [];
const statusOf = (url) => (pages()[url] || {}).status || null;
const inQueue = (url) => queue().some((q) => q.url === url);

function fmtDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function openUrl(href, e) {
  if (!href) return;
  if (e && (e.ctrlKey || e.metaKey || e.button === 1)) chrome.tabs.create({ url: href, active: false });
  else if (tab) chrome.tabs.update(tab.id, { url: href });
  else chrome.tabs.create({ url: href });
}

function linkEl(text, href, cls) {
  return el('a', {
    href,
    class: cls,
    title: href,
    onclick: (e) => { e.preventDefault(); openUrl(href, e); },
    onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); openUrl(href, e); } }
  }, text);
}

function stIcon(status) {
  const s = STATUS[status];
  return el('span', { class: 'st ' + (status || ''), title: s ? s.label : 'Not opened yet' }, s ? s.icon : '○');
}

function statusSelect(p) {
  return el('select', {
    class: 'status',
    title: 'Reading status',
    onchange: (e) => bg('setPageStatus', { url: p.url, status: e.target.value })
  }, Object.entries(STATUS).map(([k, s]) => el('option', { value: k, selected: p.status === k }, `${s.icon} ${s.label}`)));
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- highlight card (shared) ----------
function jumpTo(url, id) {
  const p = pages()[url];
  bg('openAndScroll', { tabId: tab ? tab.id : null, url, href: (p && p.href) || url, id });
}

function hlCard(h, url, opts = {}) {
  const editing = editingNote === h.id;
  let ta;
  return el('div', { class: 'hl', style: `border-left-color:${COLORS[h.color] || COLORS.yellow}` },
    el('div', { class: 'hl-text', title: 'Jump to this highlight', onclick: () => jumpTo(url, h.id) }, h.exact),
    h.note && !editing ? el('div', { class: 'hl-note' }, h.note) : null,
    opts.orphan ? el('div', { class: 'tag warn', title: 'The page text changed, so this highlight could not be placed. It is still saved.' }, 'Not found on page') : null,
    editing ? el('div', { style: 'margin-top:6px' },
      ta = el('textarea', { value: h.note || '', placeholder: 'Your note…', dataset: { focusKey: 'note-' + h.id } }),
      el('div', { class: 'row', style: 'justify-content:flex-end;margin-top:4px' },
        el('button', { class: 'btn', onclick: () => { editingNote = null; render(true); } }, 'Cancel'),
        el('button', { class: 'btn primary', onclick: () => {
          editingNote = null;
          bg('updateHighlight', { url, id: h.id, patch: { note: ta.value.trim() } });
          render(true);
        } }, 'Save'))) : null,
    el('div', { class: 'hl-actions' },
      Object.entries(COLORS).map(([c, hex]) => el('button', {
        class: 'dot' + (h.color === c ? ' sel' : ''), title: c, style: `background:${hex}`,
        onclick: () => bg('updateHighlight', { url, id: h.id, patch: { color: c } })
      })),
      el('span', { class: 'spacer' }),
      opts.showDate ? el('span', { class: 'meta' }, fmtDate(h.created)) : null,
      el('button', { class: 'icon', title: 'Edit note', onclick: () => { editingNote = h.id; render(true); setTimeout(() => { const t = document.querySelector(`[data-focus-key="note-${h.id}"]`); if (t) t.focus(); }, 0); } }, '✎'),
      el('button', { class: 'icon', title: 'Delete highlight', onclick: () => { if (confirm('Delete this highlight?')) bg('deleteHighlight', { url, id: h.id }); } }, '✕')
    )
  );
}

// ---------- Page view ----------
let noteTimer = null;

function viewPage() {
  const root = el('div');
  if (!tab) return el('div', { class: 'empty' }, 'No active tab.');
  const url = tab.url;
  const p = pages()[url];
  const title = (p && p.title) || tab.title || url;

  root.append(el('h2', {}, title), el('div', { class: 'url' }, tab.href));

  if (!isWeb(tab.href)) {
    root.append(el('div', { class: 'notice' }, 'Open a regular webpage to highlight it and see its links.'));
    return root;
  }

  // Status + actions
  const pills = el('div', { class: 'status-pills' });
  for (const [k, s] of Object.entries(STATUS)) {
    pills.append(el('button', {
      class: 'btn' + (p && p.status === k ? ' on' : ''),
      onclick: () => bg('setPageStatus', { url, href: tab.href, title: tab.title, status: k })
    }, `${s.icon} ${s.label}`));
  }
  pills.append(el('span', { class: 'spacer' }));
  if (!inQueue(url)) {
    pills.append(el('button', { class: 'btn', title: 'Add this page to the reading queue',
      onclick: () => bg('queueAdd', { items: [{ url, href: tab.href, title }] }) }, '+ Queue'));
  }
  root.append(pills);

  if (!p) {
    root.append(el('div', { class: 'notice' },
      'This page is not in your trail. ',
      el('a', { onclick: () => bg('trackPage', { url, href: tab.href, title: tab.title }) }, 'Add it'),
      ', or just highlight something and it is added for you.'));
  } else {
    const parent = p.parent && pages()[p.parent];
    root.append(el('div', { class: 'meta' },
      parent ? ['From ', linkEl(parent.title, parent.href || parent.url), ' · '] : null,
      `First read ${fmtDate(p.first)}`, p.visits > 1 ? ` · ${p.visits} visits` : ''));

    root.append(el('h3', {}, 'Page notes'));
    const ta = el('textarea', {
      value: p.note || '', placeholder: 'Summary, takeaways, questions…', dataset: { focusKey: 'pagenote' },
      oninput: (e) => {
        clearTimeout(noteTimer);
        const v = e.target.value;
        noteTimer = setTimeout(() => bg('updatePage', { url, patch: { note: v } }), 500);
      }
    });
    root.append(ta);
  }

  // Highlights on this page, in page order
  const hls = hlsFor(url).slice().sort((a, b) => a.start - b.start);
  root.append(el('h3', {}, `Highlights (${hls.length})`));
  if (!hls.length) {
    root.append(el('div', { class: 'muted small' }, contentOk === false
      ? 'Highlighting is not active on this tab yet. Reload the page.'
      : 'Select text on the page and pick a color, or press Alt+Shift+H.'));
  } else {
    hls.forEach((h) => root.append(hlCard(h, url, { orphan: orphans.has(h.id) })));
  }

  root.append(viewLinks(url));
  return root;
}

function viewLinks(url) {
  const box = el('div');
  box.append(el('h3', {}, el('span', { class: 'grow' }, 'Links on this page'),
    el('button', { class: 'icon', title: 'Re-scan links', onclick: fetchLinks }, '↻')));

  if (links == null || linksFor !== url) {
    box.append(el('div', { class: 'muted small' }, contentOk === false ? 'Reload the page to read its links.' : 'Reading links…'));
    return box;
  }

  const filter = ui.linkFilter.trim().toLowerCase();
  const base = links.filter((l) => !ui.sameSite || l.sameSite);
  const doneCount = base.filter((l) => statusOf(l.url) === 'done').length;
  const openedCount = base.filter((l) => statusOf(l.url)).length;

  box.append(
    el('input', {
      type: 'search', placeholder: 'Filter links…', value: ui.linkFilter, dataset: { focusKey: 'linkfilter' },
      oninput: (e) => { ui.linkFilter = e.target.value; saveUi(); render(true); }
    }),
    el('div', { class: 'row', style: 'margin-top:6px' },
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: ui.sameSite,
        onchange: (e) => { ui.sameSite = e.target.checked; saveUi(); render(true); } }), 'This site only'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: ui.hideDone,
        onchange: (e) => { ui.hideDone = e.target.checked; saveUi(); render(true); } }), 'Hide done')),
    el('div', { class: 'progress' }, el('div', { style: `width:${base.length ? (100 * doneCount / base.length) : 0}%` })),
    el('div', { class: 'meta' }, `${doneCount} done · ${openedCount} opened · ${base.length} links`)
  );

  const shown = base.filter((l) => {
    if (ui.hideDone && statusOf(l.url) === 'done') return false;
    if (filter && !(l.text.toLowerCase().includes(filter) || l.url.toLowerCase().includes(filter) || (l.section || '').toLowerCase().includes(filter))) return false;
    return true;
  });
  if (!shown.length) {
    box.append(el('div', { class: 'empty' }, base.length ? 'No links match.' : 'No links found.'));
    return box;
  }

  // Group consecutive links under the heading they appear under.
  const groups = [];
  for (const l of shown) {
    const g = groups[groups.length - 1];
    if (g && g.section === l.section) g.items.push(l);
    else groups.push({ section: l.section, items: [l] });
  }
  for (const g of groups) {
    const toQueue = g.items.filter((l) => statusOf(l.url) !== 'done' && !inQueue(l.url));
    const sec = el('div', { class: 'section' },
      el('div', { class: 'section-head' },
        el('span', { class: 'name', title: g.section || 'Top of page' }, g.section || 'Top of page'),
        el('span', { class: 'meta' }, `${g.items.filter((l) => statusOf(l.url) === 'done').length}/${g.items.length}`),
        toQueue.length ? el('button', { class: 'icon small', title: 'Add every unread link in this section to the queue, in order',
          onclick: () => bg('queueAdd', { items: toQueue.map((l) => ({ url: l.url, href: l.href, title: l.text, from: url })) }) }, '+ Queue all') : null));
    for (const l of g.items) {
      const st = statusOf(l.url);
      const hc = (pages()[l.url] || {}).hlCount || 0;
      sec.append(el('div', { class: 'link-row' + (st === 'done' ? ' done' : '') },
        stIcon(st),
        el('div', { class: 'grow' }, linkEl(l.text, l.href), !l.sameSite ? el('div', { class: 'meta' }, new URL(l.href).hostname) : null),
        hc ? el('span', { class: 'badge', title: 'Highlights' }, `${hc} ✎`) : null,
        inQueue(l.url)
          ? el('span', { class: 'meta', title: 'In your queue' }, 'queued')
          : el('button', { class: 'icon', title: 'Add to queue',
            onclick: () => bg('queueAdd', { items: [{ url: l.url, href: l.href, title: l.text, from: url }] }) }, '+')));
    }
    box.append(sec);
  }
  return box;
}

// ---------- Trail view ----------
function viewTrail() {
  const all = Object.values(pages());
  const root = el('div');
  const hlTotal = all.reduce((n, p) => n + (p.hlCount || 0), 0);
  const done = all.filter((p) => p.status === 'done').length;

  root.append(
    el('div', { class: 'row' },
      el('button', { class: 'btn' + (ui.trailMode === 'tree' ? ' on' : ''), onclick: () => { ui.trailMode = 'tree'; saveUi(); render(true); } }, 'Tree'),
      el('button', { class: 'btn' + (ui.trailMode === 'timeline' ? ' on' : ''), onclick: () => { ui.trailMode = 'timeline'; saveUi(); render(true); } }, 'Timeline'),
      el('span', { class: 'spacer' }),
      el('span', { class: 'meta' }, `${all.length} pages · ${done} done · ${hlTotal} highlights`)),
  );

  if (ui.trailMode === 'timeline') return viewTimeline(root);

  root.append(el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:nowrap' },
    el('input', { type: 'search', placeholder: 'Search pages…', value: ui.trailSearch, dataset: { focusKey: 'trailsearch' },
      oninput: (e) => { ui.trailSearch = e.target.value; saveUi(); render(true); } }),
    el('select', { onchange: (e) => { ui.trailStatus = e.target.value; saveUi(); render(true); } },
      el('option', { value: 'all', selected: ui.trailStatus === 'all' }, 'All'),
      Object.entries(STATUS).map(([k, s]) => el('option', { value: k, selected: ui.trailStatus === k }, s.label)))));

  if (!all.length) {
    root.append(el('div', { class: 'empty' }, 'Your trail is empty. Pages you read on tracked sites show up here in the order you opened them.'));
    return root;
  }

  const byFirst = (a, b) => a.first - b.first;
  const q = ui.trailSearch.trim().toLowerCase();
  const list = el('div', { style: 'margin-top:8px' });

  if (q || ui.trailStatus !== 'all') {
    const matches = all.filter((p) =>
      (ui.trailStatus === 'all' || p.status === ui.trailStatus) &&
      (!q || (p.title || '').toLowerCase().includes(q) || p.url.toLowerCase().includes(q) || (p.note || '').toLowerCase().includes(q))
    ).sort(byFirst);
    matches.forEach((p) => list.append(trailRow(p, 0, 0)));
    if (!matches.length) list.append(el('div', { class: 'empty' }, 'No pages match.'));
  } else {
    const kids = new Map();
    const roots = [];
    for (const p of all) {
      if (p.parent && pages()[p.parent] && p.parent !== p.url) {
        if (!kids.has(p.parent)) kids.set(p.parent, []);
        kids.get(p.parent).push(p);
      } else roots.push(p);
    }
    kids.forEach((arr) => arr.sort(byFirst));
    roots.sort(byFirst);
    const seen = new Set();
    const walk = (p, depth) => {
      if (seen.has(p.url)) return;
      seen.add(p.url);
      const ch = kids.get(p.url) || [];
      list.append(trailRow(p, depth, ch.length));
      if (!ui.collapsed[p.url]) ch.forEach((c) => walk(c, depth + 1));
    };
    roots.forEach((r) => walk(r, 0));
  }
  root.append(list);
  return root;
}

function trailRow(p, depth, childCount) {
  return el('div', { class: 'node', style: `padding-left:${depth * 14 + 2}px` },
    childCount
      ? el('button', { class: 'caret', title: ui.collapsed[p.url] ? 'Expand' : 'Collapse',
        onclick: () => { if (ui.collapsed[p.url]) delete ui.collapsed[p.url]; else ui.collapsed[p.url] = 1; saveUi(); render(true); } },
        ui.collapsed[p.url] ? '▸' : '▾')
      : el('span', { class: 'caret' }),
    stIcon(p.status),
    el('div', { class: 'grow' },
      linkEl(p.title || p.url, p.href || p.url),
      el('div', { class: 'meta' },
        fmtDate(p.first),
        p.hlCount ? ` · ${p.hlCount} highlight${p.hlCount > 1 ? 's' : ''}` : '',
        childCount && ui.collapsed[p.url] ? ` · ${childCount} hidden` : '',
        p.note ? ' · has notes' : '')),
    statusSelect(p),
    el('button', { class: 'icon', title: 'Remove from trail', onclick: () => {
      const n = p.hlCount || 0;
      if (!confirm(`Remove "${p.title}" from your trail?` + (n ? `\nIts ${n} highlight(s) will also be deleted.` : ''))) return;
      bg('removePage', { url: p.url, deleteHighlights: true });
    } }, '✕'));
}

function viewTimeline(root) {
  const trail = (data.trail || []).slice().reverse();
  if (!trail.length) {
    root.append(el('div', { class: 'empty' }, 'Nothing here yet.'));
    return root;
  }
  let day = '';
  const list = el('div', { style: 'margin-top:8px' });
  for (const t of trail.slice(0, trailLimit)) {
    const d = new Date(t.ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    if (d !== day) { day = d; list.append(el('div', { class: 'day' }, d)); }
    const p = pages()[t.url];
    list.append(el('div', { class: 't-row' },
      el('span', { class: 'time' }, fmtTime(t.ts)),
      stIcon(p && p.status),
      el('div', { class: 'grow' }, linkEl((p && p.title) || t.title || t.url, (p && p.href) || t.url))));
  }
  if (trail.length > trailLimit) {
    list.append(el('div', { style: 'text-align:center;margin:10px' },
      el('button', { class: 'btn', onclick: () => { trailLimit += 300; render(true); } }, 'Show more')));
  }
  root.append(list);
  return root;
}

// ---------- Queue view ----------
let dragFrom = null;

function viewQueue() {
  const root = el('div');
  const q = queue();
  const next = q.find((x) => statusOf(x.url) !== 'done');
  const doneItems = q.filter((x) => statusOf(x.url) === 'done');

  root.append(el('div', { class: 'row' },
    next ? el('button', { class: 'btn primary', title: next.title, onclick: () => openUrl(next.href || next.url) }, '▶ Open next') : null,
    tab && isWeb(tab.href) && !inQueue(tab.url)
      ? el('button', { class: 'btn', onclick: () => bg('queueAdd', { items: [{ url: tab.url, href: tab.href, title: tab.title }] }) }, '+ This page')
      : null,
    el('span', { class: 'spacer' }),
    doneItems.length ? el('button', { class: 'btn', onclick: () => bg('queueRemove', { urls: doneItems.map((x) => x.url) }) }, `Clear ${doneItems.length} done`) : null));

  if (!q.length) {
    root.append(el('div', { class: 'empty' },
      'Your queue is empty. Add links from the Page tab ("+" or "+ Queue all"), or right-click any link and choose "Add link to reading queue".'));
    return root;
  }

  root.append(el('div', { class: 'meta', style: 'margin:8px 0 4px' },
    `${q.length} items · ${doneItems.length} done · drag to reorder`));

  q.forEach((item, i) => {
    const st = statusOf(item.url);
    const from = item.from && pages()[item.from];
    const row = el('div', {
      class: 'q-row', draggable: 'true',
      ondragstart: (e) => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; },
      ondragover: (e) => { e.preventDefault(); row.classList.add('drag-over'); },
      ondragleave: () => row.classList.remove('drag-over'),
      ondrop: (e) => { e.preventDefault(); row.classList.remove('drag-over'); if (dragFrom != null && dragFrom !== i) bg('queueMove', { from: dragFrom, to: i }); dragFrom = null; }
    },
      el('span', { class: 'handle', title: 'Drag to reorder' }, '⋮⋮'),
      el('span', { class: 'num' }, i + 1),
      stIcon(st),
      el('div', { class: 'grow' },
        linkEl(item.title || item.url, item.href || item.url),
        from ? el('div', { class: 'meta' }, 'from ', from.title) : null),
      el('button', { class: 'icon', title: 'Move up', disabled: i === 0, onclick: () => bg('queueMove', { from: i, to: i - 1 }) }, '↑'),
      el('button', { class: 'icon', title: 'Move down', disabled: i === q.length - 1, onclick: () => bg('queueMove', { from: i, to: i + 1 }) }, '↓'),
      el('button', { class: 'icon', title: 'Remove from queue', onclick: () => bg('queueRemove', { urls: [item.url] }) }, '✕'));
    root.append(row);
  });
  return root;
}

// ---------- Highlights view ----------
function allHighlightGroups() {
  const groups = [];
  for (const [k, v] of Object.entries(data)) {
    if (!k.startsWith('hl:') || !Array.isArray(v) || !v.length) continue;
    const url = k.slice(3);
    const p = pages()[url] || { url, title: url, first: v[0].created };
    groups.push({ url, page: p, hls: v.slice().sort((a, b) => a.start - b.start) });
  }
  if (ui.hlSort === 'recent') {
    const latest = (g) => Math.max(...g.hls.map((h) => h.created || 0));
    groups.sort((a, b) => latest(b) - latest(a));
  } else {
    groups.sort((a, b) => (a.page.first || 0) - (b.page.first || 0));
  }
  return groups;
}

function viewHighlights() {
  const root = el('div');
  const q = ui.hlSearch.trim().toLowerCase();
  const groups = allHighlightGroups();
  const total = groups.reduce((n, g) => n + g.hls.length, 0);

  root.append(
    el('input', { type: 'search', placeholder: `Search ${total} highlights and notes…`, value: ui.hlSearch, dataset: { focusKey: 'hlsearch' },
      oninput: (e) => { ui.hlSearch = e.target.value; saveUi(); render(true); } }),
    el('div', { class: 'chips' },
      el('button', { class: 'btn' + (!ui.hlColor ? ' on' : ''), onclick: () => { ui.hlColor = ''; saveUi(); render(true); } }, 'All'),
      Object.entries(COLORS).map(([c, hex]) => el('button', {
        class: 'dot' + (ui.hlColor === c ? ' sel' : ''), title: c, style: `background:${hex};width:18px;height:18px`,
        onclick: () => { ui.hlColor = ui.hlColor === c ? '' : c; saveUi(); render(true); }
      })),
      el('span', { class: 'spacer' }),
      el('select', { onchange: (e) => { ui.hlSort = e.target.value; saveUi(); render(true); } },
        el('option', { value: 'reading', selected: ui.hlSort === 'reading' }, 'Reading order'),
        el('option', { value: 'recent', selected: ui.hlSort === 'recent' }, 'Recent first')),
      el('button', { class: 'btn', title: 'Download as Markdown', onclick: () => exportMarkdown(filtered()) }, '⬇ .md'))
  );

  function filtered() {
    return groups.map((g) => ({
      ...g,
      hls: g.hls.filter((h) =>
        (!ui.hlColor || h.color === ui.hlColor) &&
        (!q || h.exact.toLowerCase().includes(q) || (h.note || '').toLowerCase().includes(q) || (g.page.title || '').toLowerCase().includes(q)))
    })).filter((g) => g.hls.length);
  }

  const shown = filtered();
  if (!shown.length) {
    root.append(el('div', { class: 'empty' }, total ? 'No highlights match.' : 'No highlights yet. Select text on any page to start.'));
    return root;
  }
  for (const g of shown) {
    const grp = el('div', { class: 'page-group' },
      el('div', { class: 'row tight' },
        stIcon(g.page.status),
        el('div', { class: 'title grow' }, linkEl(g.page.title || g.url, g.page.href || g.url)),
        el('span', { class: 'badge' }, g.hls.length)));
    g.hls.forEach((h) => grp.append(hlCard(h, g.url, { showDate: true })));
    root.append(grp);
  }
  return root;
}

function exportMarkdown(groups) {
  const lines = ['# Research Reader highlights', '', `_Exported ${new Date().toLocaleString()}_`, ''];
  for (const g of groups) {
    lines.push(`## [${(g.page.title || g.url).replace(/[[\]]/g, '')}](${g.page.href || g.url})`, '');
    if (g.page.note) lines.push('**Notes:** ' + g.page.note.replace(/\n/g, '  \n'), '');
    for (const h of g.hls) {
      lines.push(...h.exact.split('\n').map((l) => '> ' + l));
      if (h.note) lines.push('', `- ${h.note.replace(/\n/g, ' ')}`);
      lines.push('');
    }
  }
  download(`highlights-${new Date().toISOString().slice(0, 10)}.md`, lines.join('\n'), 'text/markdown');
}

// ---------- Settings view ----------
function viewSettings() {
  const s = Object.assign({ trackMode: 'domains', domains: ['aman.ai'], followLinks: true, linkBadges: true, toolbar: true }, data.settings || {});
  let domainsTa, fileInput;
  const save = (patch) => bg('saveSettings', { settings: patch });

  const radio = (value, label) => el('label', { class: 'radio' },
    el('input', { type: 'radio', name: 'track', checked: s.trackMode === value, onchange: () => save({ trackMode: value }) }), label);
  const check = (key, label) => el('label', { class: 'check', style: 'display:flex;margin:6px 0;color:inherit' },
    el('input', { type: 'checkbox', checked: !!s[key], onchange: (e) => save({ [key]: e.target.checked }) }), label);

  return el('div', { class: 'settings' },
    el('section', {},
      el('h3', {}, 'Which pages go into the trail'),
      radio('domains', 'Only pages on these sites'),
      domainsTa = el('textarea', { value: (s.domains || []).join('\n'), placeholder: 'aman.ai\narxiv.org', dataset: { focusKey: 'domains' }, style: 'margin:4px 0 4px 22px;width:calc(100% - 22px)' }),
      el('div', { style: 'margin-left:22px' },
        el('button', { class: 'btn', onclick: () => save({ domains: domainsTa.value.split(/[\n,]/) }) }, 'Save sites')),
      radio('all', 'Every page I open'),
      radio('off', 'Only pages I add or highlight'),
      check('followLinks', 'Also add pages I open from a tracked page (for example an arXiv paper linked from a post)'),
      el('div', { class: 'meta' }, 'Any page you highlight is always added.')),
    el('section', {},
      el('h3', {}, 'On the page'),
      check('toolbar', 'Show the color toolbar when I select text'),
      check('linkBadges', 'Mark links I have opened (◐ reading, ✓ done, ⏲ later)')),
    el('section', {},
      el('h3', {}, 'Shortcuts'),
      el('div', {}, el('kbd', {}, 'Alt+Shift+H'), ' highlight the selection'),
      el('div', {}, el('kbd', {}, 'Alt+Shift+R'), ' open this panel'),
      el('div', { class: 'meta' }, 'Change them at edge://extensions/shortcuts')),
    el('section', {},
      el('h3', {}, 'Your data'),
      el('div', { class: 'meta', style: 'margin-bottom:6px' }, 'Everything is stored only in this browser. Export a backup now and then.'),
      el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: async () => {
          const all = await chrome.storage.local.get(null);
          download(`research-reader-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(all, null, 1), 'application/json');
        } }, '⬇ Export backup'),
        el('button', { class: 'btn', onclick: () => fileInput.click() }, '⬆ Import backup'),
        fileInput = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none', onchange: async (e) => {
          const f = e.target.files[0];
          if (!f) return;
          try {
            const parsed = JSON.parse(await f.text());
            const replace = confirm('Replace all current data with this backup?\n\nOK = replace everything\nCancel = merge it into what you have');
            const r = await bg('importData', { data: parsed, mode: replace ? 'replace' : 'merge' });
            alert(r && r.ok ? 'Backup imported.' : 'Import failed: ' + (r && r.error));
          } catch (err) { alert('That file is not a valid backup.'); }
          e.target.value = '';
        } })),
      el('div', { style: 'margin-top:10px' },
        el('button', { class: 'btn danger', onclick: async () => {
          if (!confirm('Delete ALL highlights, trail, and queue? This cannot be undone.')) return;
          if (!confirm('Really delete everything? Consider exporting a backup first.')) return;
          await bg('clearAll');
        } }, 'Delete everything')))
  );
}

// ---------- rendering ----------
const VIEWS = { page: viewPage, trail: viewTrail, queue: viewQueue, highlights: viewHighlights, settings: viewSettings };

function render(force) {
  const ae = document.activeElement;
  // Don't re-render under someone typing a note (storage updates would reset the textarea).
  if (!force && ae && ae.tagName === 'TEXTAREA' && $view.contains(ae)) { dirty = true; return; }
  const key = ae && ae.dataset ? ae.dataset.focusKey : null;
  const selS = key ? ae.selectionStart : null;
  const selE = key ? ae.selectionEnd : null;
  const scroll = window.scrollY;

  $tabs.forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const qc = queue().filter((x) => statusOf(x.url) !== 'done').length;
  document.getElementById('queueCount').textContent = qc ? String(qc) : '';

  $view.replaceChildren((VIEWS[view] || viewPage)());

  if (key) {
    const n = $view.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
    if (n) { n.focus(); try { n.setSelectionRange(selS, selE); } catch (_) {} }
  }
  window.scrollTo(0, scroll);
}

let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => render(false), 80);
}

document.addEventListener('focusout', (e) => {
  if (dirty && e.target.tagName === 'TEXTAREA') { dirty = false; setTimeout(() => render(false), 0); }
});

$tabs.forEach((b) => b.addEventListener('click', () => {
  view = b.dataset.view;
  localStorage.setItem('rrView', view);
  window.scrollTo(0, 0);
  render(true);
  if (view === 'page' && (links == null || linksFor !== (tab && tab.url))) fetchLinks();
}));

// ---------- current tab ----------
async function fetchLinks() {
  if (!tab || !isWeb(tab.href)) { links = []; linksFor = tab && tab.url; contentOk = false; render(false); return; }
  const forUrl = tab.url;
  let r = await tabMessage({ type: 'getLinks' });
  if (!r) {
    const inj = await bg('ensureContent', { tabId: tab.id });
    if (inj && inj.ok) r = await tabMessage({ type: 'getLinks' });
  }
  if (!tab || tab.url !== forUrl) return;
  contentOk = !!r;
  links = r ? r.links : [];
  linksFor = forUrl;
  const o = await tabMessage({ type: 'getOrphans' });
  orphans = new Set((o && o.orphans) || []);
  render(false);
}

let tabTimer = null;
async function refreshTab() {
  const [t] = await chrome.tabs.query({ active: true, windowId: myWindowId });
  const next = t ? { id: t.id, url: normalizeUrl(t.url || ''), href: (t.url || '').split('#')[0], title: t.title || t.url || '' } : null;
  const changed = !tab || !next || tab.id !== next.id || tab.url !== next.url;
  tab = next;
  if (changed) { links = null; contentOk = null; orphans = new Set(); editingNote = null; }
  render(false);
  if (changed && view === 'page') fetchLinks();
}
function scheduleTabRefresh(delay = 150) {
  clearTimeout(tabTimer);
  tabTimer = setTimeout(refreshTab, delay);
}

chrome.tabs.onActivated.addListener((info) => { if (info.windowId === myWindowId) scheduleTabRefresh(); });
chrome.tabs.onUpdated.addListener((id, info) => {
  if (!tab || id !== tab.id) return;
  if (info.url) scheduleTabRefresh();
  else if (info.status === 'complete') { scheduleTabRefresh(); setTimeout(() => { if (view === 'page') fetchLinks(); }, 1200); }
  else if (info.title) scheduleTabRefresh(300);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [k, c] of Object.entries(changes)) {
    if (c.newValue === undefined) delete data[k]; else data[k] = c.newValue;
  }
  if (tab && changes['hl:' + tab.url]) {
    setTimeout(async () => {
      const o = await tabMessage({ type: 'getOrphans' });
      orphans = new Set((o && o.orphans) || []);
      scheduleRender();
    }, 300);
  }
  scheduleRender();
});

(async function init() {
  const w = await chrome.windows.getCurrent();
  myWindowId = w.id;
  data = await chrome.storage.local.get(null);
  await refreshTab(); // also loads this page's links
})();
