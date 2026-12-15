// Loading a track onto a deck: decode, analyse (in a worker), and AI stems in the background.
import { AI_STEM_NAMES } from '../engine.js';
import { mixToMono, ANALYSIS_VERSION, KEY_VERSION, LOUDNESS_VERSION } from '../analysis.js';
import { api, $, mixer, DECKS, activeDecks, state, toast, cleanErr, ui, saveTrack } from './core.js';
import { doSync } from './sync-ui.js';
import { renderDeckState, renderStems } from './deck.js';
import { hideDropOverlay, importFiles, renderAiCell } from './library.js';
import { canLoad, applyAutoGain } from './live.js';
import { trackEnergy, detectPhrases, markVocals, PHRASE_VERSION } from '../phrases.js';

// Reading and analysis run in a worker so loading never stalls the decks. A worker that
// fails or hangs is stopped, its jobs fail, and the next job starts a fresh one.
let analysisWorker = null;
let analysisSeq = 0;
const analysisWaiting = new Map();
const ANALYSIS_TIMEOUT = 120000; // a job that takes this long is stuck: don't leave the deck loading forever
function stopAnalysisWorker(error) {
  analysisWorker?.terminate();
  analysisWorker = null;
  for (const job of analysisWaiting.values()) {
    clearTimeout(job.timer);
    job.reject(error);
  }
  analysisWaiting.clear();
}
function startAnalysisWorker() {
  analysisWorker = new Worker(new URL('../analysis-worker.js', import.meta.url), { type: 'module' });
  analysisWorker.onmessage = ({ data }) => {
    const job = analysisWaiting.get(data.id);
    analysisWaiting.delete(data.id);
    if (job) clearTimeout(job.timer);
    if (data.error) job?.reject(new Error(data.error));
    else job?.resolve(data.result);
  };
  analysisWorker.onerror = (event) => {
    event.preventDefault();
    stopAnalysisWorker(new Error('Track analysis stopped. Try loading the track again.'));
  };
  analysisWorker.onmessageerror = () => stopAnalysisWorker(new Error('Track analysis could not be read. Try loading the track again.'));
}
/**
 * Run a job in the worker (see analysis-worker.js): 'prepare' (waveform, and as `want` asks
 * the beat grid and key), 'fitAt' (re-fit the grid at `bpm`) or 'read' (`mono` is then the
 * file's URL; resolves to its bytes). Samples are handed over to the worker: `mono` is empty
 * here afterwards.
 */
export function analyse(op, mono, sampleRate, { bpm, want } = {}) {
  return new Promise((resolve, reject) => {
    const id = ++analysisSeq;
    try {
      if (!analysisWorker) startAnalysisWorker();
      const timer = setTimeout(() => stopAnalysisWorker(new Error('Track preparation timed out. Try loading the track again.')), ANALYSIS_TIMEOUT);
      analysisWaiting.set(id, { resolve, reject, timer });
      if (op === 'read') analysisWorker.postMessage({ id, op, url: mono });
      else analysisWorker.postMessage({ id, op, mono, sampleRate, bpm, want }, [mono.buffer]);
    } catch (err) {
      clearTimeout(analysisWaiting.get(id)?.timer);
      analysisWaiting.delete(id);
      reject(err);
    }
  });
}

// Decoding a whole song allocates its samples on the UI thread: one at a time, tracks and
// stems alike, so several never land together. `current()` false = the load was superseded.
let trackDecodeQueue = Promise.resolve();
function decodeTrack(url, current) {
  const decoding = trackDecodeQueue.then(async () => {
    if (!current()) return null;
    const data = await analyse('read', url);
    if (!current()) return null;
    const buffer = await mixer.ctx.decodeAudioData(data);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return buffer;
  });
  trackDecodeQueue = decoding.then(() => {}, () => {});
  return decoding;
}
// Grids made by an older analyser are redone on load, unless you set them by hand (TAP, Beat 1, ÷2, ×2 ...).
const needsAnalysis = (t) => t.bpm == null || (t.gridVersion !== ANALYSIS_VERSION && t.gridSource !== 'user');
// Keys found by an older detector are found again.
const needsKey = (t) => t.key == null || t.keyVersion !== KEY_VERSION;
// What's stored of a key reading: key (-1 = analysed, no clear key), the notes played, and the tuning.
const keyPatch = (key) => ({ key: key ? key.key : -1, chroma: key?.chroma ?? null, tuning: key?.tuning ?? 0, keyVersion: KEY_VERSION });

// Loudness found by an older meter (or never) is measured again.
const needsLoudness = (t) => t.lufs === undefined || t.loudnessVersion !== LOUDNESS_VERSION;


/** What one analysis pass found, as a patch for the track. */
function analysisPatch(track, buffer, { tempo, meter, key, loudness }, want) {
  const patch = {};
  if (!track.duration) patch.duration = buffer.duration;
  if (want.grid) {
    if (track.bpm) patch.gridPrev = { bpm: track.bpm, beatOffset: track.beatOffset, beatsPerBar: track.beatsPerBar, downbeat: track.downbeat };
    Object.assign(patch, { gridVersion: ANALYSIS_VERSION, gridSource: 'auto' });
    if (tempo) {
      Object.assign(patch, {
        bpm: tempo.bpm,
        beatOffset: tempo.offset,
        beatsPerBar: meter?.beatsPerBar ?? 4,
        downbeat: meter ? meter.downbeat : tempo.offset,
        bpmConfidence: tempo.confidence,
        gridRms: tempo.gridRms,
        variable: tempo.variable,
        warp: tempo.warp,
        bpmAlts: tempo.alts,
      });
    } else {
      patch.bpm = 0; // analysed, no clear beat
    }
  }
  if (want.key) Object.assign(patch, keyPatch(key));
  if (want.loudness) Object.assign(patch, { lufs: loudness?.lufs ?? null, peakDb: loudness?.peak ?? null, loudnessVersion: LOUDNESS_VERSION });
  return patch;
}

/** Load a track onto a deck. `force`: load over a deck that's on air. */
export async function loadToDeck(name, trackId, { force = false } = {}) {
  const deck = mixer.decks[name];
  const listed = state.tracks.find((t) => t.id === trackId);
  if (!listed) return;
  if (listed.missing) return toast('That file is missing — it may have been moved or deleted.', 'error');
  if (!canLoad(name, force)) return;
  // The library list is slim (no tempo maps or note profiles): the deck gets the whole track.
  const full = api.library.get ? await api.library.get(trackId).catch(() => null) : null;
  const track = full ? Object.assign(listed, full) : listed;

  const d = ui[name];
  // A newer load onto this deck supersedes this one at its next step.
  const request = Symbol();
  deck.loadRequest = request;
  const current = () => deck.loadRequest === request;
  d.root.classList.add('loading');
  d.title.textContent = track.title;
  d.artist.textContent = 'Loading…';
  try {
    await mixer.resume();
    const url = await api.library.audioUrl(track.id);
    if (!current()) return;
    const buffer = await decodeTrack(url, current);
    if (!current()) return;
    const channels = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    // The waveform, beat grid and key are all worked out in the worker, in one pass.
    const want = { grid: needsAnalysis(track), key: needsKey(track), loudness: needsLoudness(track) };
    if (want.grid || want.key) d.artist.textContent = want.grid ? 'Finding the beat…' : 'Finding the key…';
    // The mono mix is handed over to the worker. A mono file's mix is the track itself: send a copy of that.
    const mono = channels.length === 1 ? channels[0].slice() : mixToMono(channels);
    const { wave, tempo, meter, key, loudness } = await analyse('prepare', mono, buffer.sampleRate, { want });
    if (!current()) return;

    const patch = analysisPatch(track, buffer, { tempo, meter, key, loudness }, want);
    if (Object.keys(patch).length) await saveTrack(track, patch);
    if (track.bpm === 0) track.bpm = null;
    if (!current()) return;

    state.waves[name] = wave;
    state.overviewImg[name] = null;
    deck.load(buffer, track);
    state.knobs[name].forEach((k) => k.set(k.reset)); // gain, EQ and filter back to 12 o'clock
    applyAutoGain(name);
    notePhrases(name, track, wave, buffer.duration);
    // A fresh load starts at normal speed; keep the slider in step.
    d.tempo.value = 0;
    deck.setRate(1);
    if (deck.resync && deck.grid) doSync(name);
    prepareAiStems(name, track, buffer); // cached AI stems, or a new separation in the background; DSP stems work meanwhile
  } catch (err) {
    if (!current()) return;
    console.error(err);
    toast(`Couldn't load “${track.title}”: ${cleanErr(err)}`, 'error');
    d.title.textContent = deck.track?.title || 'No track loaded';
    d.artist.textContent = deck.track?.artist || '';
  } finally {
    if (current()) {
      d.root.classList.remove('loading');
      renderDeckState(name);
    }
  }
}

export function setupDeckDrop(el, name) {
  el.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('text/x-cdj-track') || e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      el.classList.add('drag-over');
    }
  });
  el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
  el.addEventListener('drop', async (e) => {
    el.classList.remove('drag-over');
    const id = e.dataTransfer.getData('text/x-cdj-track');
    if (id) {
      e.preventDefault();
      e.stopPropagation();
      loadToDeck(name, id);
      return;
    }
    if (e.dataTransfer.files.length) {
      e.preventDefault();
      e.stopPropagation();
      hideDropOverlay();
      const added = await importFiles(e.dataTransfer.files);
      if (added[0]) loadToDeck(name, added[0].id);
    }
  });
}

// ------------------------------------------------------------------ AI stems (prototype)

async function loadAiStems(name, trackId) {
  const deck = mixer.decks[name];
  const track = deck.track;
  const current = () => deck.track === track && track?.id === trackId; // another track was loaded meanwhile
  const buffers = {};
  for (const n of AI_STEM_NAMES) {
    if (!current()) return;
    buffers[n] = await decodeTrack(await api.stems.audioUrl(trackId, n), current);
  }
  // Which sections have singing in them (for the waveform, the clash guard and Suggested).
  if (current() && track.phrases?.length && buffers.vocals && !track.phrases.some((p) => 'vocal' in p)) {
    saveTrack(track, { phrases: markVocals(track.phrases, buffers.vocals, deck.grid, deck.duration) });
  }
  if (current()) deck.setAiStems(buffers);
}

/** Resample to 44.1 kHz stereo for the model. */
async function toModelPcm(buffer) {
  const len = Math.ceil(buffer.duration * 44100);
  const off = new OfflineAudioContext(2, len, 44100);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start();
  const r = await off.startRendering();
  return [r.getChannelData(0), r.getChannelData(1)];
}

/** Use a track's cached AI stems, or separate it once in the background. */
async function prepareAiStems(name, track, buffer) {
  try {
    const st = await api.stems.status(track.id);
    if (!st.available) return; // not installed: DSP stems only
    if (st.ready) return name ? await loadAiStems(name, track.id) : undefined;
    if (state.stemJobs.has(track.id)) return;
    state.stemJobs.set(track.id, { done: 0, total: 0 });
    renderAiCell(track.id);
    state.renderAiChip?.();
    DECKS.forEach(renderStems);
    const [left, right] = await toModelPcm(buffer);
    const loaded = () => DECKS.filter((n) => mixer.decks[n].track?.id === track.id);
    if (name && !loaded().length) return state.stemJobs.delete(track.id); // swapped out already: nothing to separate for
    await api.stems.separate(track.id, left, right);
    state.stemJobs.delete(track.id);
    state.stemsReady.add(track.id);
    for (const n of loaded()) await loadAiStems(n, track.id);
    toast(`AI stems ready for “${track.title}”.`);
  } catch (err) {
    state.stemJobs.delete(track.id);
    console.error(err);
    toast(`AI stems failed: ${cleanErr(err)} — using DSP stems.`, 'error');
  } finally {
    DECKS.forEach(renderStems);
    renderAiCell(track.id);
    state.renderAiChip?.();
  }
}

// AI stems are automatic: the separation model downloads once on first start, and every
// track is separated in the background when it is loaded (cached stems load straight away).
// The chip shows what is happening; clicking it retries a failed download or separation.
export async function setupAiChip() {
  const chip = $('#aiChip');
  let working = false;
  const render = async () => {
    const s = await api.stems.setup();
    chip.hidden = !s.runtime;
    chip.disabled = working || s.downloading || state.stemJobs.size > 0;
    if (s.model) {
      chip.className = 'chip ok';
      chip.textContent = state.stemJobs.size ? 'Preparing AI stems…' : 'AI stems on';
      chip.title = `Tracks are separated with AI when you load them, one at a time${s.gpuModel ? ` (on your graphics card: ${s.gpuModel})` : ''}; the instant stems work meanwhile. Click to retry the loaded decks.`;
    } else if (!s.downloading && !working) {
      chip.className = 'chip warn';
      chip.textContent = 'Get AI stems';
      chip.title = 'Download the HT-Demucs separation model (158 MB, from Hugging Face) for much cleaner vocals / drums / instruments.';
    }
    return s;
  };
  api.stems.onModelProgress(({ got, total }) => {
    chip.textContent = `AI stems ${Math.round((got / total) * 100)}%`;
  });
  // Download the model if it is missing, then separate whatever is on the decks.
  const ensure = async () => {
    if (working) return;
    working = true;
    chip.disabled = true;
    try {
      const s = await render();
      if (s.downloading || state.stemJobs.size) return;
      if (!s.model) {
        chip.className = 'chip';
        chip.textContent = 'AI stems 0%';
        await api.stems.downloadModel();
        toast('AI stems model installed.');
      }
      for (const n of activeDecks()) {
        const deck = mixer.decks[n];
        if (deck.track && deck.buffer && !deck.aiStems) await prepareAiStems(n, deck.track, deck.buffer);
      }
    } catch (err) {
      toast(`Couldn't get the AI stems model: ${cleanErr(err)}`, 'error');
    } finally {
      working = false;
      render();
    }
  };
  chip.addEventListener('click', ensure);
  state.renderAiChip = render;
  const s = await render();
  if (s.runtime && !s.model && s.autoDownload) ensure();
}

// ------------------------------------------------------------------ phrases and energy

/** Find a track's sections and energy once (again when its grid changes); cheap, from the waveform. */
function notePhrases(name, track, wave, duration) {
  const deck = mixer.decks[name];
  const grid = deck.grid;
  const gridKey = grid ? `${track.bpm}|${track.beatOffset}|${track.downbeat}|${track.beatsPerBar}` : '';
  const patch = {};
  if (grid && (track.phraseVersion !== PHRASE_VERSION || track.phraseGrid !== gridKey)) {
    Object.assign(patch, { phrases: detectPhrases(wave, grid, duration), phraseVersion: PHRASE_VERSION, phraseGrid: gridKey });
  }
  if (track.energy == null) {
    const e = trackEnergy(wave);
    if (e) patch.energy = e;
  }
  if (Object.keys(patch).length) saveTrack(track, patch);
}

// ------------------------------------------------------------------ the whole library, in the background

let backgroundRun = null;
/**
 * Analyse tracks (tempo, grid, key, loudness) without loading them on a deck, one at a time.
 * Waits while any deck plays: decoding a song is heavy work for the page.
 */
export function prepareInBackground(ids, onProgress = () => {}) {
  if (backgroundRun) return backgroundRun;
  backgroundRun = (async () => {
    let done = 0;
    for (const id of ids) {
      while (DECKS.some((n) => mixer.decks[n].playing)) await new Promise((r) => setTimeout(r, 3000));
      try {
        const track = await api.library.get(id);
        if (track && !track.missing) {
          const want = { grid: needsAnalysis(track), key: needsKey(track), loudness: needsLoudness(track) };
          const stems = await api.stems.status(id);
          const wantStems = stems.available && !stems.ready;
          if (want.grid || want.key || want.loudness || wantStems) {
            const buffer = await decodeTrack(await api.library.audioUrl(id), () => true);
            if (wantStems) await prepareAiStems(null, track, buffer);
            if (want.grid || want.key || want.loudness) {
              const channels = [];
              for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
              const mono = channels.length === 1 ? channels[0].slice() : mixToMono(channels);
              const result = await analyse('prepare', mono, buffer.sampleRate, { want });
              const patch = analysisPatch(track, buffer, result, want);
              const energy = trackEnergy(result.wave);
              if (energy) patch.energy = energy;
              const listed = state.tracks.find((t) => t.id === id) || track;
              if (Object.keys(patch).length) await saveTrack(listed, patch);
            }
          }
        }
      } catch (err) {
        console.error('Background analysis:', err);
      }
      onProgress(++done, ids.length);
      await new Promise((r) => setTimeout(r, 50));
    }
  })().finally(() => (backgroundRun = null));
  return backgroundRun;
}

/** Decode a file for the library's headphone preview (in the same one-at-a-time queue). */
export const decodeForPreview = (url, current) => decodeTrack(url, current);
