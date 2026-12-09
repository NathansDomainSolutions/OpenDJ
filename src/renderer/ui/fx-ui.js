// Effect pills, djay-style: each is an intensity bar. Tap to switch it on or off; drag across it
// to set the intensity (dragging switches it on); the small button steps the beat division.
// Keyboard: Enter or Space toggles, arrow keys move the intensity.
// A deck (and the master) shows Echo, Reverb and one slot you pick the effect for (▾).
// Roll works while it's held.
import { FX_TYPES, divLabel } from '../fx.js';
import { store, escapeHtml } from './core.js';
import { popMenu } from './menu.js';

const PICKABLE = ['gate', 'flanger', 'phaser', 'pingpong', 'crush', 'spiral', 'roll'];

/** Build the pills for `chain` into `box`. `key` names the saved choice for the pickable slot. */
export function buildFxSlots(box, chain, { key, master = false }) {
  const pickable = PICKABLE.filter((t) => chain.state[t]);
  let picked = store.get(`fxSlot-${key}`, master ? 'phaser' : 'gate');
  if (!pickable.includes(picked)) picked = pickable[0];
  const slots = ['echo', 'reverb', picked];
  const pills = [];

  const render = () => {
    for (const p of pills) p.render();
  };

  const makePill = (i) => {
    const el = document.createElement('div');
    el.className = 'fx';
    el.tabIndex = 0;
    el.setAttribute('role', 'slider');
    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', '100');
    box.append(el);
    const pill = { el, type: slots[i] };
    pill.render = () => {
      const type = pill.type;
      const t = FX_TYPES[type];
      const s = chain.state[type];
      const pct = Math.round(s.amount * 100);
      el.dataset.fx = type;
      el.classList.toggle('on', s.on);
      el.style.setProperty('--fill', `${type === 'roll' ? 100 : pct}%`);
      const pick = i === 2 ? `<button class="fx-pick" title="Pick this slot's effect">${escapeHtml(t.label)} ▾</button>` : `<span class="fx-name">${escapeHtml(t.label)}</span>`;
      const rate = t.divs ? `<button class="fx-rate" title="Beat division: click to change">${escapeHtml(divLabel(type, s.div))}</button>` : '';
      const val = type === 'roll' ? '' : `<span class="fx-val">${pct}%</span>`;
      const html = `<span class="fx-fill"></span>${pick}${rate}${val}`;
      if (el.dataset.html !== html) {
        el.innerHTML = html;
        el.dataset.html = html;
      }
      el.setAttribute('aria-label', `${t.label} intensity`);
      el.setAttribute('aria-valuenow', String(pct));
      el.setAttribute('aria-valuetext', `${pct}%, ${s.on ? 'on' : 'off'}`);
      el.title = `${t.label}: ${type === 'roll' ? 'hold to loop a slice; let go and the track carries on where it would have been.' : 'tap to switch on or off, drag across to set the intensity.'}`;
    };
    const setAmount = (v) => {
      chain.set(pill.type, { amount: Math.min(1, Math.max(0, v)), on: true });
      render();
    };
    const toggle = () => {
      chain.set(pill.type, { on: !chain.state[pill.type].on });
      render();
    };
    let press = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.fx-rate, .fx-pick') || e.button !== 0) return;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
      press = { x: e.clientX, dragging: false };
      if (pill.type === 'roll') {
        chain.set('roll', { on: true });
        render();
      }
    });
    el.addEventListener('pointermove', (e) => {
      if (!press || pill.type === 'roll') return;
      if (!press.dragging && Math.abs(e.clientX - press.x) < 4) return; // a tap, so far
      press.dragging = true;
      el.classList.add('dragging');
      const r = el.getBoundingClientRect();
      setAmount((e.clientX - r.left) / r.width);
    });
    const release = () => {
      if (!press) return;
      if (pill.type === 'roll') chain.set('roll', { on: false });
      else if (!press.dragging) toggle();
      press = null;
      el.classList.remove('dragging');
      render();
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', () => {
      if (pill.type === 'roll') chain.set('roll', { on: false });
      press = null;
      el.classList.remove('dragging');
      render();
    });
    el.addEventListener('keydown', (e) => {
      const s = chain.state[pill.type];
      if (pill.type === 'roll' && (e.key === 'Enter' || e.key === ' ')) {
        if (!e.repeat && !s.on) chain.set('roll', { on: true });
        render();
      } else if (e.key === 'Enter' || e.key === ' ') toggle();
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setAmount(s.amount + 0.05);
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setAmount(s.amount - 0.05);
      else return;
      e.preventDefault();
      e.stopPropagation(); // don't also move the crossfader or toggle playback
    });
    el.addEventListener('keyup', (e) => {
      if (pill.type !== 'roll' || (e.key !== 'Enter' && e.key !== ' ')) return;
      chain.set('roll', { on: false });
      render();
    });
    el.addEventListener('blur', () => {
      if (pill.type === 'roll' && chain.state.roll?.on) {
        chain.set('roll', { on: false });
        render();
      }
    });
    el.addEventListener('click', (e) => {
      const rate = e.target.closest('.fx-rate');
      if (rate) {
        const t = FX_TYPES[pill.type];
        const s = chain.state[pill.type];
        const divs = t.divs;
        chain.set(pill.type, { div: divs[(divs.indexOf(s.div) + 1) % divs.length] });
        render();
        return;
      }
      const pick = e.target.closest('.fx-pick');
      if (pick) {
        popMenu(pick, pickable.map((type) => ({
          label: FX_TYPES[type].label,
          checked: type === pill.type,
          onClick: () => {
            if (type === pill.type) return;
            if (chain.state[pill.type].on) chain.set(pill.type, { on: false });
            pill.type = type;
            store.set(`fxSlot-${key}`, type);
            render();
          },
        })));
      }
    });
    pills.push(pill);
  };
  slots.forEach((_, i) => makePill(i));
  render();
  return { render };
}
