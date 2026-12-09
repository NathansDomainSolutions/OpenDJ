// Settings, colours, window layout, dialogs and the Mix / Find music views.
import { api, $, $$, mixer, group, DECKS, ACCENT, INK, state, escapeHtml, toast, cleanErr, store, pick, clamp, fourDecks } from './core.js';
import { mvScreen } from './video.js';
import { renderLibrary, attribution } from './library.js';
import { setupMorphy } from './morphy.js';

export function setupDialogs() {
  $('#creditsBtn').addEventListener('click', () => {
    const lines = [...state.played.values()].map(attribution);
    $('#creditsText').value = lines.length ? `Music credits\n\n${lines.join('\n')}` : 'Play a Creative Commons track and it will show up here.';
    $('#creditsDialog').showModal();
  });
  $('#copyCredits').addEventListener('click', () => navigator.clipboard.writeText($('#creditsText').value).then(() => toast('Credits copied.')));
}

/** Mix (decks + library) or Find music (YouTube search and downloads). Audio carries on either way. */
export function setView(view) {
  const v = view === 'find' ? 'find' : 'mix';
  state.view = v;
  for (const t of $$('.vtab')) {
    t.classList.toggle('on', t.dataset.view === v);
    t.setAttribute('aria-selected', String(t.dataset.view === v));
  }
  for (const el of $$('.view')) el.classList.toggle('on', el.dataset.view === v);
  // The library only renders while it's on screen (its rows are measured).
  $('.panel[data-panel="library"]').classList.toggle('on', v === 'mix');
  if (v === 'find') $('#ccQuery').focus();
  else renderLibrary(); // its match marks aren't kept up while it's hidden
}

export function setupTabs() {
  $$('.vtab').forEach((tab) => tab.addEventListener('click', () => setView(tab.dataset.view)));
  setView('mix');

  // Expand: the library covers the decks. Esc goes back.
  const max = $('#browseMax');
  const setMax = (on) => {
    if (on) setView('mix');
    document.body.classList.toggle('browse-max', on);
    max.textContent = on ? 'Collapse' : 'Expand';
    max.classList.toggle('on', on);
  };
  max.addEventListener('click', () => setMax(!document.body.classList.contains('browse-max')));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('browse-max') && !e.target.closest?.('input, textarea, select, dialog')) setMax(false);
  });
}

// ------------------------------------------------------------------ colours

// Canvas colours. Both themes draw the music on dark sunken screens (styles.css), so these are
// bright-on-dark: deck accents, text ink, the shade over the played part, and the three
// waveform bands (bass blue, mids amber, highs white).
const THEMES = {
  seven: { A: [70, 150, 255], B: [90, 205, 90], C: [255, 165, 60], D: [185, 140, 255], ink: '232,238,245', shade: '0,0,0',
    bands: { low: [40, 130, 255], mid: [255, 176, 56], high: [245, 248, 255] } },
  night: { A: [74, 156, 255], B: [84, 196, 84], C: [255, 165, 58], D: [180, 140, 255], ink: '232,238,245', shade: '0,0,0',
    bands: { low: [40, 130, 255], mid: [255, 176, 56], high: [245, 248, 255] } },
};
// Earlier looks map onto the two that are left: the dark ones to Night.
const OLD_THEMES = { aurora: 'night', cherry: 'night', dark: 'night' };

function setTheme(name) {
  const t = THEMES[name] ? name : OLD_THEMES[name] || 'seven';
  const { ink, shade, bands } = THEMES[t];
  document.body.dataset.theme = t;
  for (const n of DECKS) ACCENT[n] = THEMES[t][n];
  Object.assign(INK, { ink, shade, bands, light: false });
  DECKS.forEach((n) => (state.overviewImg[n] = null)); // redraw overviews in the new colours
  pick($$('#themeSeg button'), (b) => b.dataset.theme === t);
  store.set('theme', t);
}

// ------------------------------------------------------------------ layout

/**
 * Scale the whole UI with the window: one page zoom factor, so a small window shrinks
 * everything to fit (nothing gets cut off) and a big one enlarges it. The reference layout
 * is about 1340 px wide; decks and mixer need ~764 px of height (902 with 4 decks), and the
 * library / search list gets state.browserH on top.
 */
function fitToWindow() {
  const z = api.zoom.get();
  const w = window.innerWidth * z; // window size in unzoomed pixels
  const h = window.innerHeight * z;
  // Height of everything but the library (toolbar, tabs, waveforms, decks, status bar) at zoom 1.
  const tall = (fourDecks() ? 940 : 680) + state.browserH;
  const f = clamp(Math.min(w / 1360, h / tall), 0.55, 1.6);
  if (Math.abs(f - z) > 0.01) api.zoom.set(Math.round(f * 100) / 100);
}

const BROWSER_H = { min: 200, max: 560, normal: 330 };

/** Keeps the layout fitted: the page zoom, and the grip that resizes the library. */
export function setupLayout() {
  // Where the window's chrome (toolbar and tabs) ends: an expanded library starts there.
  const chromeTop = () => document.documentElement.style.setProperty('--chrome-top', `${Math.round($('.viewtabs').getBoundingClientRect().bottom)}px`);
  new ResizeObserver(chromeTop).observe($('.topbar'));
  window.addEventListener('resize', () => requestAnimationFrame(() => (fitToWindow(), chromeTop())));

  // The grip on top of the library / search: drag up for a longer list (the rest scales down to fit).
  const grip = $('.browser-grip');
  const setH = (h, save = true) => {
    state.browserH = Math.round(clamp(h, BROWSER_H.min, BROWSER_H.max));
    document.documentElement.style.setProperty('--browser-h', state.browserH + 'px');
    if (!save) return;
    fitToWindow();
    store.set('browserH', state.browserH);
  };
  setH(Number(store.get('browserH')) || BROWSER_H.normal, false);
  let from = null;
  grip.addEventListener('pointerdown', (e) => {
    grip.setPointerCapture(e.pointerId);
    from = { y: e.clientY * api.zoom.get(), h: state.browserH }; // window pixels: stable while the zoom changes
    grip.classList.add('grabbing');
  });
  // Moves and release are watched on the window, so a fast drag that leaves the thin grip still counts.
  window.addEventListener('pointermove', (e) => from && setH(from.h + (from.y - e.clientY * api.zoom.get()) / api.zoom.get()));
  const end = () => {
    if (!from) return;
    from = null;
    grip.classList.remove('grabbing');
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => setH(BROWSER_H.normal));
  grip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      setH(state.browserH + (e.key === 'ArrowUp' ? 40 : -40));
    }
  });
}

/** 2 or 4 decks. Going back to 2 stops C and D (they'd keep playing out of sight). */
function setDeckCount(n) {
  const four = n === 4;
  document.body.classList.toggle('decks-4', four);
  pick($$('#deckCountSeg button'), (b) => Number(b.dataset.decks) === (four ? 4 : 2));
  if (!four) for (const name of ['C', 'D']) {
    if (mixer.decks[name].playing) mixer.decks[name].pause();
    group.leave(mixer.decks[name]);
  }
  state.applyXY?.(); // up/down only counts with four decks
  fitToWindow(); // 4 decks need more height
  renderLibrary();
  store.set('deckCount', four ? '4' : '2');
}

// ------------------------------------------------------------------ the Settings dialog

export function setupSettings() {
  $('#settingsBtn').addEventListener('click', () => $('#settingsDialog').showModal());
  $$('#themeSeg button').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.theme)));
  $$('#deckCountSeg button').forEach((b) => b.addEventListener('click', () => setDeckCount(Number(b.dataset.decks))));

  // Music videos: Show / Hide (hiding also pauses them).
  const setMv = (on) => {
    document.body.classList.toggle('no-mv', !on);
    pick($$('#mvSeg button'), (b) => (b.dataset.mv === 'on') === on);
    if (!on) mvScreen.video?.pause();
    store.set('musicVideos', on ? 'on' : 'off');
  };
  $$('#mvSeg button').forEach((b) => b.addEventListener('click', () => setMv(b.dataset.mv === 'on')));

  // Audio buffer: fixed when the audio engine starts, so a change applies on the next start.
  const showBuffer = (v) => pick($$('#bufferSeg button'), (b) => b.dataset.buffer === v);
  showBuffer(store.get('audioBuffer', 'balanced'));
  $$('#bufferSeg button').forEach((b) =>
    b.addEventListener('click', () => {
      if (store.get('audioBuffer', 'balanced') === b.dataset.buffer) return;
      store.set('audioBuffer', b.dataset.buffer);
      showBuffer(b.dataset.buffer);
      toast('Audio buffer saved. It applies the next time OscarDJ starts.');
    }),
  );

  // Master volume: the same value as the top-bar slider, kept in step both ways.
  const top = $('#masterVol');
  const vol = $('#setVolume');
  vol.value = top.value;
  vol.addEventListener('input', () => {
    top.value = vol.value;
    top.dispatchEvent(new Event('input'));
  });
  top.addEventListener('input', () => (vol.value = top.value));

  // Fullscreen (also F11).
  const fs = $('#setFullscreen');
  const toggleFs = async () => {
    const full = await api.toggleFullscreen();
    fs.textContent = full ? 'Exit fullscreen (F11)' : 'Enter fullscreen (F11)';
  };
  fs.addEventListener('click', toggleFs);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      toggleFs();
    }
  });

  // Output device: AudioContext.setSinkId routes the whole mix.
  const out = $('#setOutput');
  const listOutputs = async () => {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
    const current = out.value;
    out.innerHTML = '<option value="">System default</option>' + devices.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Output ${i + 1}`)}</option>`).join('');
    out.value = [...out.options].some((o) => o.value === current) ? current : '';
  };
  const useOutput = async (id) => {
    try {
      await mixer.ctx.setSinkId(id);
      store.set('outputDevice', id);
    } catch (err) {
      toast(`Couldn't switch output: ${cleanErr(err)}`, 'error');
      out.value = '';
    }
  };
  out.addEventListener('change', () => useOutput(out.value));
  navigator.mediaDevices.addEventListener('devicechange', listOutputs);
  $('#settingsBtn').addEventListener('click', listOutputs);
  listOutputs().then(() => {
    const saved = store.get('outputDevice', '');
    if (saved && [...out.options].some((o) => o.value === saved)) {
      out.value = saved;
      useOutput(saved);
    }
  });

  // Saved choices.
  store.remove('bg'); // an old background-picture setting (could be megabytes)
  setMv(store.get('musicVideos') !== 'off');
  store.remove('font'); // the font picker is gone: one clear system font
  store.remove('look');
  setDeckCount(store.get('deckCount') === '4' ? 4 : 2);
  setTheme(store.get('theme', 'seven'));
  setupMorphy();
}
