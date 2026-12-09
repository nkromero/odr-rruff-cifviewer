#!/usr/bin/env node
// Histogram counts of the atom distances distance_upload.js --csv writes, for the bond length
// histograms (the metrics view's Bond lengths tab, bond-lengths.js): for each element, the
// distances from its sites that are at least MIN_OCC that element (90% unless --min-occ), split
// by the neighbour's element, in BIN A steps out to the CSV's cutoff. Counted twice over: every
// record, and only records linked to an IMA mineral.
//
//   node scripts/distance_histograms.js csvDir out.json [--min-occ 0.9] [--elements Si,Al]
//
// --elements keeps only those elements' counts (the page shows Si for now):
//   node scripts/distance_histograms.js csvDir wordpress-plugin/odr-rruff-cifviewer/data/bond_lengths.json --elements Si
//
// csvDir holds distances.csv and records.csv, and elements.json for the bonding radii. out.json is
//   { generated, bin, max, minOcc, radii: { "Si": 2.2, ... }, records: { all, ima }, counts: { "Si": { "O": { all: [[bin, n], ...], ima: [...] } } } }
// each list holding only the bins with a count.
//
// --pairs pairs.json also writes every distance counted, so the page can list what makes up a
// bar (fetched the first time a bar is clicked):
//   { bin, records: [[code, mineral, record UUID, 1 if IMA else 0], ...],
//     pairs: { "Si": { "O": { "<bin>": [record index, atom, neighbour, distance, times, record index, ...] } } } }
// (times: how often that atom pair at that distance is counted, once per copy of the neighbour).
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const BIN = 0.01;
const MAX = 4;
const [dir, out] = process.argv.slice(2);
const option = name => { const k = process.argv.indexOf(name); return k === -1 ? undefined : process.argv[k + 1]; };
const MIN_OCC = option('--min-occ') === undefined ? 0.9 : Number(option('--min-occ'));
const ELEMENTS = option('--elements') ? new Set(option('--elements').split(',').map(s => s.trim())) : null;
const PAIRS = option('--pairs');
if (!dir || !out || !(MIN_OCC > 0 && MIN_OCC <= 1)) {
  console.error('Usage: node scripts/distance_histograms.js csvDir out.json [--min-occ 0.9] [--elements Si,Al] [--pairs pairs.json]');
  process.exit(1);
}

// A CSV line's cells, quoted cells allowed.
function cells(line) {
  const row = [];
  let cell = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else cell += c;
  }
  row.push(cell);
  return row;
}

(async () => {
  const ima = new Set();
  const info = new Map();
  let recordCount = 0;
  for (const line of fs.readFileSync(path.join(dir, 'records.csv'), 'utf8').split(/\r?\n/).slice(1)) {
    if (!line) continue;
    const [id, name, imaName, uuid] = cells(line);
    recordCount++;
    if (imaName) ima.add(id);
    info.set(id, [id, name || '', uuid || '', imaName ? 1 : 0]);
  }
  // For --pairs: each record's index in its list, and every distance under element, neighbour, bin.
  const recordIndex = new Map(), pairRecords = [], pairs = {};

  const bins = Math.round(MAX / BIN);
  const counts = {};
  const seen = { all: new Set(), ima: new Set() };
  const lines = readline.createInterface({ input: fs.createReadStream(path.join(dir, 'distances.csv')), crlfDelay: Infinity });
  let header = null, n = 0;
  for await (const line of lines) {
    if (!header) { header = cells(line); continue; }
    // database_code_amcsd, Dataset, Atom, Atom Element, Atom Occupancy, Neighbour, Neighbour Element, Neighbour Occupancy, Distance
    const c = line.includes('"') ? cells(line) : line.split(',');
    if (!(Number(c[4]) >= MIN_OCC - 1e-9) || !c[3] || !c[6] || (ELEMENTS && !ELEMENTS.has(c[3]))) continue;
    const k = Math.floor(Number(c[8]) / BIN);
    if (!(k >= 0 && k < bins)) continue;
    const pair = ((counts[c[3]] ||= {})[c[6]] ||= { all: new Uint32Array(bins), ima: new Uint32Array(bins) });
    pair.all[k]++;
    seen.all.add(c[0]);
    if (PAIRS) {
      if (!recordIndex.has(c[0])) { recordIndex.set(c[0], pairRecords.length); pairRecords.push(info.get(c[0]) || [c[0], '', '', 0]); }
      const list = (((pairs[c[3]] ||= {})[c[6]] ||= {})[k] ||= new Map());
      const key = `${recordIndex.get(c[0])}|${c[2]}|${c[5]}|${c[8]}`;
      list.set(key, (list.get(key) || 0) + 1);
    }
    if (ima.has(c[0])) { pair.ima[k]++; seen.ima.add(c[0]); }
    if (++n % 1e6 === 0) console.error(`${n} distances counted`);
  }

  const sparse = a => [...a].flatMap((v, k) => (v ? [[k, v]] : []));
  // Each element's bonding radius (the RRUFF Atomic Parameters database's "Bonding radius": a
  // neighbour further away isn't bonded), from csvDir/elements.json (amcsd_pull.js writes it).
  const radii = {};
  const elementsFile = path.join(dir, 'elements.json');
  if (fs.existsSync(elementsFile)) {
    for (const e of JSON.parse(fs.readFileSync(elementsFile, 'utf8'))) {
      const r = parseFloat(e['Bonding radius']);
      if (e.Element && r > 0) radii[e.Element] = r;
    }
  } else console.error(`No ${elementsFile}, so no bonding radii`);
  const json = {
    generated: new Date().toISOString(), bin: BIN, max: MAX, minOcc: MIN_OCC, radii,
    records: { all: seen.all.size, ima: seen.ima.size, listed: recordCount },
    counts: Object.fromEntries(Object.entries(counts).sort().map(([el, byNeighbour]) => [el,
      Object.fromEntries(Object.entries(byNeighbour).sort().map(([nb, p]) => [nb, { all: sparse(p.all), ima: sparse(p.ima) }]))])),
  };
  fs.writeFileSync(out, JSON.stringify(json));
  if (PAIRS) {
    // Each bin's list, flat: record index, atom, neighbour, distance, how many times.
    const flat = list => [...list].flatMap(([key, times]) => {
      const [r, atom, nb, d] = key.split('|');
      return [Number(r), atom, nb, Number(d), times];
    });
    for (const byNeighbour of Object.values(pairs)) for (const byBin of Object.values(byNeighbour)) {
      for (const k of Object.keys(byBin)) byBin[k] = flat(byBin[k]);
    }
    fs.writeFileSync(PAIRS, JSON.stringify({ bin: BIN, records: pairRecords, pairs }));
    console.log(`wrote ${PAIRS} (${(fs.statSync(PAIRS).size / 1e6).toFixed(1)} MB)`);
  }
  console.log(`${n} distances from sites at least ${MIN_OCC * 100}% occupied, ${Object.keys(counts).length} elements; wrote ${out} (${(fs.statSync(out).size / 1e3).toFixed(0)} kB)`);
})();
