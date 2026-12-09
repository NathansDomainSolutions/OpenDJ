// Keyboard: every shortcut is yours to bind (the Keys button opens the editor). Out of the box
// only Space is bound: pause everything / start the synced decks together. A binding is a physical key (KeyboardEvent.code, so it doesn't move with the
// keyboard layout) plus any of Ctrl / Alt / Shift, saved in localStorage as { action: combo }.
import { $, $$, mixer, group, DECKS, activeDecks, state, clamp, ui, store, toast, escapeHtml, pick } from './core.js';
import { hotcue } from './grid.js';
import { markPlayed } from './deck.js';
import { togglePlay, doSync, matchTempo } from './sync-ui.js';

const STORE_KEY = 'keybinds';
// Bound once, on first run (or the first run of a version that adds one); unbind them and they stay unbound.
const DEFAULT_BINDS = { pauseAll: 'Space' };
const DEFAULTS_KEY = 'keybindDefaults'; // which defaults were already offered
const NUDGE = 0.04; // ±4% while the key is held

// ---------------------------------------------------------------- the actions

let spacePaused = []; // decks "pause all" stopped, so the next press brings back just those

// Pause everything that's playing. Press again to start the decks it paused, plus every synced
// deck, all in the same instant so they start in step.
function pauseOrResume() {
  const playing = DECKS.filter((n) => mixer.decks[n].playing);
  if (playing.length) {
    playing.forEach((n) => mixer.decks[n].pause());
    spacePaused = playing;
    return;
  }
  // They're already in step: skip snap-on-play, which would nudge the first one before the rest start.
  state.startingTogether = true;
  const synced = DECKS.filter((n) => group.has(mixer.decks[n]));
  const start = [...new Set([...spacePaused, ...synced])].filter((n) => mixer.decks[n].buffer && activeDecks().includes(n));
  start.sort((x, y) => spacePaused.includes(y) - spacePaused.includes(x)); // the decks that were playing lead
  start.forEach((n) => {
    togglePlay(n);
    markPlayed(n);
  });
  state.startingTogether = false;
  spacePaused = [];
}

const setXf = (v) => {
  const xf = $('#crossfader');
  xf.value = clamp(v);
  xf.dispatchEvent(new Event('input')); // the mixer, the 4-deck puck and the library's match marks follow
};
const xfBy = (d) => setXf(Number($('#crossfader').value) + d);
const press = (sel) => () => $(sel)?.click();

/** Global actions: [id, label, down, up?, repeats?]. `repeats`: holding the key repeats it. */
const GLOBAL = [
  ['pauseAll', 'Pause all / resume', pauseOrResume],
  ['xfLeft', 'Crossfader step left', () => xfBy(-0.05), null, true],
  ['xfRight', 'Crossfader step right', () => xfBy(0.05), null, true],
  ['xfSlamLeft', 'Crossfader all the way left', () => setXf(0)],
  ['xfSlamRight', 'Crossfader all the way right', () => setXf(1)],
  ['xfCenter', 'Crossfader to the middle', () => setXf(0.5)],
  ['snap', 'Snap on / off', press('#snapBtn')],
  ['phrase', 'Phrase Sync on / off', press('#phraseBtn')],
  ['record', 'Record on / off', press('#recBtn')],
  ['libSearch', 'Filter the library', () => {
    $('.vtab[data-view="mix"]').click();
    $('#libFilter').focus();
  }],
  ['findMusic', 'Find music (YouTube search)', () => $('.vtab[data-view="find"]').click()],
  ['mixView', 'Back to the decks', () => $('.vtab[data-view="mix"]').click()],
  ['expand', 'Expand / collapse the library', press('#browseMax')],
  ['keys', 'Open this keyboard editor', press('#helpBtn')],
];

/** Per-deck actions, the same list for A–D. `d` is the deck name. */
const deckClick = (sel) => (d) => $(`#deck${d} ${sel}`)?.click();
const DECK = [
  ['play', 'Play / pause', (d) => {
    togglePlay(d);
    markPlayed(d);
  }],
  ['cue', 'Cue (hold to preview)', (d) => mixer.decks[d].cueDown(), (d) => mixer.decks[d].cueUp()],
  ['sync', 'Sync / unlock', (d) => doSync(d)],
  ['matchTempo', 'Match tempo only', (d) => matchTempo(d)],
  ['nudgeBack', 'Nudge back (hold)', (d) => mixer.decks[d].bend(-NUDGE), (d) => mixer.decks[d].endBend()],
  ['nudgeFwd', 'Nudge forward (hold)', (d) => mixer.decks[d].bend(NUDGE), (d) => mixer.decks[d].endBend()],
  ['jumpBack', 'Beat jump back', (d) => mixer.decks[d].beatJump(-(ui[d].jumpBeats || 8)), null, true],
  ['jumpFwd', 'Beat jump forward', (d) => mixer.decks[d].beatJump(ui[d].jumpBeats || 8), null, true],
  ...[1, 2, 4, 8, 16].map((n) => [`loop${n}`, `${n}-beat loop / exit`, (d) => (mixer.decks[d].loop ? mixer.decks[d].exitLoop() : mixer.decks[d].setLoop(n))]),
  ['loopIn', 'Loop in', deckClick('.loop-in')],
  ['loopOut', 'Loop out', deckClick('.loop-out')],
  ['loopHalf', 'Halve the loop', deckClick('.loop-half')],
  ['loopDouble', 'Double the loop', deckClick('.loop-double')],
  ['reloop', 'Reloop', deckClick('.reloop')],
  ...Array.from({ length: 8 }, (_, i) => [`hot${i + 1}`, `Hot cue ${i + 1}`, (d) => hotcue(d, i)]),
  ['phones', 'Headphone cue on / off', (d) => mixer.decks[d].setCue(!mixer.decks[d].cueOn)],
  ['slip', 'Slip on / off', deckClick('.slip')],
  ['rev', 'Reverse (hold)', (d) => mixer.decks[d].setReverse(true), (d) => mixer.decks[d].setReverse(false)],
  ['brake', 'Brake', deckClick('.brake')],
  ['spin', 'Spin back', deckClick('.spin')],
  ['bpmHalf', 'BPM ÷2', deckClick('.half')],
  ['bpmDouble', 'BPM ×2', deckClick('.double')],
  ['bpmAlt', 'BPM: next reading (Alt)', deckClick('.alt-bpm')],
  ['tap', 'Tap tempo', (d) => ui[d].tapFn?.()],
  ['beat1', 'Make this beat 1', deckClick('.beat-here')],
  ['meter', 'Switch 4/4 ↔ 3/4', deckClick('.mini.meter')],
  ['keyDown', 'Key down a semitone', deckClick('.key-down'), null, true],
  ['keyUp', 'Key up a semitone', deckClick('.key-up'), null, true],
  ['keyReset', 'Key back to the track’s own', deckClick('.key-read')],
  ['keyLock', 'Key lock on / off', deckClick('.key-lock')],
  ['keyMatch', 'Key match', deckClick('.key-match')],
];

/** Every action by id ('pauseAll', 'A.play', …): { id, label, group, down, up, repeats }. */
const ACTIONS = new Map();
for (const [id, label, down, up, repeats] of GLOBAL) ACTIONS.set(id, { id, label, group: 'global', down, up, repeats });
for (const d of DECKS) {
  for (const [id, label, down, up, repeats] of DECK) {
    ACTIONS.set(`${d}.${id}`, { id: `${d}.${id}`, label, group: d, deck: d, down: () => down(d), up: up && (() => up(d)), repeats });
  }
}

// ---------------------------------------------------------------- bindings

let binds = {}; // action id -> combo
let byCombo = new Map(); // combo -> action id

function load() {
  try {
    binds = JSON.parse(store.get(STORE_KEY, '{}')) || {};
  } catch {
    binds = {};
  }
  for (const id of Object.keys(binds)) if (!ACTIONS.has(id) || !binds[id]) delete binds[id];
  byCombo = new Map(Object.entries(binds).map(([id, c]) => [c, id]));
  let offered = [];
  try {
    offered = JSON.parse(store.get(DEFAULTS_KEY, '[]')) || [];
  } catch {}
  const fresh = Object.keys(DEFAULT_BINDS).filter((id) => !offered.includes(id));
  if (!fresh.length) return;
  for (const id of fresh) if (!binds[id] && !byCombo.has(DEFAULT_BINDS[id])) binds[id] = DEFAULT_BINDS[id];
  save();
  store.set(DEFAULTS_KEY, JSON.stringify([...offered, ...fresh]));
}

function save() {
  store.set(STORE_KEY, JSON.stringify(binds));
  byCombo = new Map(Object.entries(binds).map(([id, c]) => [c, id]));
}

/** Bind `combo` to `id` (an empty combo unbinds). A combo belongs to one action: returns the one it was taken from. */
export function setBinding(id, combo) {
  let taken = null;
  if (combo && byCombo.has(combo) && byCombo.get(combo) !== id) {
    taken = byCombo.get(combo);
    delete binds[taken];
  }
  if (combo) binds[id] = combo;
  else delete binds[id];
  save();
  return taken;
}

const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/;
const comboOf = (e) => `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.code}`;

const KEY_NAMES = {
  Space: 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  Enter: 'Enter', Tab: 'Tab', CapsLock: 'Caps Lock', PageUp: 'Page Up', PageDown: 'Page Down', Insert: 'Ins', Home: 'Home', End: 'End',
  NumpadAdd: 'Num +', NumpadSubtract: 'Num −', NumpadMultiply: 'Num ×', NumpadDivide: 'Num ÷', NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter',
};
/** "Ctrl+Shift+KeyX" -> "Ctrl + Shift + X". */
export function comboLabel(combo) {
  if (!combo) return '';
  const parts = combo.split('+');
  const code = parts.pop() || '+';
  const key = KEY_NAMES[code] || code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad(\d)$/, 'Num $1');
  return [...parts, key].join(' + ');
}

// ---------------------------------------------------------------- playing

export function setupKeyboard() {
  load();
  window.cdjDebug.keys = { set: setBinding, get: () => ({ ...binds }) }; // for tests
  const held = new Map(); // code -> release function of a hold action
  // Any text box (inputs without a type attribute too).
  const typing = (e) => e.target.closest?.('input:not([type="range"]):not([type="checkbox"]), textarea, select');

  window.addEventListener('keydown', (e) => {
    if (typing(e)) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if (document.querySelector('dialog[open]')) return; // a dialog has the keyboard (the editor among them)
    const id = byCombo.get(comboOf(e));
    const a = id && ACTIONS.get(id);
    if (!a) return;
    e.preventDefault();
    if (a.deck && !activeDecks().includes(a.deck)) return; // C and D only with four decks
    if (e.repeat && !a.repeats) return;
    if (a.up) {
      if (held.has(e.code)) return;
      held.set(e.code, a.up);
    }
    a.down();
  });
  window.addEventListener('keyup', (e) => {
    // A bound Space mustn't also press the button that has focus (buttons click on Space's keyup).
    if (!typing(e) && byCombo.has(comboOf(e))) e.preventDefault();
    const up = held.get(e.code);
    held.delete(e.code);
    up?.();
  });
  // A key released while another window has focus never reports keyup: don't leave a nudge or a cue held.
  window.addEventListener('blur', () => {
    for (const up of held.values()) up();
    held.clear();
    for (const d of Object.values(mixer.decks)) d.endBend();
  });

  setupEditor();
}

// ---------------------------------------------------------------- the editor (the ? dialog)

function setupEditor() {
  const dlg = $('#helpDialog');
  const list = $('#kbList');
  let tab = 'global';
  let capturing = null; // the key box waiting for a key

  const render = () => {
    pick($$('#kbTabs button'), (b) => b.dataset.group === tab);
    list.innerHTML = [...ACTIONS.values()]
      .filter((a) => a.group === tab)
      .map((a) => `<div class="kb-row"><span class="kb-name">${escapeHtml(a.label)}</span>` +
        `<button type="button" class="kb-key${binds[a.id] ? '' : ' unset'}" data-id="${a.id}">${binds[a.id] ? escapeHtml(comboLabel(binds[a.id])) : 'Not set'}</button>` +
        `<button type="button" class="kb-clear" data-clear="${a.id}" title="Clear" ${binds[a.id] ? '' : 'hidden'}>✕</button></div>`)
      .join('');
    const n = Object.keys(binds).length;
    $('#kbCount').textContent = n ? `${n} key${n === 1 ? '' : 's'} bound` : 'Nothing bound yet';
  };
  const stopCapture = () => {
    capturing = null;
    render();
  };

  $('#kbTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-group]');
    if (!b) return;
    tab = b.dataset.group;
    capturing = null;
    render();
  });
  list.addEventListener('click', (e) => {
    const clear = e.target.closest('[data-clear]');
    if (clear) {
      setBinding(clear.dataset.clear, '');
      return stopCapture();
    }
    const key = e.target.closest('.kb-key');
    if (!key) return;
    if (capturing === key.dataset.id) return stopCapture();
    render();
    capturing = key.dataset.id;
    const el = $(`.kb-key[data-id="${capturing}"]`, list);
    el.textContent = 'Press a key…';
    el.classList.add('listening');
  });
  // While a box is listening, the next key (with its modifiers) is the binding.
  dlg.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (MODIFIER_CODES.test(e.code)) return; // wait for the key itself
    if (e.code === 'Escape') return stopCapture();
    if ((e.code === 'Backspace' || e.code === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      setBinding(capturing, '');
      return stopCapture();
    }
    if (e.code === 'F11') return toast('F11 is kept for fullscreen.', 'error');
    const combo = comboOf(e);
    const taken = setBinding(capturing, combo);
    if (taken) {
      const t = ACTIONS.get(taken);
      toast(`${comboLabel(combo)} moved here from “${t.deck ? `Deck ${t.deck}: ` : ''}${t.label}”.`);
    }
    stopCapture();
  }, true);
  $('#kbClearAll').addEventListener('click', () => {
    if (!Object.keys(binds).length) return;
    binds = {};
    save();
    stopCapture();
    toast('All keys cleared.');
  });
  dlg.addEventListener('close', () => (capturing = null));
  $('#helpBtn').addEventListener('click', () => {
    render();
    dlg.showModal();
  });
  render();
}
