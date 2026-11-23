// Set review: how a night went, from its history — tempo and energy across the set, the key of
// each track, and how every transition sat (how far apart the beats were, whether the keys
// fit, vocals over vocals). Nobody else measures this; the beat-match meter already does.
import { camelot, keyName, hasKey } from '../key.js';
import { api, escapeHtml, fmtTime } from './core.js';
import { setReviewOpener } from './library.js';

// Status: always an icon and a word beside the colour.
const STATUS = {
  good: { color: '#0ca30c', icon: '●' },
  warning: { color: '#fab219', icon: '▲' },
  critical: { color: '#d03b3b', icon: '■' },
};
const beatStatus = (ms) => (ms == null ? null : ms <= 10 ? ['good', 'tight'] : ms <= 25 ? ['warning', 'loose'] : ['critical', 'off']);
const keyStatus = (fit) => (!fit ? null : fit === 'clash' ? ['critical', 'clash'] : fit === 'adjacent' ? ['warning', 'one step'] : ['good', fit === 'same' ? 'same key' : 'relative']);
const badge = (s) => (s ? `<span class="rv-status" style="--st:${STATUS[s[0]].color}"><i>${STATUS[s[0]].icon}</i>${escapeHtml(s[1])}</span>` : '<span class="muted">—</span>');

/** A step line across the night: one value per track, held until the next one starts. */
function lineChart(points, { title, unit, min, max, end, fmt = (v) => String(v) }) {
  const W = 640;
  const H = 150;
  const L = 40;
  const R = 12;
  const T = 10;
  const B = 22;
  const usable = points.filter((p) => p.v != null);
  if (usable.length < 2) return `<section class="rv-chart"><h3>${escapeHtml(title)}</h3><p class="muted small">Not enough tracks with a ${escapeHtml(unit)} to draw.</p></section>`;
  const lo = Math.floor(min ?? Math.min(...usable.map((p) => p.v)) - 2);
  const hi = Math.ceil(max ?? Math.max(...usable.map((p) => p.v)) + 2);
  const x = (t) => L + ((W - L - R) * t) / (end || 1);
  const y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo || 1));
  // Clean ticks: 4 or 5 of them.
  const span = hi - lo;
  const step = [1, 2, 5, 10, 20, 50].find((s) => span / s <= 5) || 100;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  let path = '';
  usable.forEach((p, i) => {
    const nx = usable[i + 1] ? x(usable[i + 1].t) : x(end);
    path += `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}H${nx.toFixed(1)}`;
  });
  const hours = [];
  for (let s = 0; s <= end; s += end > 7200 ? 1800 : end > 1800 ? 900 : 300) hours.push(s);
  return `<section class="rv-chart"><h3>${escapeHtml(title)}</h3>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(title)} across the set">
      ${ticks.map((v) => `<line class="rv-grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="rv-tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`).join('')}
      ${hours.map((s) => `<text class="rv-tick" x="${x(s)}" y="${H - 6}" text-anchor="middle">${fmtTime(s)}</text>`).join('')}
      <path class="rv-line" d="${path}"/>
      ${usable.map((p) => `<g class="rv-pt" data-tip="${escapeHtml(`${fmtTime(p.t)} · ${p.label} — ${fmt(p.v)} ${unit}`)}"><circle class="rv-hit" cx="${x(p.t)}" cy="${y(p.v)}" r="10"/><circle class="rv-dot" cx="${x(p.t)}" cy="${y(p.v)}" r="4"/></g>`).join('')}
    </svg></section>`;
}

async function openReview(sessionId) {
  const [plays, transitions] = await Promise.all([api.history.plays(sessionId), api.history.transitions(sessionId)]);
  if (!plays.length) return;
  const t0 = Date.parse(plays[0].at);
  const last = plays[plays.length - 1];
  const end = Math.max(60, (Date.parse(last.at) - t0) / 1000 + 240);
  const pts = plays.map((p) => ({ t: (Date.parse(p.at) - t0) / 1000, label: `${p.artist ? `${p.artist} – ` : ''}${p.title || 'Untitled'}`, p }));

  const measured = transitions.filter((x) => x.beatMs != null);
  const avgMs = measured.length ? measured.reduce((a, x) => a + x.beatMs, 0) / measured.length : null;
  const keyed = transitions.filter((x) => x.keyFit);
  const inKey = keyed.filter((x) => x.keyFit !== 'clash').length;
  const clash = transitions.reduce((a, x) => a + (x.clashSecs || 0), 0);
  const tile = (value, label, note = '') => `<div class="rv-tile"><b>${value}</b><span>${escapeHtml(label)}</span>${note ? `<span class="muted small">${escapeHtml(note)}</span>` : ''}</div>`;

  const dlg = document.createElement('dialog');
  dlg.className = 'dlg review-dlg';
  dlg.innerHTML = `<h2>Set review</h2>
    <p class="muted small">${escapeHtml(new Date(t0).toLocaleString())} · ${plays.length} tracks · about ${fmtTime(end)}</p>
    <div class="rv-tiles">
      ${tile(plays.length, 'tracks played')}
      ${tile(avgMs == null ? '—' : `${avgMs.toFixed(1)} ms`, 'average beat gap in mixes', avgMs == null ? 'no overlaps measured' : avgMs <= 10 ? 'tight' : avgMs <= 25 ? 'loose in places' : 'drifting')}
      ${tile(keyed.length ? `${inKey}/${keyed.length}` : '—', 'transitions in key')}
      ${tile(clash ? fmtTime(clash) : '0:00', 'vocals over vocals', clash ? 'see the table' : '')}
    </div>
    ${lineChart(pts.map((x) => ({ ...x, v: x.p.bpm ? Math.round(x.p.bpm * 10) / 10 : null })), { title: 'Tempo (track BPM)', unit: 'BPM', end, fmt: (v) => String(Math.round(v * 10) / 10) })}
    ${lineChart(pts.map((x) => ({ ...x, v: x.p.energy ?? null })), { title: 'Energy (1–10)', unit: '/10', end, min: 0, max: 10 })}
    <section class="rv-chart"><h3>Keys, in order</h3><div class="rv-keys">${pts.map((x) => `<span title="${escapeHtml(x.label)}">${hasKey(x.p.key) ? `${escapeHtml(camelot(x.p.key))} <span class="muted">${escapeHtml(keyName(x.p.key))}</span>` : '<span class="muted">?</span>'}</span>`).join('<span class="muted">→</span>')}</div></section>
    <section><h3>Transitions</h3>
      ${transitions.length ? `<table class="lib rv-table"><thead><tr><th>At</th><th>From → to</th><th class="num">Overlap</th><th class="num">Beat gap</th><th>Beats</th><th>Keys</th><th class="num">Vocal clash</th></tr></thead><tbody>
        ${transitions.map((x) => `<tr><td>${fmtTime((Date.parse(x.at) - t0) / 1000)}</td><td title="${escapeHtml(`${x.from?.title} → ${x.to?.title}`)}">${escapeHtml(x.from?.title || '?')} → ${escapeHtml(x.to?.title || '?')}</td>
          <td class="num">${fmtTime(x.secs || 0)}</td><td class="num">${x.beatMs == null ? '—' : `${x.beatMs} ms${x.worstMs != null ? ` <span class="muted">(worst ${x.worstMs})</span>` : ''}`}</td>
          <td>${badge(beatStatus(x.beatMs))}</td><td>${badge(keyStatus(x.keyFit))}</td><td class="num">${x.clashSecs ? `${x.clashSecs} s` : ''}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted small">No transitions measured (they’re measured while two decks are on air together).</p>'}
    </section>
    <section><h3>Tracks</h3><table class="lib rv-table"><thead><tr><th>At</th><th>Title</th><th>Artist</th><th class="num">BPM</th><th>Key</th><th class="num">Energy</th></tr></thead><tbody>
      ${pts.map((x) => `<tr><td>${fmtTime(x.t)}</td><td>${escapeHtml(x.p.title || '')}</td><td>${escapeHtml(x.p.artist || '')}</td><td class="num">${x.p.bpm ? Number(x.p.bpm).toFixed(1) : ''}</td><td>${hasKey(x.p.key) ? escapeHtml(camelot(x.p.key)) : ''}</td><td class="num">${x.p.energy ?? ''}</td></tr>`).join('')}
    </tbody></table></section>
    <form method="dialog" class="dlg-actions"><button class="btn">Close</button></form>
    <div class="rv-tip" hidden></div>`;
  const tip = dlg.querySelector('.rv-tip');
  dlg.addEventListener('pointerover', (e) => {
    const g = e.target.closest('.rv-pt');
    if (!g) return (tip.hidden = true);
    tip.textContent = g.dataset.tip;
    tip.hidden = false;
    const r = g.getBoundingClientRect();
    const d = dlg.getBoundingClientRect();
    tip.style.left = `${r.left - d.left + r.width / 2}px`;
    tip.style.top = `${r.top - d.top - 6}px`;
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

export function setupReview() {
  setReviewOpener(openReview);
}
