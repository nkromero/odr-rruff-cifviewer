// The metrics view's Bond lengths tab: a histogram of the distances from silicon to every atom
// within 4 A across AMCSD, from data/bond_lengths.json (scripts/distance_histograms.js, from the
// CSV scripts/distance_upload.js --csv writes). Only sites at least 90% Si are counted, and each
// pair is counted from both ends. The neighbours are listed under the chart: a click shows only
// those picked. Only Si for now; the file can hold other elements too.
//
// metrics-page.js calls BondLengths.render(box, data) with the tab's box and the loaded file; it
// returns the chart's redraw.

// Both metrics charts (this one and the charge histogram) are drawn at their real size in
// pixels, so their text keeps its size: as wide as the box and `height` tall, or filling the
// window's height when enlarged.
const chartSize = (svg, height) => {
  const W = Math.round(svg.clientWidth) || 1000;
  const H = svg.closest('.big') ? Math.max(300, Math.round(svg.clientHeight)) : height;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  return [W, H];
};
const BondLengths = (() => {
const ELEMENT = 'Si';
// Each neighbour keeps one colour, by how common it is: the most common in the page's blue, the
// next six in colours that stay apart from it, the rest from EXTRA (grey when lumped as "other").
const COLORS = ['#2b6cb0', '#e08a3c', '#3a9d6e', '#c4526a', '#8a6cc4', '#9a8a3a', '#4aa3b8'];
const EXTRA = ['#7a5230', '#5f7f2a', '#b05fa0', '#3f6f8f', '#c07a7a', '#6a6a9a', '#8f8f3f', '#4f8f6f'];
const OTHER = '#a0a0a0';
const colorOf = rank => (rank < COLORS.length ? COLORS[rank] : EXTRA[(rank - COLORS.length) % EXTRA.length]);
// Kept between renders, so going to another tab and back keeps what was picked.
// step: the bin width in the data's 0.01 A bins; custom: whether it came from the Custom box.
const state = { ima: false, step: 2, custom: false, log: false, from: 0, to: 4, picked: new Set() };

function niceTicks(max) {
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(m => m >= raw);
  const out = [];
  for (let t = 0; t <= max; t += step) out.push(t);
  return out;
}

function render(box, data) {
  const counts = data.counts[ELEMENT] || {};
  box.innerHTML = `
    <div class="chartControls">
      <label><input type="checkbox" class="ima"> IMA-list minerals only</label>
      Bin <span class="seg bins"></span>
      <label class="custom">Custom <input type="number" class="customBin" min="0.01" max="4" step="0.01" placeholder="0.03"> Å</label>
      Count scale <span class="seg scales"></span>
      <label>From <input type="number" class="from" step="0.1" min="0" max="4"> to <input type="number" class="to" step="0.1" min="0" max="4"> Å</label>
    </div>
    <svg viewBox="0 0 1000 320" role="img" aria-label="Histogram of distances from ${ELEMENT}"></svg>
    <div class="neighbours">
      <div class="head"><strong>Neighbours of ${ELEMENT}</strong><span class="hint"></span><button type="button" class="showAll">Show all</button></div>
      <div class="legend"></div>
    </div>
    <div class="info"></div>`;
  const q = sel => box.querySelector(sel);
  const key = () => (state.ima ? 'ima' : 'all');
  q('.ima').checked = state.ima;
  q('.from').value = state.from;
  q('.to').value = state.to;
  if (state.custom) {
    q('.customBin').value = (state.step * data.bin).toFixed(2);
    q('.custom').classList.add('on');
  }

  // Every neighbour's total, largest first.
  const totals = () => Object.entries(counts)
    .map(([nb, p]) => [nb, p[key()].reduce((s, [, v]) => s + v, 0)]).filter(([, t]) => t).sort((a, b) => b[1] - a[1]);

  const seg = (sel, items, get, set) => {
    const el = q(sel);
    el.innerHTML = '';
    for (const [label, value] of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.classList.toggle('on', get() === value);
      button.addEventListener('click', () => { set(value); seg(sel, items, get, set); draw(); });
      el.appendChild(button);
    }
  };
  seg('.bins', [['0.01 Å', 1], ['0.02', 2], ['0.05', 5], ['0.1', 10]], () => (state.custom ? null : state.step), v => {
    state.step = v;
    state.custom = false;
    q('.customBin').value = '';
    q('.custom').classList.remove('on');
  });
  seg('.scales', [['Linear', false], ['Log', true]], () => state.log, v => { state.log = v; });

  // A custom width is rounded to whole 0.01 A bins, the finest the counts have.
  q('.customBin').addEventListener('input', () => {
    const v = Number(q('.customBin').value);
    if (!(v > 0)) return;
    state.step = Math.max(1, Math.round(v / data.bin));
    state.custom = true;
    q('.custom').classList.add('on');
    box.querySelectorAll('.bins button').forEach(b => b.classList.remove('on'));
    draw();
  });
  q('.customBin').addEventListener('change', () => {
    if (Number(q('.customBin').value) > 0) q('.customBin').value = (state.step * data.bin).toFixed(2);
  });
  q('.ima').addEventListener('change', () => { state.ima = q('.ima').checked; fillNeighbours(); draw(); });
  for (const end of ['from', 'to']) q(`.${end}`).addEventListener('input', () => { state[end] = Number(q(`.${end}`).value); draw(); });
  // Picking a neighbour (or Show all) starts again from the whole 0-4 A.
  const resetRange = () => { state.from = 0; state.to = data.max; q('.from').value = 0; q('.to').value = data.max; };
  q('.showAll').addEventListener('click', () => { state.picked.clear(); resetRange(); fillNeighbours(); draw(); });

  // Dragging across the chart zooms in on those distances (as From/To); a double-click goes back
  // to the whole 0-4 A. view is where draw() last put the axis.
  const svg = q('svg');
  let view = null, drag = null;
  const xOf = e => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; return p.matrixTransform(svg.getScreenCTM().inverse()).x; };
  const clampX = x => Math.min(view.L + view.pw, Math.max(view.L, x));
  const distAt = x => view.from + ((clampX(x) - view.L) / view.pw) * (view.to - view.from);
  const setRange = (from, to) => {
    state.from = from; state.to = to;
    q('.from').value = from; q('.to').value = to;
    draw();
  };
  svg.addEventListener('pointerdown', e => {
    if (e.button || !view) return;
    const x = clampX(xOf(e));
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('class', 'zoomSel');
    rect.setAttribute('y', view.T);
    rect.setAttribute('height', view.ph);
    svg.appendChild(rect);
    drag = { x0: x, rect };
    svg.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  svg.addEventListener('pointermove', e => {
    if (!drag) return;
    const x = clampX(xOf(e));
    drag.rect.setAttribute('x', Math.min(x, drag.x0));
    drag.rect.setAttribute('width', Math.abs(x - drag.x0));
  });
  svg.addEventListener('pointerup', e => {
    if (!drag) return;
    const x = clampX(xOf(e)), { x0, rect } = drag;
    drag = null;
    rect.remove();
    if (Math.abs(x - x0) < 5) return;
    const a = distAt(Math.min(x, x0)), b = distAt(Math.max(x, x0));
    setRange(Math.floor(a * 100) / 100, Math.ceil(b * 100) / 100);
  });
  svg.addEventListener('dblclick', () => setRange(0, data.max));

  // The list under the chart: every neighbour with its count. A click adds it to or takes it
  // out of what the chart shows; "Show all" clears the picks.
  function fillNeighbours() {
    const list = totals();
    for (const nb of [...state.picked]) if (!list.some(([n]) => n === nb)) state.picked.delete(nb);
    const legend = q('.legend');
    legend.classList.toggle('picking', state.picked.size > 0);
    legend.innerHTML = '';
    list.forEach(([nb, total], rank) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (state.picked.has(nb) ? ' on' : '');
      chip.style.setProperty('--c', state.picked.size || rank < COLORS.length ? colorOf(rank) : OTHER);
      chip.innerHTML = `<span class="sw"></span><span class="el">${nb}</span><span class="n">${total.toLocaleString()}</span>`;
      chip.title = `${ELEMENT}–${nb}: ${state.picked.has(nb) ? 'click to take it off the chart' : 'click to show it on the chart'}`;
      chip.addEventListener('click', () => {
        if (state.picked.has(nb)) state.picked.delete(nb); else state.picked.add(nb);
        resetRange();
        fillNeighbours();
        draw();
      });
      legend.appendChild(chip);
    });
    q('.hint').textContent = state.picked.size ? 'Click more to compare, or click one again to remove it.' : 'Click one to show only it.';
    q('.showAll').style.visibility = state.picked.size ? 'visible' : 'hidden';
  }

  function draw() {
    const k = key(), width = data.bin * state.step;
    const from = Math.max(0, state.from || 0);
    const to = Math.min(data.max, state.to || data.max);
    if (!(to > from)) return;
    const nBins = Math.ceil((to - from) / width - 1e-9);
    const list = totals();
    const rank = new Map(list.map(([nb], r) => [nb, r]));
    const picked = list.map(([nb]) => nb).filter(nb => state.picked.has(nb));
    // The picked neighbours, or the 7 most common and "other".
    const series = picked.length ? picked.map(nb => [nb])
      : [...list.slice(0, COLORS.length).map(([nb]) => [nb]), ...(list.length > COLORS.length ? [list.slice(COLORS.length).map(([nb]) => nb)] : [])];
    const names = series.map(nbs => (nbs.length > 1 ? 'other' : nbs[0]));
    const colors = series.map(nbs => (nbs.length > 1 ? OTHER : colorOf(rank.get(nbs[0]))));
    const stacks = series.map(nbs => {
      const a = new Array(nBins).fill(0);
      for (const nb of nbs) for (const [bin, v] of counts[nb][k]) {
        const d = bin * data.bin;
        if (d < from - 1e-9 || d >= to - 1e-9) continue;
        a[Math.min(nBins - 1, Math.floor((d - from) / width + 1e-9))] += v;
      }
      return a;
    });
    const sums = Array.from({ length: nBins }, (_, i) => stacks.reduce((s, a) => s + a[i], 0));

    const [W, H] = chartSize(q('svg'), 320);
    const L = 56, R = 8, T = 10, B = 42, pw = W - L - R, ph = H - T - B;
    const slot = pw / nBins;
    view = { L, pw, T, ph, from, to };
    const max = Math.max(1, ...sums);
    const y = state.log ? n => T + ph - (ph * Math.log10(n + 1)) / Math.log10(max + 1) : n => T + ph - (ph * n) / max;
    const ticks = state.log ? [1, 10, 100, 1000, 10000, 100000].filter(t => t <= max) : niceTicks(max);
    const parts = [];
    for (const t of ticks) parts.push(`<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text class="axis" x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${t.toLocaleString()}</text>`);
    const tick = to - from > 2 ? 0.5 : to - from > 0.8 ? 0.2 : 0.1;
    for (let v = Math.ceil(from / tick - 1e-9) * tick; v <= to + 1e-9; v += tick) {
      const cx = L + ((v - from) / (to - from)) * pw;
      parts.push(`<line class="grid" x1="${cx}" x2="${cx}" y1="${T + ph}" y2="${T + ph + 4}"/><text class="axis" x="${cx}" y="${T + ph + 18}" text-anchor="middle">${v.toFixed(1)}</text>`);
    }
    parts.push(`<text class="axis" x="${L + pw / 2}" y="${H - 4}" text-anchor="middle">distance from ${ELEMENT} (Å)</text>`);
    for (let i = 0; i < nBins; i++) {
      const lo = from + i * width, hi = lo + width;
      const detail = series.length === 1 ? '' : names.map((nm, s) => (stacks[s][i] ? `\n${ELEMENT}–${nm}: ${stacks[s][i].toLocaleString()}` : '')).join('');
      let g = `<g class="lengthBin"><title>${lo.toFixed(2)}–${hi.toFixed(2)} Å: ${sums[i].toLocaleString()}${detail}</title><rect class="hit" x="${L + i * slot}" y="${T}" width="${slot}" height="${ph}"/>`;
      // On a log scale each part's height is its share of the whole bar's.
      let base = T + ph;
      const top = sums[i] ? y(sums[i]) : T + ph;
      stacks.forEach((a, s) => {
        if (!a[i]) return;
        const h = ((T + ph - top) * a[i]) / sums[i];
        g += `<rect class="bar" style="fill:${colors[s]}" x="${L + i * slot + (slot > 3 ? 0.5 : 0)}" y="${base - h}" width="${Math.max(0.8, slot - (slot > 3 ? 1 : 0))}" height="${h}"/>`;
        base -= h;
      });
      parts.push(g + '</g>');
    }
    q('svg').innerHTML = parts.join('');
    const total = sums.reduce((a, b) => a + b, 0);
    q('.info').textContent = `${picked.length ? picked.map(nb => `${ELEMENT}–${nb}`).join(', ') : `${ELEMENT} to every neighbour`}: ${total.toLocaleString()} distances shown${k === 'ima' ? ', from records linked to an IMA mineral' : ''}. Drag across the chart to zoom in; double-click to zoom out.`;
  }

  fillNeighbours();
  draw();
  return draw;
}

return { ELEMENT, render };
})();
