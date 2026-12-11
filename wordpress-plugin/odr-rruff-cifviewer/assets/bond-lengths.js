// The metrics view's Interatomic distances tab: a histogram of the distances from an element (picked in
// the periodic table above it, Si to start) to every atom within 4 A across AMCSD, from
// data/bond_lengths.json (scripts/distance_histograms.js, from the CSV scripts/distance_upload.js
// --csv writes). Only sites at least 90% that element are counted, and each pair is counted from
// both ends. The neighbours are listed under the chart: a click shows only those picked.
//
// metrics-page.js calls BondLengths.render(box, data, afterBuild) with the tab's box and the
// loaded file; it returns the chart's redraw.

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
// The element shown; a pick in the periodic table changes it.
let ELEMENT = 'Si';
// The periodic table's layout, row by row (* and ** mark where the lanthanides and actinides go;
// D, deuterium, has its own sites in AMCSD, so it sits beside H).
const LAYOUT = [
  'H,D,,,,,,,,,,,,,,,,He', 'Li,Be,,,,,,,,,,,B,C,N,O,F,Ne', 'Na,Mg,,,,,,,,,,,Al,Si,P,S,Cl,Ar',
  'K,Ca,Sc,Ti,V,Cr,Mn,Fe,Co,Ni,Cu,Zn,Ga,Ge,As,Se,Br,Kr', 'Rb,Sr,Y,Zr,Nb,Mo,Tc,Ru,Rh,Pd,Ag,Cd,In,Sn,Sb,Te,I,Xe',
  'Cs,Ba,*,Hf,Ta,W,Re,Os,Ir,Pt,Au,Hg,Tl,Pb,Bi,Po,At,Rn', 'Fr,Ra,**,Rf,Db,Sg,Bh,Hs,Mt,Ds,Rg,Cn,Nh,Fl,Mc,Lv,Ts,Og',
  ',,,,,,,,,,,,,,,,,', ',,La,Ce,Pr,Nd,Pm,Sm,Eu,Gd,Tb,Dy,Ho,Er,Tm,Yb,Lu,', ',,Ac,Th,Pa,U,Np,Pu,Am,Cm,Bk,Cf,Es,Fm,Md,No,Lr,',
];
// Each neighbour keeps one colour, by how common it is: the most common in the page's blue, the
// next six in colours that stay apart from it, the rest from EXTRA (grey when lumped as "other").
const COLORS = ['#2b6cb0', '#e08a3c', '#3a9d6e', '#c4526a', '#8a6cc4', '#9a8a3a', '#4aa3b8'];
const EXTRA = ['#7a5230', '#5f7f2a', '#b05fa0', '#3f6f8f', '#c07a7a', '#6a6a9a', '#8f8f3f', '#4f8f6f'];
const OTHER = '#a0a0a0';
const colorOf = rank => (rank < COLORS.length ? COLORS[rank] : EXTRA[(rank - COLORS.length) % EXTRA.length]);
// Kept between renders, so going to another tab and back keeps what was picked.
// width: the bin width in A (a whole number of the data's 0.001 A bins); custom: whether it came
// from the Custom box.
// The Explore table's: bar (the bar clicked, { lo, hi } in A), filter, search, sort and page.
const state = {
  ima: true, width: 0.02, custom: false, log: false, from: 0, to: 4, picked: new Set(),
  bar: null, filter: 'chart', search: '', sort: { key: 'code', dir: 1 }, page: 0,
};
// Each element's atom pairs, for the Explore table: data/bond_pairs/<element>.json.gz (from
// scripts/distance_histograms.js --pairs; the plugin passes odrRruffCifViewer.bondPairsUrl, the
// folder), fetched when the element is first shown and kept. They're gzipped; a server that
// sends them already unzipped (Content-Encoding: gzip) works too.
const pairCache = new Map();
function loadPairs(el) {
  if (pairCache.has(el)) return pairCache.get(el).promise;
  const base = (window.odrRruffCifViewer || {}).bondPairsUrl || 'wordpress-plugin/odr-rruff-cifviewer/data/bond_pairs/';
  const entry = { data: null };
  entry.promise = fetch(`${base}${encodeURIComponent(el)}.json.gz`)
    .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.arrayBuffer(); })
    .then(buf => {
      const bytes = new Uint8Array(buf);
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
      return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    })
    .then(text => { entry.data = JSON.parse(text); })
    .catch(err => { pairCache.delete(el); throw err; });
  pairCache.set(el, entry);
  return entry.promise;
}
// A record's page in the AMCSD database: an ODR search for its AMCSD code (field 7191) in the
// database (datatype 771), the key base64url-encoded JSON, shown in theme 2187.
const AMCSD_RECORD_URL = 'https://www.rruff.net/odr/amcsd#/odr/search/display/2187/';
const amcsdRecordUrl = code => AMCSD_RECORD_URL + btoa(JSON.stringify({ 7191: String(code), dt_id: '771' }))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// The draw of the box shown, so a redraw (on a resize) always reaches the current element's.
let currentDraw = null;

// A distance to at most 3 decimals, with no trailing zeros (1.62, 1.625).
const fmtA = v => String(+v.toFixed(3));

function niceTicks(max) {
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(m => m >= raw);
  const out = [];
  for (let t = 0; t <= max; t += step) out.push(t);
  return out;
}

// afterBuild: called after each build of the box (metrics-page.js adds its Enlarge button).
function render(box, data, afterBuild) {
  if (!data.counts[ELEMENT]) ELEMENT = data.counts.Si ? 'Si' : Object.keys(data.counts)[0];
  const counts = data.counts[ELEMENT] || {};
  box.innerHTML = `
    <div class="chartControls">
      <label><input type="checkbox" class="ima"> IMA minerals</label>
      Bin <span class="seg bins"></span>
      <label class="custom">Custom <input type="number" class="customBin" min="0.001" max="4" step="0.001" placeholder="0.025"> Å</label>
      Count scale <span class="seg scales"></span>
      <label>From <input type="number" class="from" step="0.1" min="0" max="4"> to <input type="number" class="to" step="0.1" min="0" max="4"> Å</label>
      <button type="button" class="zoomOut" hidden>Zoom out</button>
    </div>
    <svg viewBox="0 0 1000 320" role="img" aria-label="Histogram of distances from ${ELEMENT}"></svg>
    <div class="neighbours">
      <div class="head"><strong>Neighbours of ${ELEMENT}</strong><span class="hint"></span><button type="button" class="showAll">Show all</button></div>
      <div class="legend"></div>
    </div>
    <div class="info"></div>`;
  const q = sel => box.querySelector(sel);

  // The periodic table, in its own box above the chart's: elements with distances are buttons (the
  // one shown marked), the rest greyed out. A pick shows that element from the start: all
  // neighbours, 0-4 A, the whole table.
  box.parentElement.querySelectorAll('.ptableBox').forEach(el => el.remove());
  const ptBox = document.createElement('div');
  ptBox.className = 'ptableBox';
  ptBox.innerHTML = '<div class="ptable" role="group" aria-label="Pick an element"></div>';
  box.before(ptBox);
  const pt = ptBox.querySelector('.ptable');
  for (const row of LAYOUT) for (const sym of row.split(',')) {
    if (!sym || sym.startsWith('*')) {
      const gap = document.createElement('div');
      gap.className = 'gap';
      gap.textContent = sym;
      pt.appendChild(gap);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pel' + (sym === ELEMENT ? ' on' : '');
    b.textContent = sym;
    b.disabled = !data.counts[sym];
    if (data.counts[sym]) {
      const n = Object.values(data.counts[sym]).reduce((s, p) => s + p.all.reduce((a, [, v]) => a + v, 0), 0);
      b.title = `${sym}: ${n.toLocaleString()} distances${data.radii && data.radii[sym] ? `, bonding radius ${data.radii[sym]} Å` : ''}`;
    } else b.title = `${sym}: no sites at least 90% ${sym}`;
    b.addEventListener('click', () => {
      if (sym === ELEMENT) return;
      ELEMENT = sym;
      // From/To stay, so a zoomed-in chart stays zoomed in on the new element.
      Object.assign(state, { bar: null, filter: 'chart', search: '', page: 0 });
      state.picked.clear();
      render(box, data, afterBuild);
    });
    pt.appendChild(b);
  }

  const key = () => (state.ima ? 'ima' : 'all');
  q('.ima').checked = state.ima;
  q('.from').value = state.from;
  q('.to').value = state.to;
  if (state.custom) {
    q('.customBin').value = fmtA(state.width);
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
  seg('.bins', [['0.01 Å', 0.01], ['0.02', 0.02], ['0.05', 0.05], ['0.1', 0.1]], () => (state.custom ? null : state.width), v => {
    state.width = v;
    state.custom = false;
    q('.customBin').value = '';
    q('.custom').classList.remove('on');
  });
  seg('.scales', [['Linear', false], ['Log', true]], () => state.log, v => { state.log = v; });

  // A custom width is rounded to whole 0.001 A bins, the finest the counts have.
  q('.customBin').addEventListener('input', () => {
    const v = Number(q('.customBin').value);
    if (!(v > 0)) return;
    state.width = +(Math.max(1, Math.round(v / data.bin)) * data.bin).toFixed(3);
    state.custom = true;
    q('.custom').classList.add('on');
    box.querySelectorAll('.bins button').forEach(b => b.classList.remove('on'));
    draw();
  });
  q('.customBin').addEventListener('change', () => {
    if (Number(q('.customBin').value) > 0) q('.customBin').value = fmtA(state.width);
  });
  q('.ima').addEventListener('change', () => { state.ima = q('.ima').checked; fillNeighbours(); draw(); });
  for (const end of ['from', 'to']) q(`.${end}`).addEventListener('input', () => { state[end] = Number(q(`.${end}`).value); draw(); });
  // Picking a neighbour (or Show all) starts again from the whole 0-4 A.
  const resetRange = () => { state.from = 0; state.to = data.max; q('.from').value = 0; q('.to').value = data.max; };
  q('.showAll').addEventListener('click', () => { state.picked.clear(); resetRange(); fillNeighbours(); draw(); });

  // Dragging across the chart zooms in on those distances (as From/To), and Zoom out goes back to
  // the whole 0-4 A. A drag starts once the pointer has moved a few pixels, so a plain click
  // lists the bar under it instead. view is where draw() last put the axis and bars.
  const svg = q('svg');
  let view = null, drag = null, dragged = false;
  const xOf = e => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; return p.matrixTransform(svg.getScreenCTM().inverse()).x; };
  const clampX = x => Math.min(view.L + view.pw, Math.max(view.L, x));
  const distAt = x => view.from + ((clampX(x) - view.L) / view.pw) * (view.to - view.from);
  const setRange = (from, to) => {
    state.from = from; state.to = to;
    q('.from').value = from; q('.to').value = to;
    draw();
  };
  q('.zoomOut').addEventListener('click', () => setRange(0, data.max));
  svg.addEventListener('pointerdown', e => { if (!e.button && view) drag = { x0: clampX(xOf(e)), id: e.pointerId, rect: null }; });
  svg.addEventListener('pointermove', e => {
    if (!drag) return;
    const x = clampX(xOf(e));
    if (!drag.rect) {
      if (Math.abs(x - drag.x0) < 5) return;
      drag.rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      drag.rect.setAttribute('class', 'zoomSel');
      drag.rect.setAttribute('y', view.T);
      drag.rect.setAttribute('height', view.ph);
      svg.appendChild(drag.rect);
      svg.setPointerCapture(drag.id);
    }
    drag.rect.setAttribute('x', Math.min(x, drag.x0));
    drag.rect.setAttribute('width', Math.abs(x - drag.x0));
  });
  const endDrag = e => {
    if (!drag) return;
    const { x0, rect } = drag;
    drag = null;
    if (!rect) return;
    rect.remove();
    dragged = true;
    setTimeout(() => { dragged = false; });
    if (e.type !== 'pointerup') return;
    const x = clampX(xOf(e));
    const a = distAt(Math.min(x, x0)), b = distAt(Math.max(x, x0));
    setRange(Math.floor(a * 1000) / 1000, Math.ceil(b * 1000) / 1000);
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('click', e => {
    if (dragged || !view) return;
    const x = xOf(e);
    if (x < view.L || x > view.L + view.pw) return;
    const i = Math.min(view.nBins - 1, Math.floor((x - view.L) / view.slot));
    const lo = view.from + i * view.width;
    state.bar = { lo, hi: Math.min(view.to, lo + view.width) };
    state.filter = 'bar';
    state.page = 0;
    draw();
    ex.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // --- Explore the data: every atom pair on the chart (its neighbours, From/To and the IMA box),
  // in a table like the other tabs' (a search, a filter, sortable columns, 100 a page), from
  // data/bond_lengths_pairs.json. Clicking a bar filters it to that bar; Bonded / Not bonded go by
  // the element's bonding radius. A record opens on its AMCSD page. ---
  const radius = (data.radii || {})[ELEMENT];
  box.parentElement.querySelectorAll('.bondExplorer').forEach(el => el.remove());
  const ex = document.createElement('div');
  ex.className = 'bondExplorer';
  ex.innerHTML = `<h2>Explore the data</h2>
    <div class="exControls">
      <input type="search" class="exSearch" placeholder="Search record, mineral, atom pair">
      <select class="exFilter"></select>
      <button type="button" class="exShowAll">Show all</button>
    </div>
    <p class="exCount"></p>
    <div class="exTableWrap"><table class="exTable"><thead></thead><tbody></tbody></table></div>
    <div class="exPager"><button type="button" class="exPrev">Previous</button><span class="exPage"></span><button type="button" class="exNext">Next</button></div>`;
  box.after(ex);
  const e$ = sel => ex.querySelector(sel);
  e$('.exSearch').value = state.search;
  e$('.exSearch').addEventListener('input', () => { state.search = e$('.exSearch').value; state.page = 0; updateExplorer(); });
  e$('.exFilter').addEventListener('change', () => {
    state.filter = e$('.exFilter').value;
    if (state.filter !== 'bar') state.bar = null;
    state.page = 0;
    draw();
  });
  e$('.exShowAll').addEventListener('click', () => {
    state.search = ''; e$('.exSearch').value = '';
    state.filter = 'chart'; state.bar = null; state.page = 0;
    draw();
  });
  e$('.exPrev').addEventListener('click', () => { state.page--; updateExplorer(); });
  e$('.exNext').addEventListener('click', () => { state.page++; updateExplorer(); });
  e$('thead').addEventListener('click', e => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    state.sort = { key: th.dataset.sort, dir: state.sort.key === th.dataset.sort ? -state.sort.dir : 1 };
    state.page = 0;
    updateExplorer();
  });

  // Every atom pair from the element, flattened once from the file.
  const allRows = () => {
    const pairsData = pairCache.get(ELEMENT).data;
    if (pairsData.rows) return pairsData.rows;
    const rows = [];
    for (const [nb, bins] of Object.entries(pairsData.pairs || {})) {
      for (const [k, list] of Object.entries(bins)) {
        for (let j = 0; j < list.length; j += 5) {
          const [code, mineral, uuid, ima] = pairsData.records[list[j]];
          const d = list[j + 3];
          rows.push({ code, mineral, uuid, ima, nb, k: Number(k), pair: `${list[j + 1]}–${list[j + 2]}`, d, n: list[j + 4], bonded: radius ? d <= radius : null });
        }
      }
    }
    // In record order (then distance) once, so the table's first order needs no sort.
    rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) || a.d - b.d);
    pairsData.rows = rows;
    return rows;
  };

  const collator = new Intl.Collator(undefined, { numeric: true });
  const COLUMNS = [['code', 'Record'], ['mineral', 'Mineral'], ['pair', 'Atom pair'], ['nb', 'Neighbour'], ['d', 'Distance (Å)'], ['bonded', 'Bonded'], ['n', 'Times']];
  const PAGE_SIZE = 100;
  let shownRows = [], shownKey = '';
  function updateExplorer() {
    box.querySelectorAll('.lengthBin').forEach(g => g.classList.toggle('active', Boolean(state.bar) && Math.abs(Number(g.dataset.lo) - state.bar.lo) < 1e-9));
    if (!state.bar && state.filter === 'bar') state.filter = 'chart';
    const range = state.bar ? `${fmtA(state.bar.lo)}–${fmtA(state.bar.hi)} Å` : '';
    const options = [['chart', 'Everything on the chart']];
    if (radius) options.push(['bonded', `Bonded: within ${ELEMENT}'s bonding radius (${radius} Å)`], ['notBonded', `Not bonded: beyond ${radius} Å`]);
    if (state.bar) options.push(['bar', `The bar clicked: ${range}`]);
    const select = e$('.exFilter');
    select.innerHTML = options.map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
    select.value = state.filter;
    const el = ELEMENT, pairsData = pairCache.has(el) ? pairCache.get(el).data : null;
    if (!pairsData) {
      e$('.exCount').textContent = `Loading the ${el} atom pairs…`;
      e$('tbody').innerHTML = '';
      loadPairs(el).then(() => { if (ex.isConnected && ELEMENT === el) updateExplorer(); })
        .catch(err => { if (ELEMENT === el) e$('.exCount').textContent = `Couldn't load the ${el} atom pairs (${err.message}).`; });
      return;
    }
    const step = pairsData.bin;
    const key = JSON.stringify([view.from, view.to, view.neighbours, state.ima, state.filter, state.bar, state.search, state.sort]);
    if (key !== shownKey) {
      shownKey = key;
      const nbs = new Set(view.neighbours);
      const words = state.search.toLowerCase().split(/\s+/).filter(Boolean);
      const [lo, hi] = state.filter === 'bar' ? [state.bar.lo, state.bar.hi] : [view.from, view.to];
      shownRows = allRows().filter(r => {
        const d0 = r.k * step;
        if (!nbs.has(r.nb) || (state.ima && !r.ima) || d0 < lo - 1e-9 || d0 >= hi - 1e-9) return false;
        if (state.filter === 'bonded' && !r.bonded) return false;
        if (state.filter === 'notBonded' && r.bonded) return false;
        if (words.length) {
          const text = `${r.code} ${r.mineral} ${r.pair}`.toLowerCase();
          if (!words.every(w => text.includes(w))) return false;
        }
        return true;
      });
      const { key: sk, dir } = state.sort;
      const val = r => (sk === 'bonded' ? (r.bonded ? 1 : 0) : r[sk]);
      // A Collator is much faster than localeCompare over a few hundred thousand rows; the codes
      // are zero-padded, so they compare as plain strings.
      const text = typeof (shownRows[0] || {})[sk] === 'string';
      if (sk === 'code') { if (dir < 0) shownRows.reverse(); } else shownRows.sort((a, b) => (text ? collator.compare(a[sk], b[sk]) : val(a) - val(b)) * dir
        || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) || a.d - b.d);
    }
    const rows = shownRows;
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    state.page = Math.min(Math.max(0, state.page), pages - 1);
    const records = new Set(rows.map(r => r.code)).size;
    const count = rows.reduce((s, r) => s + r.n, 0);
    const label = select.selectedOptions[0] ? select.selectedOptions[0].textContent : '';
    e$('.exCount').textContent = `${label}: ${count.toLocaleString()} distances, ${rows.length.toLocaleString()} atom pairs from ${records.toLocaleString()} records${state.ima ? ' (IMA minerals only)' : ''}`;
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const { key: sk, dir } = state.sort;
    e$('thead').innerHTML = '<tr>' + COLUMNS.map(([k, label]) => `<th data-sort="${k}">${label}${k === sk ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + '</tr>';
    e$('tbody').innerHTML = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE).map(r => '<tr>'
      + `<td><a href="${amcsdRecordUrl(r.code)}" target="_blank" rel="noopener" title="Open in the AMCSD database">${esc(r.code)}</a></td>`
      + `<td>${esc(r.mineral)}</td><td>${esc(r.pair)}</td><td>${esc(r.nb)}</td><td class="num">${r.d.toFixed(3)}</td>`
      + `<td${r.bonded === false ? ' class="no"' : ''}>${r.bonded === null ? '' : r.bonded ? 'yes' : 'no'}</td><td class="num">${r.n}</td></tr>`).join('');
    e$('.exPage').textContent = `Page ${state.page + 1} of ${pages.toLocaleString()}`;
    e$('.exPrev').disabled = state.page === 0;
    e$('.exNext').disabled = state.page >= pages - 1;
  }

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
    const k = key(), width = state.width;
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
    view = { L, pw, T, ph, from, to, slot, width, nBins, neighbours: series.flat() };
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
    // The element's bonding radius: neighbours further away aren't bonded.
    const radius = (data.radii || {})[ELEMENT];
    const radiusLine = () => {
      if (!(radius >= from && radius <= to)) return '';
      const rx = L + ((radius - from) / (to - from)) * pw;
      return `<line class="radius" x1="${rx}" x2="${rx}" y1="${T}" y2="${T + ph}"/><text class="radiusLabel" x="${rx + 4}" y="${T + 12}">bonding radius ${radius} Å</text>`;
    };
    for (let i = 0; i < nBins; i++) {
      const lo = from + i * width, hi = lo + width;
      const detail = series.length === 1 ? '' : names.map((nm, s) => (stacks[s][i] ? `\n${ELEMENT}–${nm}: ${stacks[s][i].toLocaleString()}` : '')).join('');
      let g = `<g class="lengthBin" data-lo="${lo}"><title>${fmtA(lo)}–${fmtA(hi)} Å: ${sums[i].toLocaleString()}${detail}</title><rect class="hit" x="${L + i * slot}" y="${T}" width="${slot}" height="${ph}"/>`;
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
    q('svg').innerHTML = parts.join('') + radiusLine();
    const total = sums.reduce((a, b) => a + b, 0);
    q('.info').textContent = `${picked.length ? picked.map(nb => `${ELEMENT}–${nb}`).join(', ') : `${ELEMENT} to every neighbour`}: ${total.toLocaleString()} distances shown${k === 'ima' ? ', from records linked to an IMA mineral' : ''}. Click a bar to list its atom pairs below; drag across the chart to zoom in.`;
    q('.zoomOut').hidden = from <= 0 && to >= data.max;
    updateExplorer();
  }

  fillNeighbours();
  currentDraw = draw;
  if (afterBuild) afterBuild();
  draw();
  return () => currentDraw && currentDraw();
}

return { render, get element() { return ELEMENT; } };
})();
