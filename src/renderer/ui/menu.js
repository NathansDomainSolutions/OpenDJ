// A small pop-up menu by an element: hot cue options, effect pickers, library and playlist actions.
// Items: { label, onClick, checked?, disabled?, title? } | { separator: true } | { heading }
//        | { swatches: [css colours], current, onPick } | { input, value, placeholder, onEnter }
import { escapeHtml } from './core.js';

let open = null;

export function closeMenu() {
  open?.remove();
  open = null;
}

/** Open a menu next to `anchor` (an element, or { x, y } in page pixels). */
export function popMenu(anchor, items, { className = '' } = {}) {
  closeMenu();
  const el = document.createElement('div');
  el.className = `pop-menu ${className}`;
  el.setAttribute('role', 'menu');
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      el.append(Object.assign(document.createElement('hr'), { className: 'pm-sep' }));
    } else if (item.heading) {
      el.insertAdjacentHTML('beforeend', `<div class="pm-head">${escapeHtml(item.heading)}</div>`);
    } else if (item.swatches) {
      const row = document.createElement('div');
      row.className = 'pm-swatches';
      for (const c of item.swatches) {
        const b = document.createElement('button');
        b.className = `pm-swatch${c === item.current ? ' on' : ''}`;
        b.style.background = c;
        b.title = c;
        b.addEventListener('click', () => {
          closeMenu();
          item.onPick(c);
        });
        row.append(b);
      }
      el.append(row);
    } else if (item.input) {
      const f = document.createElement('input');
      f.className = 'field pm-input';
      f.value = item.value ?? '';
      f.placeholder = item.placeholder ?? '';
      f.addEventListener('keydown', (e) => {
        e.stopPropagation(); // keep deck shortcuts out of the text box
        if (e.key === 'Enter') {
          closeMenu();
          item.onEnter(f.value);
        } else if (e.key === 'Escape') closeMenu();
      });
      el.append(f);
      requestAnimationFrame(() => f.focus());
    } else {
      const b = document.createElement('button');
      b.className = `pm-item${item.checked ? ' on' : ''}`;
      b.setAttribute('role', 'menuitem');
      b.disabled = !!item.disabled;
      if (item.title) b.title = item.title;
      b.innerHTML = `<span class="pm-check">${item.checked ? '✓' : ''}</span>${escapeHtml(item.label)}`;
      b.addEventListener('click', () => {
        closeMenu();
        item.onClick?.();
      });
      el.append(b);
    }
  }
  document.body.append(el);
  // Place it under the anchor (above if there's no room), inside the window.
  const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const m = el.getBoundingClientRect();
  const x = Math.min(window.innerWidth - m.width - 6, Math.max(6, r.left));
  const y = r.bottom + m.height + 6 < window.innerHeight ? r.bottom + 4 : Math.max(6, r.top - m.height - 4);
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  open = el;
  return el;
}

window.addEventListener('pointerdown', (e) => {
  if (open && !open.contains(e.target)) closeMenu();
}, true);
window.addEventListener('keydown', (e) => {
  if (open && e.key === 'Escape') closeMenu();
});
window.addEventListener('blur', closeMenu);
