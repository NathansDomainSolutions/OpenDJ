// The library: a sidebar of views (the whole collection, Prep, Suggested, playlists, smart
// playlists, play history, duplicates, missing files), a table that only draws the rows in
// view (so 50,000 tracks scroll like 50), search with a little language (library-rules.js),
// headphone preview, a track editor, and the marks for what mixes with the deck on air.
import { keyName, camelot, wheel, hasKey } from '../key.js';
import { keyFromChroma, KEY_VERSION, KEY_CHROMA_VERSIONS } from '../analysis.js';
import { mixFit } from '../match.js';
import { parseQuery, matchesQuery, smartFilter, findDuplicates, SMART_FIELDS, SMART_OPS } from '../library-rules.js';
import { parseKeyText } from '../key-text.js';
import { api, $, $$, mixer, DECKS, activeDecks, state, escapeHtml, fmtTime, toast, shortLicense, keyLabel, leadDeck, heardKey, store, cleanErr, saveTrack } from './core.js';
import { loadToDeck, prepareInBackground, decodeForPreview } from './load.js';
import { popMenu } from './menu.js';
import { onAirEvents } from './onair.js';
import { suggestFor } from './suggest.js';

const ROW_H = 31; // px; measured from a real row after the first draw
const OVERSCAN = 12;

const view = { kind: 'all', id: null, name: 'Collection' };
let playlists = [];
let sessions = [];
let viewIds = null; // track ids of the current list view, in its own order (null: the whole collection)
let viewRows = []; // the rows of the current view after search and sort
let rowH = ROW_H;
let ghosts = new Map(); // history rows whose track has since left the library

export async function refreshLibrary() {
  state.tracks = await api.library.list();
  state.byId = new Map(state.tracks.map((t) => [t.id, t]));
  state.stemsReady = new Set(await api.stems.readyIds().catch(() => []));
  await refreshSide();
  await loadView();
  rekeyFromChroma();
}

/** The library's AI cell for a track: ✓ when its AI stems are done, the progress while they're being made. */
export function aiCell(id) {
  const job = state.stemJobs.get(id);
  if (job) return { text: job.total ? `${Math.round((100 * job.done) / job.total)}%` : '…', cls: 'busy', tip: 'AI stems being made' };
  if (state.stemsReady.has(id)) return { text: '✓', cls: 'done', tip: 'AI stems done' };
  return { text: '', cls: '', tip: 'No AI stems yet: made when the track is loaded on a deck' };
}

/** Update one track's AI cell in place (progress ticks shouldn't re-render the whole table). */
export function renderAiCell(id) {
  const td = document.querySelector(`#libBody tr[data-id="${CSS.escape(id)}"] .c-ai`);
  if (!td) return;
  const c = aiCell(id);
  td.textContent = c.text;
  td.className = `c-ai ${c.cls}`;
  td.title = c.tip;
}

/**
 * Keys found by a detector whose chroma is still good are scored again straight from the stored
 * chroma: no audio to decode, so the whole library gets the better keys at once.
 */
let rekeying = false;
async function rekeyFromChroma() {
  if (rekeying) return;
  // The list leaves the chroma out (it's heavy): each track is fetched whole.
  const old = state.tracks.filter((t) => KEY_CHROMA_VERSIONS.includes(t.keyVersion));
  if (!old.length) return;
  rekeying = true;
  try {
    let changed = 0;
    for (const t of old) {
      const full = await api.library.get(t.id);
      if (!Array.isArray(full?.chroma) || full.chroma.length !== 12) continue; // found again from the audio on load
      const k = keyFromChroma(full.chroma, full.tuning || 0);
      const key = k ? k.key : -1;
      if (key !== t.key) changed++;
      await saveTrack(t, { key, keyVersion: KEY_VERSION });
    }
    if (changed) renderLibrary();
  } finally {
    rekeying = false;
  }
}

// ---------------------------------------------------------------- matching

/**
 * What the library is matched against: the deck on air, or (while nothing plays) the first
 * loaded deck. Returns { deck, bpm, key } as heard, or null.
 */
function matchRef() {
  const deck = leadDeck() || activeDecks().map((n) => mixer.decks[n]).find((d) => d.track);
  if (!deck) return null;
  const ref = { deck, bpm: deck.effectiveBpm, key: heardKey(deck) };
  return ref.bpm || hasKey(ref.key) ? ref : null;
}

// Column sorts: the value a track sorts by (null = unknown, always last).
const SORT_KEYS = {
  title: (t) => (t.title || '').toLowerCase() || null,
  artist: (t) => (t.artist || '').toLowerCase() || null,
  bpm: (t) => t.bpm || null,
  key: (t) => {
    const w = wheel(t.key); // round the Camelot wheel: 1A, 1B, 2A …
    return w ? 2 * w.n + (w.minor ? 0 : 1) : null;
  },
  duration: (t) => t.duration || null,
  rating: (t) => t.rating || null,
  genre: (t) => (t.genre || '').toLowerCase() || null,
  plays: (t) => t.plays || null,
};

function sortRows(rows, fits) {
  const { by, dir } = state.sort || {};
  if (by === 'match') return fits.size ? [...rows].sort((a, b) => (fits.get(b)?.score ?? -1) - (fits.get(a)?.score ?? -1)) : rows;
  const value = SORT_KEYS[by];
  if (!value) return rows; // the list's own order
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x == null || y == null) return (x == null) - (y == null);
    return dir * (x < y ? -1 : x > y ? 1 : 0);
  });
}

const KEY_FIT = { same: 'In key with', relative: 'Relative key of', adjacent: 'One step round the wheel from' };

// ---------------------------------------------------------------- views

/** The tracks the current view holds, before search and sort. */
function viewTracks() {
  if (view.kind === 'all') return state.tracks;
  if (view.kind === 'smart') return smartFilter(state.tracks, playlists.find((p) => p.id === view.id)?.rules);
  if (view.kind === 'dups') return findDuplicates(state.tracks).flat();
  if (view.kind === 'missing') return state.tracks.filter((t) => t.missing);
  if (view.kind === 'suggest') return state.suggested || [];
  return (viewIds || []).map((id) => state.byId.get(id) || ghosts.get(id)).filter(Boolean);
}

async function loadView() {
  ghosts = new Map();
  viewIds = null;
  if (view.kind === 'playlist' || view.kind === 'prep') viewIds = await api.playlists.tracks(view.id);
  else if (view.kind === 'history') {
    const plays = await api.history.plays(view.id);
    viewIds = plays.map((p, i) => {
      if (p.trackId && state.byId.has(p.trackId)) return p.trackId;
      const id = `gone-${i}`;
      ghosts.set(id, { id, title: p.title || 'A track no longer in the library', artist: p.artist || '', bpm: p.bpm, key: p.key, missing: true, ghost: true });
      return id;
    });
    state.historyPlays = plays;
  } else if (view.kind === 'suggest') state.suggested = suggestFor(state.tracks);
  renderHead();
  renderLibrary();
}

function setView(v) {
  Object.assign(view, { kind: v.kind, id: v.id ?? null, name: v.name });
  store.set('libView', JSON.stringify({ kind: view.kind, id: view.id, name: view.name }));
  $('#libScroll').scrollTop = 0;
  renderSide();
  loadView();
}

/** A list's own order is a sort too: dragging rows to reorder only makes sense in it. */
const ordered = () => view.kind === 'playlist' || view.kind === 'prep';

function renderHead() {
  const head = $('#libHead');
  const bits = [`<b>${escapeHtml(view.name)}</b>`];
  if (view.kind === 'history') {
    const s = sessions.find((x) => x.id === view.id);
    if (s) bits.push(`<span class="muted small">${escapeHtml(new Date(s.started_at).toLocaleString())}</span>`);
    bits.push('<button class="mini" data-head="review" title="How the set went: tempo, key and energy over the night, and how each transition sat">Review set</button>');
    bits.push('<button class="mini" data-head="m3u">Export M3U</button>');
  } else if (view.kind === 'smart') bits.push('<button class="mini" data-head="rules">Edit rules</button>');
  else if (view.kind === 'dups') bits.push('<span class="muted small">Same artist and title, lengths within 2 s. Remove the ones you don’t want with ✕.</span>');
  else if (view.kind === 'missing') bits.push('<button class="mini" data-head="relocate">Find moved files…</button>');
  else if (view.kind === 'suggest') bits.push('<span class="muted small">What could come next after the deck on air: tempo, key, energy, and not played tonight.</span><button class="mini" data-head="refresh">Refresh</button>');
  if (ordered()) bits.push('<span class="muted small">Drag rows to reorder.</span>');
  head.innerHTML = bits.join(' ');
  head.hidden = view.kind === 'all';
}

// ---------------------------------------------------------------- the table

export function renderLibrary() {
  const tests = parseQuery(state.filter);
  const base = viewTracks();
  const found = tests.length ? base.filter((t) => matchesQuery(t, tests)) : base;
  // How each track would mix with the deck on air (tempo and key), for the marks and the Match order.
  const ref = matchRef();
  const fits = new Map();
  if (ref) for (const t of found) if (t.id !== ref.deck.track.id && !t.ghost) fits.set(t, mixFit(t, ref));
  state.libRef = ref;
  state.libFits = fits;
  viewRows = sortRows(found, fits);

  $('#libCount').textContent = state.tracks.length;
  $('#libEmpty').hidden = state.tracks.length > 0;
  for (const th of $$('.lib th[data-sort]')) {
    const mine = state.sort?.by === th.dataset.sort;
    th.setAttribute('aria-sort', !mine ? 'none' : state.sort.dir > 0 ? 'ascending' : 'descending');
  }
  const match = $('#libMatch');
  match.classList.toggle('on', state.sort?.by === 'match');
  match.setAttribute('aria-pressed', String(state.sort?.by === 'match'));
  match.title = ref
    ? `Put the tracks that mix best with deck ${ref.deck.name} first: closest tempo, then a key that fits (${ref.bpm ? `${ref.bpm.toFixed(1)} BPM` : 'no BPM'}${hasKey(ref.key) ? `, ${camelot(ref.key)}` : ''}).`
    : 'Put the tracks that mix best with the deck on air first. Load a track to use it.';
  drawRows(true);
}

/** Draw the rows in view (and a few either side); the padding stands in for the rest. */
function drawRows(force = false) {
  const scroll = $('#libScroll');
  const total = viewRows.length;
  const first = Math.max(0, Math.floor(scroll.scrollTop / rowH) - OVERSCAN);
  const count = Math.ceil((scroll.clientHeight || 600) / rowH) + OVERSCAN * 2;
  const last = Math.min(total, first + count);
  const key = `${first}|${last}`;
  if (!force && key === drawRows.key) return;
  drawRows.key = key;
  const pad = $('#libPad');
  pad.style.paddingTop = `${first * rowH}px`;
  pad.style.paddingBottom = `${Math.max(0, (total - last) * rowH)}px`;
  $('#libBody').innerHTML = viewRows.slice(first, last).map(rowHtml).join('');
  const r = $('#libBody tr');
  if (r && r.offsetHeight && Math.abs(r.offsetHeight - rowH) > 0.5) {
    rowH = r.offsetHeight; // fonts and themes decide the real height: draw again with it
    drawRows(true);
  }
}

const loadedOn = (t) => activeDecks().filter((n) => mixer.decks[n].track?.id === t.id).map((n) => `on-${n.toLowerCase()}`);
const stars = (n) => (n ? '★'.repeat(n) + '<span class="dim">' + '★'.repeat(5 - n) + '</span>' : '<span class="dim">★★★★★</span>');

function rowHtml(t) {
  const ref = state.libRef;
  const on = ref && `deck ${ref.deck.name}`;
  const web = t.source?.kind === 'web';
  const src = t.ghost
    ? '<span class="src local">Removed</span>'
    : web
      ? `<span class="src cc" title="${escapeHtml(t.source.license || '')}">${escapeHtml(shortLicense(t.source.license))} · ${escapeHtml(t.source.extractor || 'web')}</span>`
      : '<span class="src local">Local file</span>';
  const cls = [t.missing ? 'missing' : '', ...loadedOn(t)].join(' ');
  const fit = state.libFits.get(t);
  const pct = fit?.rate ? (fit.rate - 1) * 100 : 0;
  const tempoTip = fit?.rate ? `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}% to match ${on}${fit.k === 1 ? '' : fit.k === 2 ? ' (double time)' : ' (half time)'}` : '';
  const keyTip = fit?.key ? `${KEY_FIT[fit.key]} ${on} (${camelot(ref.key)})` : keyName(t.key);
  const why = view.kind === 'suggest' && t.suggestWhy ? ` title="${escapeHtml(t.suggestWhy)}"` : '';
  const act = t.ghost
    ? ''
    : `<button class="row-act" data-act="preview" title="Preview in the headphones">▷</button>` +
      `<button class="row-act" data-act="menu" title="More: add to a playlist, edit, write tags, show the file…">⋯</button>` +
      (ordered() ? '<button class="row-act" data-act="unlist" title="Take out of this list">−</button>' : '<button class="row-act" data-act="remove" title="Remove from library">✕</button>');
  return `<tr draggable="${!t.ghost}" data-id="${escapeHtml(t.id)}" class="${cls}"${why}>
    <td>${t.ghost ? '' : DECKS.map((n) => `<button class="load-btn ${n.toLowerCase()}" data-load="${n}" title="Load to deck ${n} (Shift: even if it's on air)">${n}</button>`).join('')}</td>
    <td title="${escapeHtml(t.title)}"><span class="lib-thumb">${trackThumb(t) ? `<img src="${escapeHtml(trackThumb(t))}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}</span>${t.color ? `<i class="row-color" style="background:${escapeHtml(t.color)}"></i>` : ''}${escapeHtml(t.title)}</td>
    <td title="${escapeHtml(t.artist)}">${escapeHtml(t.artist)}</td>
    <td class="num${fit?.near ? ' fit' : ''}" title="${escapeHtml(tempoTip)}">${t.bpm ? Number(t.bpm).toFixed(1) : ''}</td>
    <td class="c-key${fit?.key ? ` fit fit-${fit.key}` : ''}" title="${escapeHtml(keyTip)}">${escapeHtml(camelot(t.key))} <span class="dim">${escapeHtml(keyName(t.key))}</span></td>
    <td class="num">${fmtTime(t.duration)}</td>
    ${((c) => `<td class="c-ai ${c.cls}" title="${c.tip}">${c.text}</td>`)(aiCell(t.id))}
    <td class="c-rate" data-rate>${t.ghost ? '' : stars(t.rating || 0)}</td>
    <td class="c-genre" title="${escapeHtml(t.genre || '')}">${escapeHtml(t.genre || '')}</td>
    <td class="num c-plays">${t.plays || ''}</td>
    <td class="c-src">${src}</td>
    <td class="c-act">${act}</td>
  </tr>`;
}

/**
 * Re-render once before the next frame, however often it's asked for in between: a deck load or
 * a sync changes several things at once, and each full render filters and sorts the whole
 * library. Skipped while the library is hidden (showing the tab renders it).
 */
let queued = 0;
export function renderLibraryQueued() {
  if (queued || !$('.panel[data-panel="library"]').classList.contains('on')) return;
  queued = requestAnimationFrame(() => {
    queued = 0;
    renderLibrary();
  });
}

/** Re-render shortly (tempo, key and crossfader moves change what matches); skipped while the library is hidden. */
let soon = 0;
export function renderLibrarySoon() {
  if (soon || !$('.panel[data-panel="library"]').classList.contains('on')) return;
  soon = setTimeout(() => {
    soon = 0;
    renderLibrary();
  }, 300);
}

/** Sort by a column (click again to reverse, a third time for the list's own order) or by match. */
function setSort(by) {
  const cur = state.sort;
  if (by === 'match') state.sort = cur?.by === 'match' ? null : { by, dir: -1 };
  else state.sort = cur?.by !== by ? { by, dir: by === 'rating' || by === 'plays' ? -1 : 1 } : cur.dir !== (by === 'rating' || by === 'plays' ? -1 : 1) ? null : { by, dir: -cur.dir };
  store.set('libSort', state.sort ? `${state.sort.by}:${state.sort.dir}` : '');
  renderLibrary();
}

/** A web track's thumbnail: the one saved at download, else YouTube's standard one for the video. Not in Live mode (no network). */
function trackThumb(t) {
  const s = t.source || {};
  if (s.kind !== 'web' || document.body.classList.contains('live-mode')) return null;
  if (s.thumbnail) return s.thumbnail;
  return /youtube/i.test(s.extractor || '') && /^[\w-]{6,}$/.test(s.id || '') ? `https://i.ytimg.com/vi/${s.id}/mqdefault.jpg` : null;
}

// ---------------------------------------------------------------- the sidebar

async function refreshSide() {
  [playlists, sessions] = await Promise.all([api.playlists.list(), api.history.sessions()]);
  renderSide();
}

function renderSide() {
  const item = (kind, id, name, count, extra = '') =>
    `<button class="side-item${view.kind === kind && (view.id ?? null) === (id ?? null) ? ' on' : ''}" data-kind="${kind}" data-id="${escapeHtml(id ?? '')}" data-name="${escapeHtml(name)}"${extra}><span class="si-name">${escapeHtml(name)}</span>${count != null ? `<span class="count">${count}</span>` : ''}</button>`;
  const prep = playlists.find((p) => p.kind === 'prep');
  const lists = playlists.filter((p) => p.kind === 'playlist');
  const smart = playlists.filter((p) => p.kind === 'smart');
  const dups = findDuplicates(state.tracks).length;
  const missing = state.tracks.filter((t) => t.missing).length;
  const html = [
    item('all', null, 'Collection', state.tracks.length),
    prep ? item('prep', prep.id, 'Prep', prep.count, ' title="Your list for the next gig. ⋯ → Add to Prep, or drag tracks here."') : '',
    item('suggest', null, 'Suggested', null, ' title="What could come next after the deck on air"'),
    `<div class="side-head">Playlists <button class="side-add" data-add="playlist" title="New playlist">+</button></div>`,
    ...lists.map((p) => item('playlist', p.id, p.name, p.count)),
    `<div class="side-head">Smart playlists <button class="side-add" data-add="smart" title="New smart playlist: rules decide what's in it">+</button></div>`,
    ...smart.map((p) => item('smart', p.id, p.name, null)),
    sessions.length ? '<div class="side-head">History</div>' : '',
    ...sessions.slice(0, 40).map((s) => item('history', s.id, s.name || sessionName(s), s.plays)),
    '<div class="side-head">Tidy up</div>',
    item('dups', null, 'Duplicates', dups),
    missing ? item('missing', null, 'Missing files', missing) : '',
  ];
  $('#libSide').innerHTML = html.join('');
}

function sessionName(s) {
  const d = new Date(s.started_at);
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function setupSide() {
  const side = $('#libSide');
  side.addEventListener('click', async (e) => {
    const add = e.target.closest('[data-add]');
    if (add) return add.dataset.add === 'smart' ? editSmart(null) : newPlaylist();
    const b = e.target.closest('.side-item');
    if (b) setView({ kind: b.dataset.kind, id: b.dataset.id || null, name: b.dataset.name });
  });
  side.addEventListener('contextmenu', (e) => {
    const b = e.target.closest('.side-item');
    if (!b) return;
    e.preventDefault();
    const { kind, id, name } = b.dataset;
    const items = [];
    if (kind === 'playlist' || kind === 'smart' || kind === 'history') {
      items.push({ input: true, value: name, placeholder: 'Rename (Enter)', onEnter: async (v) => {
        if (!v.trim()) return;
        await (kind === 'history' ? api.history.rename(id, v.trim()) : api.playlists.rename(id, v.trim()));
        if (view.id === id) view.name = v.trim();
        refreshSide();
        renderHead();
      } });
    }
    if (kind === 'smart') items.push({ label: 'Edit rules…', onClick: () => editSmart(playlists.find((p) => p.id === id)) });
    if (kind !== 'all' && kind !== 'dups' && kind !== 'missing' && kind !== 'suggest') {
      items.push({ label: 'Export as M3U…', onClick: () => exportM3u(kind, id, name) });
    }
    if (kind === 'playlist' || kind === 'prep') items.push({ label: 'Export for Rekordbox…', onClick: () => exportRekordbox([id]) });
    if (kind === 'history') items.push({ label: 'Review set…', onClick: () => openReview(id) });
    if (kind === 'playlist' || kind === 'smart' || kind === 'history') {
      items.push({ separator: true }, { label: kind === 'history' ? 'Delete this history' : 'Delete', onClick: async () => {
        if (!confirm(`Delete “${name}”? The tracks stay in your library.`)) return;
        await (kind === 'history' ? api.history.remove(id) : api.playlists.remove(id));
        if (view.id === id) setView({ kind: 'all', name: 'Collection' });
        refreshSide();
      } });
    }
    if (items.length) popMenu({ x: e.clientX, y: e.clientY }, items);
  });
  // Drag tracks onto a playlist (or Prep) to add them.
  side.addEventListener('dragover', (e) => {
    const b = e.target.closest('.side-item[data-kind="playlist"], .side-item[data-kind="prep"]');
    if (b && e.dataTransfer.types.includes('text/x-cdj-track')) {
      e.preventDefault();
      b.classList.add('drop');
    }
  });
  side.addEventListener('dragleave', (e) => e.target.closest('.side-item')?.classList.remove('drop'));
  side.addEventListener('drop', async (e) => {
    const b = e.target.closest('.side-item[data-kind="playlist"], .side-item[data-kind="prep"]');
    if (!b) return;
    e.preventDefault();
    b.classList.remove('drop');
    const ids = (e.dataTransfer.getData('text/x-cdj-tracks') || e.dataTransfer.getData('text/x-cdj-track')).split(',').filter(Boolean);
    const n = await api.playlists.add(b.dataset.id, ids);
    toast(n ? `Added to ${b.dataset.name}.` : `Already in ${b.dataset.name}.`);
    refreshSide();
    if (view.id === b.dataset.id) loadView();
  });
}

async function newPlaylist(trackIds = []) {
  const n = playlists.filter((p) => p.kind === 'playlist').length + 1;
  const id = await api.playlists.create({ name: `Playlist ${n}`, trackIds });
  await refreshSide();
  setView({ kind: 'playlist', id, name: `Playlist ${n}` });
  toast('New playlist — right-click it in the sidebar to rename it.');
  return id;
}

// ---------------------------------------------------------------- smart playlist rules

function editSmart(p) {
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg smart-dlg';
  const spec = p?.rules ? structuredClone(p.rules) : { match: 'all', rules: [{ field: 'bpm', op: 'between', value: [120, 128] }] };
  const render = () => {
    dlg.innerHTML = `<h2>${p ? 'Edit smart playlist' : 'New smart playlist'}</h2>
      <div class="set-grid"><label>Name</label><input class="field" data-f="name" value="${escapeHtml(p?.name || 'Smart playlist')}" /></div>
      <p class="small">Tracks that match <select class="field small" data-f="match"><option value="all"${spec.match !== 'any' ? ' selected' : ''}>all</option><option value="any"${spec.match === 'any' ? ' selected' : ''}>any</option></select> of these:</p>
      <div class="rules">${spec.rules.map((r, i) => ruleHtml(r, i)).join('')}</div>
      <button class="btn ghost" data-f="addRule">+ Rule</button>
      <p class="muted small" data-f="count"></p>
      <form method="dialog" class="dlg-actions"><button class="btn primary" value="save">Save</button><button class="btn" value="cancel">Cancel</button></form>`;
    count();
  };
  const ruleHtml = (r, i) => {
    const f = SMART_FIELDS[r.field];
    const val = Array.isArray(r.value) ? r.value : [r.value, ''];
    const input = (v, j) => `<input class="field small" data-r="${i}" data-v="${j}" value="${escapeHtml(v ?? '')}" placeholder="${f.kind === 'key' ? '8A or Am' : ''}" />`;
    return `<div class="rule">
      <select class="field small" data-r="${i}" data-k="field">${Object.entries(SMART_FIELDS).map(([k, x]) => `<option value="${k}"${k === r.field ? ' selected' : ''}>${escapeHtml(x.label)}</option>`).join('')}</select>
      <select class="field small" data-r="${i}" data-k="op">${f.ops.map((o) => `<option value="${o}"${o === r.op ? ' selected' : ''}>${SMART_OPS[o]}</option>`).join('')}</select>
      ${input(val[0], 0)}${r.op === 'between' ? ` and ${input(val[1], 1)}` : ''}
      <button class="row-act" data-del="${i}" title="Remove this rule">✕</button></div>`;
  };
  const count = () => {
    const n = smartFilter(state.tracks, spec).length;
    const c = dlg.querySelector('[data-f="count"]');
    if (c) c.textContent = `${n} track${n === 1 ? '' : 's'} match right now.`;
  };
  dlg.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.f === 'match') spec.match = el.value;
    if (el.dataset.k) {
      const r = spec.rules[+el.dataset.r];
      r[el.dataset.k] = el.value;
      if (el.dataset.k === 'field') r.op = SMART_FIELDS[r.field].ops[0];
      if (r.op === 'between' && !Array.isArray(r.value)) r.value = [r.value, r.value];
      if (r.op !== 'between' && Array.isArray(r.value)) r.value = r.value[0];
      render();
    }
  });
  dlg.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.v == null) return;
    const r = spec.rules[+el.dataset.r];
    const kind = SMART_FIELDS[r.field].kind;
    const v = kind === 'number' ? Number(el.value) : kind === 'key' ? (parseKeyText(el.value) ?? el.value) : el.value;
    if (r.op === 'between') r.value[+el.dataset.v] = v;
    else r.value = v;
    count();
  });
  dlg.addEventListener('keydown', (e) => e.stopPropagation()); // typing here isn't deck shortcuts
  dlg.addEventListener('click', (e) => {
    if (e.target.dataset.f === 'addRule') {
      spec.rules.push({ field: 'genre', op: 'contains', value: '' });
      render();
    } else if (e.target.dataset.del != null) {
      spec.rules.splice(+e.target.dataset.del, 1);
      render();
    }
  });
  dlg.addEventListener('close', async () => {
    const name = dlg.querySelector('[data-f="name"]')?.value.trim() || 'Smart playlist';
    dlg.remove();
    if (dlg.returnValue !== 'save') return;
    let id = p?.id;
    if (id) {
      await api.playlists.rename(id, name);
      await api.playlists.setRules(id, spec);
    } else id = await api.playlists.create({ name, kind: 'smart', rules: spec });
    await refreshSide();
    setView({ kind: 'smart', id, name });
  });
  render();
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- the track editor

function editTrack(t) {
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg track-dlg';
  const fields = [['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['genre', 'Genre'], ['year', 'Year'], ['comment', 'Comment']];
  const writable = /\.(mp3|flac)$/i.test(t.file || '');
  dlg.innerHTML = `<h2>Track</h2>
    <div class="set-grid">${fields.map(([k, label]) => `<label>${label}</label><input class="field" data-k="${k}" value="${escapeHtml(t[k] ?? '')}" />`).join('')}
      <label>Rating</label><div class="stars" data-k="rating">${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-star="${n}" class="${(t.rating || 0) >= n ? 'on' : ''}">★</button>`).join('')}</div>
      <label>Colour</label><div class="colors">${['', '#ff5c6c', '#ff9f43', '#ffd24d', '#42d392', '#2ec5ff', '#8b7bff', '#ff6bd6'].map((c) => `<button type="button" data-color="${c}" class="pm-swatch${(t.color || '') === c ? ' on' : ''}" style="background:${c || 'transparent'}" title="${c ? c : 'None'}"></button>`).join('')}</div>
      <label>File</label><span class="muted small file-path" title="${escapeHtml(t.file || '')}">${escapeHtml(t.file || '')}</span>
      <label>Analysis</label><span class="muted small">${t.bpm ? `${Number(t.bpm).toFixed(2)} BPM` : 'no tempo yet'}${hasKey(t.key) ? ` · ${keyLabel(t.key)}` : ''}${t.lufs != null ? ` · ${t.lufs} LUFS` : ''}${t.energy ? ` · energy ${t.energy}/10` : ''}${t.plays ? ` · played ${t.plays}×` : ''}</span>
    </div>
    <form method="dialog" class="dlg-actions">
      <button class="btn primary" value="save">Save</button>
      ${writable ? '<button class="btn" value="write" title="Save, and write title, artist, album, genre, year, BPM, key, comment and rating into the file itself, for other DJ software to read">Save + write to file</button>' : ''}
      <button class="btn" value="cancel">Cancel</button>
    </form>`;
  let rating = t.rating || 0;
  let color = t.color || '';
  dlg.addEventListener('click', (e) => {
    const s = e.target.closest('[data-star]');
    if (s) {
      rating = +s.dataset.star === rating ? 0 : +s.dataset.star;
      dlg.querySelectorAll('[data-star]').forEach((b) => b.classList.toggle('on', +b.dataset.star <= rating));
    }
    const c = e.target.closest('[data-color]');
    if (c) {
      color = c.dataset.color;
      dlg.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b === c));
    }
  });
  dlg.addEventListener('keydown', (e) => e.stopPropagation());
  dlg.addEventListener('close', async () => {
    dlg.remove();
    if (dlg.returnValue !== 'save' && dlg.returnValue !== 'write') return;
    const patch = { rating, color: color || null };
    for (const [k] of fields) {
      const v = dlg.querySelector(`[data-k="${k}"]`).value.trim();
      patch[k] = k === 'year' ? parseInt(v, 10) || null : v;
    }
    await saveTrack(t, patch);
    for (const n of DECKS) if (mixer.decks[n].track?.id === t.id) Object.assign(mixer.decks[n].track, patch);
    renderLibrary();
    if (dlg.returnValue === 'write') {
      try {
        await api.library.writeTags(t.id);
        toast('Saved, and written into the file.');
      } catch (err) {
        toast(`Saved here, but the file couldn’t be written: ${cleanErr(err)}`, 'error');
      }
    }
  });
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- preview in the headphones

// The track is decoded and played through the mixer's cue bus, so it's heard where the
// headphones are and nowhere else.
const preview = { buffer: null, src: null, gain: null, id: null, timer: null, offset: 0, started: 0, request: null };

async function startPreview(t) {
  stopPreview();
  const phones = mixer.phonesRoute.mode !== 'off';
  if (!phones && DECKS.some((n) => mixer.decks[n].playing)) {
    return toast('Set up headphones (⚙ Settings → Headphones) to preview while a deck plays — it would go out to the room.', 'error');
  }
  const request = Symbol();
  preview.request = request;
  preview.id = t.id;
  $('#previewBar').hidden = false;
  $('#previewTitle').textContent = `${t.artist ? `${t.artist} – ` : ''}${t.title}`;
  $('#previewWhere').textContent = 'loading…';
  try {
    await mixer.resume();
    const buffer = await decodeForPreview(await api.library.audioUrl(t.id), () => preview.request === request);
    if (!buffer || preview.request !== request) return;
    preview.buffer = buffer;
    preview.gain = mixer.ctx.createGain();
    preview.gain.connect(phones ? mixer.cueBus : mixer.master);
    $('#previewWhere').textContent = phones ? 'in the headphones' : 'on the speakers (nothing is playing)';
    playPreviewAt(buffer.duration * 0.33); // past the intro, where the track shows what it is
    preview.timer = setInterval(drawPreview, 200);
  } catch (err) {
    stopPreview();
    toast(`Couldn’t preview: ${cleanErr(err)}`, 'error');
  }
}

function playPreviewAt(at) {
  preview.src?.stop();
  preview.src?.disconnect();
  const s = mixer.ctx.createBufferSource();
  s.buffer = preview.buffer;
  s.connect(preview.gain);
  s.start(0, Math.max(0, Math.min(at, preview.buffer.duration - 0.05)));
  s.onended = () => preview.src === s && stopPreview();
  preview.src = s;
  preview.offset = at;
  preview.started = mixer.ctx.currentTime;
}

const previewPos = () => (preview.buffer ? Math.min(preview.buffer.duration, preview.offset + mixer.ctx.currentTime - preview.started) : 0);

function stopPreview() {
  clearInterval(preview.timer);
  const s = preview.src;
  preview.src = null;
  try {
    s?.stop();
  } catch {}
  s?.disconnect();
  preview.gain?.disconnect();
  Object.assign(preview, { buffer: null, gain: null, id: null, timer: null, request: null });
  $('#previewBar').hidden = true;
}

function drawPreview() {
  const c = $('#previewWave');
  if (!preview.buffer || !c) return;
  const w = (c.width = c.clientWidth * devicePixelRatio);
  const h = (c.height = c.clientHeight * devicePixelRatio);
  const g = c.getContext('2d');
  const f = previewPos() / preview.buffer.duration;
  g.fillStyle = 'rgba(128,128,128,0.35)';
  g.fillRect(0, h / 2 - 2, w, 4);
  g.fillStyle = getComputedStyle(c).color;
  g.fillRect(0, h / 2 - 2, w * f, 4);
  g.fillRect(w * f - 1, 0, 2, h);
  $('#previewTime').textContent = `${fmtTime(previewPos())} / ${fmtTime(preview.buffer.duration)}`;
}

// ---------------------------------------------------------------- rows: actions, dragging

function selectedIds(tr) {
  return [tr.dataset.id];
}

function rowMenu(t, anchor) {
  const prep = playlists.find((p) => p.kind === 'prep');
  const lists = playlists.filter((p) => p.kind === 'playlist');
  popMenu(anchor, [
    { heading: t.title },
    prep && { label: 'Add to Prep', onClick: async () => (await api.playlists.add(prep.id, [t.id]), toast('Added to Prep.'), refreshSide()) },
    ...lists.slice(0, 12).map((p) => ({ label: `Add to ${p.name}`, onClick: async () => (await api.playlists.add(p.id, [t.id]), toast(`Added to ${p.name}.`), refreshSide()) })),
    { label: 'Add to a new playlist', onClick: () => newPlaylist([t.id]) },
    { separator: true },
    { label: 'Edit track…', onClick: () => editTrack(t) },
    { label: 'Show the file', disabled: t.source?.kind === 'web' && !t.file, onClick: () => api.library.reveal(t.id) },
    { label: 'Preview in the headphones', onClick: () => startPreview(t) },
    t.source?.kind === 'web' && { label: 'Copy attribution', onClick: () => navigator.clipboard.writeText(attribution(t)).then(() => toast('Attribution copied.')) },
  ]);
}

async function removeTrack(id) {
  const t = state.byId.get(id);
  if (!t) return;
  if (DECKS.some((n) => mixer.decks[n].track?.id === id)) {
    return toast('That track is loaded on a deck.', 'error');
  }
  const web = t.source?.kind === 'web';
  const ok = confirm(web ? `Remove “${t.title}” and delete its downloaded audio?` : `Remove “${t.title}” from the library? (The file itself stays where it is.)`);
  if (!ok) return;
  await api.library.remove(id, { deleteFile: web });
  state.tracks = state.tracks.filter((x) => x.id !== id);
  state.byId.delete(id);
  if (viewIds) viewIds = viewIds.filter((x) => x !== id);
  renderLibrary();
  renderSide();
}

export function attribution(t) {
  const s = t.source || {};
  const by = s.uploader || t.artist || 'unknown creator';
  return `“${t.title}” by ${by} — ${s.url || ''} — ${s.license || 'license not checked'}`;
}

// ---------------------------------------------------------------- import, export, tools

async function importCollection(kind) {
  try {
    const r = await api.library.importCollection(kind);
    if (!r) return;
    await refreshLibrary();
    const name = { rekordbox: 'Rekordbox', traktor: 'Traktor', serato: 'Serato' }[kind];
    toast(`${name}: ${r.added} new track${r.added === 1 ? '' : 's'}, ${r.updated} updated with cues and grids, ${r.playlists} playlist${r.playlists === 1 ? '' : 's'}${r.missing ? ` (${r.missing} file${r.missing === 1 ? '' : 's'} not found on this computer)` : ''}.`);
  } catch (err) {
    toast(`Import failed: ${cleanErr(err)}`, 'error');
  }
}

async function exportRekordbox(playlistIds = null) {
  try {
    const r = await api.library.exportRekordbox({ playlistIds });
    if (r) toast(`Exported ${r.tracks} tracks and ${r.playlists} playlist${r.playlists === 1 ? '' : 's'}. In Rekordbox: Preferences → Advanced → Database → rekordbox xml, pick this file, then drag playlists from the xml section of the tree.`);
  } catch (err) {
    toast(`Export failed: ${cleanErr(err)}`, 'error');
  }
}

async function exportM3u(kind, id, name) {
  let ids;
  if (kind === 'smart') ids = smartFilter(state.tracks, playlists.find((p) => p.id === id)?.rules).map((t) => t.id);
  else if (kind === 'history') ids = (await api.history.plays(id)).map((p) => p.trackId).filter(Boolean);
  else ids = await api.playlists.tracks(id);
  const r = await api.library.exportM3u({ name, trackIds: ids });
  if (r) toast(`Saved ${r.tracks} tracks to ${r.file.split(/[\\/]/).pop()}.`);
}

async function addFolder() {
  const added = await api.library.importFolder();
  if (added == null) return;
  await refreshLibrary();
  toast(added.length ? `Added ${added.length} track${added.length > 1 ? 's' : ''}.` : 'Nothing new in that folder.');
}

async function watchFolders() {
  const list = await api.library.folders();
  popMenu($('#addMenu'), [
    { heading: list.length ? 'Watched folders (new files join the library)' : 'No watched folders yet' },
    ...list.map((f) => ({ label: `Stop watching ${f}`, onClick: async () => (await api.library.removeFolder(f), toast('Stopped watching that folder.')) })),
    { label: 'Watch a folder…', onClick: async () => {
      const r = await api.library.addFolder();
      if (r.added.length) await refreshLibrary();
      toast(r.added.length ? `Watching it. Added ${r.added.length} tracks.` : 'Watching it.');
    } },
  ]);
}

async function relocate() {
  const r = await api.library.relocate();
  if (!r) return;
  await refreshLibrary();
  toast(r.found ? `Found ${r.found} moved file${r.found === 1 ? '' : 's'}.${r.missing ? ` ${r.missing} still missing.` : ''}` : r.missing ? 'None of the missing files were in that folder.' : 'No files are missing.');
}

async function analyseAll() {
  const todo = state.tracks.filter((t) => !t.missing && (t.bpm == null || t.lufs === undefined || t.key == null));
  if (!todo.length) return toast('Every track is analysed.');
  toast(`Analysing ${todo.length} track${todo.length === 1 ? '' : 's'} in the background. It pauses while a deck plays.`);
  prepareInBackground(todo.map((t) => t.id), (done, total) => {
    const chip = $('#moreMenu');
    chip.textContent = done < total ? `More ▾ · ${Math.round((100 * done) / total)}%` : 'More ▾';
    if (done === total) {
      toast('Library analysed.');
      renderLibrary();
    }
  });
}

// ---------------------------------------------------------------- history from what was played

function setupHistory() {
  onAirEvents(async (e) => {
    if (e.type === 'played') {
      await api.history.addPlay({ trackId: e.track.id, deck: e.deck, at: e.at }).catch(() => null);
      const t = state.byId?.get(e.track.id);
      if (t) t.plays = (t.plays || 0) + 1;
      const fresh = !sessions.length || (await api.history.current()) !== sessions[0]?.id;
      if (fresh || view.kind === 'history') await refreshSide();
      if (view.kind === 'history' || view.kind === 'suggest') loadView();
      else renderLibrarySoon();
    } else if (e.type === 'transition') {
      api.history.addTransition({ at: e.at, secs: e.secs, beatMs: e.beatMs, worstMs: e.worstMs, keyFit: e.keyFit, clashSecs: e.clashSecs, bpm: e.bpm, from: { id: e.from.id, title: e.from.title, artist: e.from.artist }, to: { id: e.to.id, title: e.to.title, artist: e.to.artist } }).catch(() => {});
    }
  });
}

let openReview = () => {};
/** The set review lives in review.js; it hands its opener over here. */
export function setReviewOpener(fn) {
  openReview = fn;
}

// ---------------------------------------------------------------- setup

export function setupLibrary() {
  const [by, dir] = (store.get('libSort') || '').split(':');
  if (by === 'match' || by in SORT_KEYS) state.sort = { by, dir: Number(dir) < 0 ? -1 : 1 };
  try {
    const v = JSON.parse(store.get('libView') || 'null');
    if (v?.kind && ['all', 'prep', 'playlist', 'smart', 'suggest', 'dups'].includes(v.kind)) Object.assign(view, v);
  } catch {}
  state.libFits = new Map();
  $('.lib thead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th) setSort(th.dataset.sort);
  });
  $('#libMatch').addEventListener('click', () => setSort('match'));
  $('#libScroll').addEventListener('scroll', () => drawRows(), { passive: true });
  new ResizeObserver(() => drawRows(true)).observe($('#libScroll'));

  const body = $('#libBody');
  body.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.dataset.id;
    const t = state.byId.get(id);
    const load = e.target.closest('[data-load]');
    if (load) return loadToDeck(load.dataset.load, id, { force: e.shiftKey });
    if (e.target.closest('[data-rate]') && t) {
      // Click a star to rate (the same star again clears it).
      const cell = e.target.closest('[data-rate]');
      const r = cell.getBoundingClientRect();
      const n = Math.max(1, Math.min(5, Math.ceil(((e.clientX - r.left - 6) / (r.width - 12)) * 5)));
      saveTrack(t, { rating: t.rating === n ? 0 : n }).then(() => renderLibrary());
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'remove') return removeTrack(id);
    if (act === 'preview' && t) return preview.id === id ? stopPreview() : startPreview(t);
    if (act === 'menu' && t) return rowMenu(t, e.target.closest('[data-act]'));
    if (act === 'unlist') {
      api.playlists.removeTracks(view.id, [id]).then(() => (refreshSide(), loadView()));
    }
  });
  body.addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr[data-id]');
    const t = tr && state.byId.get(tr.dataset.id);
    if (!t) return;
    e.preventDefault();
    rowMenu(t, { x: e.clientX, y: e.clientY });
  });
  body.addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr || e.target.closest('button') || !state.byId.has(tr.dataset.id)) return;
    // Double-click loads onto the first deck that's stopped (A, B, then C, D).
    const target = activeDecks().find((n) => !mixer.decks[n].playing);
    if (target) loadToDeck(target, tr.dataset.id);
    else toast('Every deck is playing.', 'error');
  });
  body.addEventListener('dragstart', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    e.dataTransfer.setData('text/x-cdj-track', tr.dataset.id);
    e.dataTransfer.setData('text/x-cdj-tracks', selectedIds(tr).join(','));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  // Reorder within a playlist: drop a row on another row.
  body.addEventListener('dragover', (e) => {
    if (ordered() && !state.sort && e.dataTransfer.types.includes('text/x-cdj-track') && e.target.closest('tr[data-id]')) e.preventDefault();
  });
  body.addEventListener('drop', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    const id = e.dataTransfer.getData('text/x-cdj-track');
    if (!tr || !id || !ordered() || state.sort) return;
    e.preventDefault();
    if (!viewIds.includes(id)) await api.playlists.add(view.id, [id]);
    await api.playlists.move(view.id, id, tr.dataset.id === id ? null : tr.dataset.id);
    loadView();
  });

  const filter = $('#libFilter');
  filter.addEventListener('input', () => {
    state.filter = filter.value;
    $('#libScroll').scrollTop = 0;
    renderLibrary();
  });

  $('#libHead').addEventListener('click', (e) => {
    const a = e.target.closest('[data-head]')?.dataset.head;
    if (a === 'review') openReview(view.id);
    else if (a === 'm3u') exportM3u(view.kind, view.id, view.name);
    else if (a === 'rules') editSmart(playlists.find((p) => p.id === view.id));
    else if (a === 'relocate') relocate();
    else if (a === 'refresh') loadView();
  });

  $('#addMenu').addEventListener('click', () =>
    popMenu($('#addMenu'), [
      { label: 'Add files…', onClick: async () => {
        const added = await api.library.importDialog();
        if (added.length) {
          await refreshLibrary();
          toast(`Added ${added.length} track${added.length > 1 ? 's' : ''}.`);
        }
      } },
      { label: 'Add a folder…', onClick: addFolder },
      { label: 'Watched folders…', onClick: watchFolders },
      { separator: true },
      { heading: 'Bring your collection (cues, grids, playlists)' },
      { label: 'From Rekordbox (XML)…', onClick: () => importCollection('rekordbox') },
      { label: 'From Traktor (collection.nml)…', onClick: () => importCollection('traktor') },
      { label: 'From Serato (_Serato_ folder)…', onClick: () => importCollection('serato') },
    ]),
  );
  $('#moreMenu').addEventListener('click', () =>
    popMenu($('#moreMenu'), [
      { label: 'Export everything for Rekordbox (XML)…', title: 'Prepare here, play on club CDJs: Rekordbox reads this file and puts it on a USB stick', onClick: () => exportRekordbox(null) },
      { label: 'Analyse the whole library', title: 'Tempo, beat grid, key and loudness for every track, in the background', onClick: analyseAll },
      { label: 'Find moved files…', onClick: relocate },
      { separator: true },
      { label: 'Open download folder', onClick: () => api.library.openFolder() },
    ]),
  );
  $('#previewStop').addEventListener('click', stopPreview);
  $('#previewWave').addEventListener('click', (e) => {
    if (!preview.buffer) return;
    const r = e.currentTarget.getBoundingClientRect();
    playPreviewAt(((e.clientX - r.left) / r.width) * preview.buffer.duration);
  });

  api.library.onChanged(async ({ added, folder }) => {
    await refreshLibrary();
    toast(`${added} new track${added === 1 ? '' : 's'} from ${folder.split(/[\\/]/).pop()}.`);
  });
  api.library.onProgress(({ stage, total, done }) => {
    const chip = $('#addMenu');
    chip.textContent = stage === 'tags' && total > 50 ? `Add ▾ · ${done}/${total}` : 'Add ▾';
  });
  setupSide();
  setupHistory();
}

export async function importFiles(files) {
  const added = await api.library.importFiles(files);
  if (added.length) {
    await refreshLibrary();
    toast(`Added ${added.length} track${added.length > 1 ? 's' : ''}.`);
  } else if (files.length) {
    toast('Nothing new to add (unsupported or already in library).');
  }
  return added;
}

// Window-wide file drop.
let dragDepth = 0;
export function hideDropOverlay() {
  dragDepth = 0;
  $('#dropOverlay').hidden = true;
}
export function setupWindowDrop() {
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    dragDepth++;
    $('#dropOverlay').hidden = false;
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#dropOverlay').hidden = true;
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    hideDropOverlay();
    importFiles(e.dataTransfer.files);
  });
}
