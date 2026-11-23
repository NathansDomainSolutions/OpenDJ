// Playing live: where the headphones are, auto gain, decks on air protected from loads, Live
// mode, keeping the computer awake, recording the mix, and putting the decks back after a crash.
import { api, $, $$, mixer, group, DECKS, state, ui, toast, cleanErr, store, pick, escapeHtml, fmtTime } from './core.js';
import { onAirEvents, decksOnAir, vocalClash } from './onair.js';

// ---------------------------------------------------------------- headphones

async function applyPhones(route, { quiet = false } = {}) {
  try {
    const r = await mixer.setPhonesRoute(route);
    store.set('phonesRoute', JSON.stringify(r));
    renderPhones();
    if (!quiet && r.mode !== 'off') toast(r.mode === 'split' ? 'Headphones on the split cable: the mix on the left, the headphones on the right.' : 'Headphones set up. Light a channel’s CUE to hear it.');
    return true;
  } catch (err) {
    toast(`Couldn’t set up the headphones: ${cleanErr(err)}`, 'error');
    await mixer.setPhonesRoute({ mode: 'off' }).catch(() => {});
    renderPhones();
    return false;
  }
}

function renderPhones() {
  const r = mixer.phonesRoute;
  pick($$('#phonesModeSeg button'), (b) => b.dataset.mode === r.mode);
  const grid = $('#phonesModeSeg').closest('.set-grid');
  grid.dataset.phones = r.mode;
  // Channel pairs past 1–2 that this output has.
  const n = mixer.maxChannels;
  const pairs = [];
  for (let c = 2; c + 1 < n; c += 2) pairs.push(c);
  $('#phonesPair').innerHTML = pairs.length
    ? pairs.map((c) => `<option value="${c}">Outputs ${c + 1}–${c + 2}</option>`).join('')
    : '<option value="">This output has only 2 channels</option>';
  $('#phonesPair').value = String(r.pair);
  const multi = $('#phonesModeSeg button[data-mode="multi"]');
  multi.disabled = n < 4;
  multi.title = n < 4
    ? `The output device has ${n} channels. Pick a DJ controller or a 4-channel interface as the output device first (Output device, above). On Linux, set its profile to Pro Audio or a 4-channel profile.`
    : multi.dataset.tip || multi.title;
  document.body.classList.toggle('phones-on', r.mode !== 'off');
}

async function listPhonesDevices() {
  const sel = $('#phonesDevice');
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const current = mixer.phonesRoute.deviceId;
  sel.innerHTML = '<option value="">Pick a device…</option>' + devices.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Output ${i + 1}`)}</option>`).join('');
  sel.value = devices.some((d) => d.deviceId === current) ? current : '';
}

function setupPhones() {
  const multi = $('#phonesModeSeg button[data-mode="multi"]');
  multi.dataset.tip = multi.title;
  $$('#phonesModeSeg button').forEach((b) =>
    b.addEventListener('click', async () => {
      const mode = b.dataset.mode;
      if (mode === 'device') {
        await listPhonesDevices();
        const id = $('#phonesDevice').value;
        if (!id) {
          // Show the device picker; the route follows once one is picked.
          $('#phonesModeSeg').closest('.set-grid').dataset.phones = 'device';
          pick($$('#phonesModeSeg button'), (x) => x === b);
          return;
        }
        return applyPhones({ mode, deviceId: id });
      }
      const pair = mode === 'multi' ? Number($('#phonesPair').value || 2) : mixer.phonesRoute.pair;
      applyPhones({ mode, pair });
    }),
  );
  $('#phonesPair').addEventListener('change', (e) => applyPhones({ mode: 'multi', pair: Number(e.target.value) }));
  $('#phonesDevice').addEventListener('change', (e) => e.target.value && applyPhones({ mode: 'device', deviceId: e.target.value }));
  $('#settingsBtn').addEventListener('click', () => {
    renderPhones();
    listPhonesDevices();
  });
  // The output device can change the channel count (Settings → Output device): re-route.
  $('#setOutput').addEventListener('change', () => setTimeout(() => mixer.phonesRoute.mode !== 'off' && applyPhones(mixer.phonesRoute, { quiet: true }), 300));
  let saved = null;
  try {
    saved = JSON.parse(store.get('phonesRoute') || 'null');
  } catch {}
  if (saved && saved.mode !== 'off') applyPhones(saved, { quiet: true });
  else renderPhones();
}

// ---------------------------------------------------------------- auto gain

export const autoGainTarget = () => {
  const v = store.get('autoGain', '-11');
  return v === 'off' ? null : Number(v);
};

/** Bring a deck's track to the auto gain target (from its measured loudness). */
export function applyAutoGain(name) {
  const deck = mixer.decks[name];
  const target = autoGainTarget();
  const lufs = deck.track?.lufs;
  const db = target != null && Number.isFinite(lufs) ? target - lufs : 0;
  // Never push the peaks more than 3 dB into the limiter.
  const peak = deck.track?.peakDb;
  deck.setAutoGain(Number.isFinite(peak) ? Math.min(db, 3 - peak) : db);
  const k = state.knobs?.[name]?.find((x) => x.el.dataset.param === 'trim');
  if (k) k.el.title = deck.autoDb ? `Gain (auto gain ${deck.autoDb > 0 ? '+' : ''}${deck.autoDb.toFixed(1)} dB on top, from ${lufs} LUFS)` : 'Gain';
}

function setupAutoGain() {
  const show = () => pick($$('#autoGainSeg button'), (b) => b.dataset.target === store.get('autoGain', '-11'));
  $$('#autoGainSeg button').forEach((b) =>
    b.addEventListener('click', () => {
      store.set('autoGain', b.dataset.target);
      show();
      DECKS.forEach(applyAutoGain);
    }),
  );
  show();
}

// ---------------------------------------------------------------- decks on air

const protectOn = () => store.get('protect', 'on') === 'on';

/** Can a track go onto this deck? Not if the crowd is hearing it (unless forced). Explains why not. */
export function canLoad(name, force = false) {
  const deck = mixer.decks[name];
  if (force || !protectOn() || !deck.playing) return true;
  if (mixer.audible(deck) < 0.05) return true;
  toast(`Deck ${name} is on air. Pause it or pull its fader down first — or Shift-click to load over it.`, 'error');
  return false;
}

function setupProtect() {
  const show = () => pick($$('#protectSeg button'), (b) => b.dataset.protect === store.get('protect', 'on'));
  $$('#protectSeg button').forEach((b) =>
    b.addEventListener('click', () => {
      store.set('protect', b.dataset.protect);
      show();
    }),
  );
  show();
}

// ---------------------------------------------------------------- Live mode and keeping awake

export const liveMode = () => document.body.classList.contains('live-mode');

function setupLiveMode() {
  const chip = $('#perfChip');
  const set = (on) => {
    document.body.classList.toggle('live-mode', on);
    chip.classList.toggle('on', on);
    chip.setAttribute('aria-pressed', String(on));
    chip.textContent = on ? 'Live ●' : 'Live';
    api.live.setPerf(on);
    store.set('liveMode', on ? 'on' : 'off');
  };
  chip.addEventListener('click', () => {
    const on = !liveMode();
    set(on);
    toast(on ? 'Live mode: no network, AI stems wait for a quiet moment, decks on air are protected.' : 'Live mode off.');
  });
  set(store.get('liveMode') === 'on');

  // Keep the screen and computer awake while any deck plays.
  let was = null;
  setInterval(() => {
    const playing = DECKS.some((n) => mixer.decks[n].playing);
    if (playing !== was) api.live.setPlaying(playing);
    was = playing;
  }, 1000);
}

// ---------------------------------------------------------------- recording

const rec = { on: false, started: 0, tracks: [], file: null, timer: null };

async function startRec() {
  const bits = Number(store.get('recBits', '24'));
  try {
    await mixer.resume();
    const { file } = await api.rec.start({ sampleRate: mixer.ctx.sampleRate, bits });
    await mixer.startRecording(({ l, r }) => api.rec.chunk(l, r));
    Object.assign(rec, { on: true, started: Date.now(), tracks: [], file });
    // Tracks already on air when recording starts open the tracklist.
    for (const d of decksOnAir()) rec.tracks.push({ offset: 0, title: d.track.title, artist: d.track.artist, id: d.track.id });
    renderRec();
    rec.timer = setInterval(renderRec, 1000);
    toast(`Recording to ${file.split(/[\\/]/).pop()}`);
  } catch (err) {
    toast(`Couldn’t start recording: ${cleanErr(err)}`, 'error');
  }
}

async function stopRec() {
  clearInterval(rec.timer);
  rec.on = false;
  renderRec();
  await mixer.stopRecording();
  try {
    const res = await api.rec.stop({ tracks: rec.tracks.map(({ offset, title, artist }) => ({ offset, title, artist })) });
    if (res) toast(`Saved ${fmtTime(res.seconds)} of mix${rec.tracks.length ? ` and a ${rec.tracks.length}-track list` : ''}: ${res.files[0].split(/[\\/]/).pop()}`);
    if (res?.files[0]) api.rec.show(res.files[0]);
  } catch (err) {
    toast(`The recording couldn’t be finished: ${cleanErr(err)}`, 'error');
  }
}

function renderRec() {
  const b = $('#recBtn');
  b.classList.toggle('on', rec.on);
  b.setAttribute('aria-pressed', String(rec.on));
  b.textContent = rec.on ? `● ${fmtTime((Date.now() - rec.started) / 1000)}` : '● Rec';
}

function setupRecording() {
  $('#recBtn').addEventListener('click', () => (rec.on ? stopRec() : startRec()));
  onAirEvents((e) => {
    if (e.type !== 'played' || !rec.on) return;
    if (rec.tracks.some((t) => t.id === e.track.id && Date.now() - rec.started - t.offset * 1000 < 60000)) return;
    rec.tracks.push({ offset: Math.max(0, (e.at - rec.started) / 1000), title: e.track.title, artist: e.track.artist, id: e.track.id });
  });
  api.rec.onError((msg) => toast(`Recording problem: ${msg}`, 'error'));
  const showFolder = async (p) => ($('#recFolder').textContent = p || (await api.rec.folder()));
  $('#recFolderBtn').addEventListener('click', async () => showFolder(await api.rec.chooseFolder()));
  showFolder();
  const showBits = () => pick($$('#recBitsSeg button'), (b) => b.dataset.bits === store.get('recBits', '24'));
  $$('#recBitsSeg button').forEach((b) => b.addEventListener('click', () => (store.set('recBits', b.dataset.bits), showBits())));
  showBits();
  window.addEventListener('beforeunload', () => rec.on && mixer.stopRecording());
}

// ---------------------------------------------------------------- vocal clash guard

function setupClashGuard() {
  const chip = document.createElement('div');
  chip.className = 'clash-chip';
  chip.hidden = true;
  $('.mixer').append(chip);
  let since = 0;
  setInterval(() => {
    const pair = vocalClash();
    if (!pair) {
      since = 0;
      chip.hidden = true;
      return;
    }
    since ||= Date.now();
    if (Date.now() - since < 1200) return; // a breath of overlap isn't a clash
    // The quieter deck is the one coming in (or going out): offer to take its vocals out.
    const quiet = pair.sort((a, b) => mixer.audible(a) - mixer.audible(b))[0];
    chip.hidden = false;
    const html = `Vocals clash: ${pair.map((d) => d.name).sort().join(' + ')} <button class="mini" data-deck="${quiet.name}">Mute ${quiet.name} vocals</button>`;
    if (chip.dataset.html !== html) {
      chip.innerHTML = html;
      chip.dataset.html = html;
    }
  }, 300);
  chip.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-deck]');
    if (!b) return;
    const deck = mixer.decks[b.dataset.deck];
    if (deck.stemEchoOut) deck.echoOutStem('vocals');
    else deck.setStem('vocals', 0);
    chip.hidden = true;
  });
}

// ---------------------------------------------------------------- crash recovery

function snapshot() {
  const decks = {};
  for (const n of DECKS) {
    const d = mixer.decks[n];
    if (!d.track) continue;
    decks[n] = {
      trackId: d.track.id,
      pos: d.position,
      playing: d.playing,
      rate: d.rate,
      keyLock: d.keyLock,
      keyShift: d.keyShift,
      stems: { ...d.stems },
      loop: d.loop,
      cuePoint: d.cuePoint,
      slip: d.slip,
      cueOn: d.cueOn,
      synced: group.has(d),
      knobs: state.knobs[n].map((k) => k.value),
      fader: Number($(`.strip[data-deck="${n}"] .channel-fader`).value),
      range: ui[n].range.value,
    };
  }
  return { decks, crossfader: Number($('#crossfader').value), master: Number($('#masterVol').value), deckCount: document.body.classList.contains('decks-4') ? 4 : 2 };
}

async function restore(snap, elapsed, loadToDeck) {
  const names = Object.keys(snap.decks || {});
  if (!names.length) return;
  // At start-up the library may still be on its way: the decks load from it.
  const asked = performance.now();
  for (let i = 0; i < 100 && !names.every((n) => state.byId?.has(snap.decks[n].trackId)); i++) await new Promise((r) => setTimeout(r, 50));
  elapsed += (performance.now() - asked) / 1000;
  $('#crossfader').value = snap.crossfader ?? 0.5;
  $('#crossfader').dispatchEvent(new Event('input'));
  $('#masterVol').value = snap.master ?? 0.85;
  $('#masterVol').dispatchEvent(new Event('input'));
  await Promise.all(names.map((n) => loadToDeck(n, snap.decks[n].trackId, { force: true })));
  const synced = [];
  for (const n of names) {
    const s = snap.decks[n];
    const d = mixer.decks[n];
    if (d.track?.id !== s.trackId) continue;
    s.knobs?.forEach((v, i) => state.knobs[n][i]?.set(v));
    const fader = $(`.strip[data-deck="${n}"] .channel-fader`);
    fader.value = s.fader ?? 1;
    fader.dispatchEvent(new Event('input'));
    ui[n].range.value = s.range || '16';
    d.setRate(s.rate || 1);
    d.setKeyLock(!!s.keyLock);
    d.setKeyShift(s.keyShift || 0);
    for (const [k, v] of Object.entries(s.stems || {})) d.setStem(k, v);
    d.cuePoint = s.cuePoint ?? d.cuePoint;
    d.setSlip(!!s.slip);
    d.setCue(!!s.cueOn);
    // A short outage: carry on as if the track kept playing (it stays in its phrase). A long one:
    // the room heard silence, so pick up where it stopped rather than skip the music.
    const carried = s.playing && elapsed <= 10 ? elapsed * (s.rate || 1) : 0;
    const pos = Math.min(d.duration - 0.5, (s.pos || 0) + carried);
    if (s.loop && pos >= s.loop.start && pos < s.loop.end + elapsed) {
      d.seek(s.loop.start);
      d.engageLoop(s.loop.start, s.loop.end, s.loop.beats, s.loop.start);
    } else d.seek(Math.max(0, pos));
    if (s.synced) synced.push(n);
  }
  for (const n of names) if (snap.decks[n].playing && mixer.decks[n].buffer) mixer.decks[n].play();
  // Sync groups come back together: each synced deck joins its partner.
  const { doSync } = await import('./sync-ui.js');
  for (const n of synced) if (!group.has(mixer.decks[n])) doSync(n);
}

function banner(text, action, onAction) {
  const el = document.createElement('div');
  el.className = 'banner';
  el.innerHTML = `<span>${escapeHtml(text)}</span><button class="btn primary">${escapeHtml(action)}</button><button class="btn ghost">Dismiss</button>`;
  const [go, no] = el.querySelectorAll('button');
  go.addEventListener('click', () => (el.remove(), onAction()));
  no.addEventListener('click', () => el.remove());
  document.body.append(el);
  setTimeout(() => el.remove(), 60000);
}

async function setupRecovery(loadToDeck) {
  setInterval(() => {
    try {
      api.live.snapshot(JSON.stringify(snapshot()));
    } catch {}
  }, 1000);
  const r = await api.live.recover();
  if (window.cdjDebug) window.cdjDebug.recovered = r; // for tests and the devtools console
  if (!r?.snapshot?.decks || !Object.keys(r.snapshot.decks).length) return;
  if (r.reason === 'crash') {
    // The page went down mid-set: put everything back straight away.
    toast('OscarDJ hit a problem and restarted — your decks are back where they were.', 'error');
    await restore(r.snapshot, r.age + 1.5, loadToDeck);
  } else {
    banner('OscarDJ didn’t close properly last time. Put the decks back as they were?', 'Restore decks', () => restore(r.snapshot, 0, loadToDeck).then(() => {
      for (const n of DECKS) if (mixer.decks[n].playing) mixer.decks[n].pause(); // after a restart, the DJ starts them
    }));
  }
}

export function setupLive({ loadToDeck }) {
  setupPhones();
  setupAutoGain();
  setupProtect();
  setupLiveMode();
  setupRecording();
  setupClashGuard();
  setupRecovery(loadToDeck);
}
