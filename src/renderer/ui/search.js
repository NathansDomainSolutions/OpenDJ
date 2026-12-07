// Search (YouTube) and downloads through yt-dlp. One box: words search, a pasted link downloads.
import { api, $, state, escapeHtml, toast, cleanErr, jobId, openLinks } from './core.js';
import { renderLibrary } from './library.js';

function setCcStatus(text, error = false) {
  const el = $('#ccStatus');
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('error', error);
}

// Over this, a result is probably a mix rather than a single track.
const LONG_RESULT_SECONDS = 20 * 60;

// Anything that parses as a web address (with or without the https://) is a link to download.
const LINK = /^(https?:\/\/|www\.)\S+$|^[\w-]+(\.[\w-]+)+\/\S*$/i;
const asLink = (text) => (LINK.test(text) ? (/^https?:\/\//i.test(text) ? text : `https://${text}`) : null);

function fmtDuration(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(Math.floor(sec % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// One quiet line about what came back, with the details folded away, so a missing video
// can still be traced to the query, the result limit, or the app dropping it.
function renderCcInfo(s) {
  const el = $('#ccInfo');
  if (!s) {
    el.hidden = true;
    return;
  }
  const long = s.results.filter((r) => r.duration > LONG_RESULT_SECONDS).length;
  const live = s.results.filter((r) => !r.duration).length;
  el.innerHTML = `
    <details>
      <summary>
        <span><b>${s.results.length}</b> results for “${escapeHtml(s.query)}”</span>
        ${long ? `<span class="warn">${long} over 20 min</span>` : ''}
        ${live ? `<span class="warn">${live} live / no length</span>` : ''}
        ${s.dropped.length ? `<span class="warn">${s.dropped.length} hidden</span>` : ''}
        <span class="when">${(s.ms / 1000).toFixed(1)}s</span>
      </summary>
      <div class="row">${s.received} returned (limit ${s.limit}) · filter: ${escapeHtml(s.filter)} · <a class="open" data-url="${escapeHtml(s.url)}">open on YouTube to compare</a></div>
      ${s.dropped.map((d) => `<div class="row warn">Hidden: ${escapeHtml(d.title || d.id)} — ${escapeHtml(d.reason)}</div>`).join('')}
    </details>`;
  el.hidden = false;
}

function renderCcResults() {
  $('#ccResults').innerHTML = state.results
    .map((r) => `
      <div class="cc-item" data-vid="${escapeHtml(r.id)}">
        <div class="thumb-wrap">
          ${r.thumbnail ? `<img src="${escapeHtml(r.thumbnail)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : '<div class="thumb"></div>'}
          ${r.duration ? `<span class="dur ${r.duration > LONG_RESULT_SECONDS ? 'long' : ''}">${fmtDuration(r.duration)}</span>` : ''}
        </div>
        <div class="meta">
          <div class="ttl" title="${escapeHtml(r.title)}">${escapeHtml(r.title)}</div>
          <div class="sub">${escapeHtml(r.channel)}${r.channel ? ' · ' : ''}<a class="open" data-url="${escapeHtml(r.url)}">open</a></div>
          <div class="msg"></div>
        </div>
        <button class="btn ${r.inLibrary ? '' : 'primary'}" data-get="${escapeHtml(r.url)}" ${r.inLibrary ? 'disabled' : ''}>${r.inLibrary ? 'In library' : 'Add'}</button>
        <div class="bar"></div>
      </div>`)
    .join('');
}

async function startDownload(url, itemEl) {
  const id = jobId();
  const btn = itemEl ? $('[data-get]', itemEl) : null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Fetching…';
  }
  state.jobs.set(id, { el: itemEl, url });
  try {
    await api.cc.download(url, id);
  } catch {
    // progress handler already reported the error
  } finally {
    state.jobs.delete(id);
  }
}

function onDownloadProgress(p) {
  const job = state.jobs.get(p.jobId);
  const el = job?.el;
  if (el) {
    const btn = $('[data-get]', el);
    const msg = $('.msg', el);
    const bar = $('.bar', el);
    if (p.stage === 'downloading') {
      btn.textContent = p.percent != null ? `${Math.round(p.percent)}%` : '…';
      bar.style.width = `${p.percent || 0}%`;
    } else if (p.stage === 'done') {
      btn.textContent = 'In library';
      btn.classList.remove('primary');
      bar.style.width = '100%';
      msg.textContent = '';
    } else if (p.stage === 'error') {
      btn.disabled = false;
      btn.textContent = 'Retry';
      bar.style.width = '0';
      msg.textContent = p.message;
      msg.classList.add('error');
    } else {
      btn.textContent = p.stage === 'setup' ? 'Setting up…' : 'Fetching…';
      msg.textContent = p.message || '';
      msg.classList.remove('error');
    }
  } else {
    // A pasted link (no result card): use the status line.
    if (p.stage === 'downloading') setCcStatus(`Downloading… ${p.percent != null ? Math.round(p.percent) + '%' : ''}`);
    else if (p.stage === 'error') setCcStatus(p.message, true);
    else if (p.stage === 'done') setCcStatus(`${p.message}: “${p.track?.title}”`);
    else setCcStatus(p.message || 'Working…');
  }
  if (p.stage === 'done' && p.track) {
    const isNew = !state.tracks.some((t) => t.id === p.track.id);
    if (isNew) state.tracks.unshift(p.track);
    renderLibrary();
    toast(isNew ? `Added “${p.track.title}”.` : `“${p.track.title}” is already in your library.`);
  } else if (p.stage === 'error' && !el) {
    toast(p.message, 'error');
  }
}

export function setupCc() {
  api.cc.onProgress(onDownloadProgress);
  for (const el of [$('#ccResults'), $('#ccInfo'), $('.cc-note')]) openLinks(el);

  const query = $('#ccQuery');
  const go = $('#ccGo');
  // The button says what Enter will do: search for words, get a link.
  query.addEventListener('input', () => (go.textContent = asLink(query.value.trim()) ? 'Get' : 'Search'));

  $('#ccSearchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = query.value.trim();
    if (!q) return;
    const link = asLink(q);
    if (link) {
      query.value = '';
      go.textContent = 'Search';
      setCcStatus('Fetching video info…');
      startDownload(link, null);
      return;
    }
    setCcStatus(`Searching YouTube for “${q}”…`);
    $('#ccResults').innerHTML = '';
    renderCcInfo(null);
    try {
      const search = await api.cc.search(q);
      state.results = search.results;
      setCcStatus(state.results.length ? '' : 'No results. Try broader words.');
      renderCcInfo(search);
      renderCcResults();
    } catch (err) {
      setCcStatus(`Search failed: ${cleanErr(err)}`, true);
    }
    refreshYtdlpChip();
  });

  $('#ccResults').addEventListener('click', (e) => {
    const get = e.target.closest('[data-get]');
    if (get && !get.disabled) startDownload(get.dataset.get, get.closest('.cc-item'));
  });
}

/** The yt-dlp chip beside the search box: its version, or that it still has to be set up. */
async function refreshYtdlpChip() {
  const chip = $('#ytdlpChip');
  chip.textContent = 'yt-dlp …';
  chip.className = 'chip';
  const s = await api.ytdlp.status();
  if (s.installed) {
    chip.textContent = `yt-dlp ${s.version}`;
    chip.className = 'chip ok';
    chip.title = 'Click to check for a yt-dlp update';
  } else {
    chip.textContent = 'yt-dlp not set up';
    chip.className = 'chip warn';
    chip.title = s.error || 'It will be downloaded the first time you search.';
  }
}

export function setupYtdlpChip() {
  const chip = $('#ytdlpChip');
  chip.addEventListener('click', async () => {
    chip.textContent = 'Updating…';
    try {
      const msg = await api.ytdlp.update();
      toast(msg || 'yt-dlp is up to date.');
    } catch (err) {
      toast(`yt-dlp update failed: ${cleanErr(err)}`, 'error');
    }
    refreshYtdlpChip();
  });
  refreshYtdlpChip();
}
