// The status bar along the bottom: what each deck has loaded, its tempo and whether it's
// playing, so the Find music view still shows the mix at a glance. Updated on deck events
// only, never per frame. The right end repeats the latest notice (see toast in core.js).
import { $, $$, mixer, DECKS, escapeHtml } from './core.js';

function show(name) {
  const deck = mixer.decks[name];
  const el = $(`.sb-deck[data-deck="${name}"]`);
  if (!el) return;
  const t = deck.track;
  if (!t) {
    el.textContent = '';
    return;
  }
  const bpm = deck.bpm ? ` · ${deck.effectiveBpm.toFixed(1)} BPM` : '';
  el.innerHTML = `${name} ${deck.playing ? '▶' : '❚❚'} <b>${escapeHtml(t.title || 'Untitled')}</b>${bpm}`;
  el.title = `${t.title || ''}${t.artist ? ' — ' + t.artist : ''}`;
}

export function setupStatusBar() {
  for (const name of DECKS) {
    mixer.decks[name].on((type) => {
      if (type === 'state' || type === 'load' || type === 'rate') show(name);
    });
  }
  $$('.sb-deck').forEach((el) => show(el.dataset.deck));
}
