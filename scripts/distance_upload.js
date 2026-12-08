#!/usr/bin/env node
// Each AMCSD record's atom distances, for the bond length histograms: for every site (atom row)
// of its AMC file, the atoms closer than the cutoff (4.0 A unless --cutoff) with their
// distances, nearest first, worked out as the Geometry report does (geometry.js). Sent to a
// text field of the record, one value per record laid out as a two-column table per site:
//
//   Si1
//   O2          1.609
//   O1          1.614
//   ...
//
//   O1
//   Si1         1.614
//   ...
//
// a blank line between sites, and "Dataset 2" (and so on) before each dataset after the first.
//
// Reads the records from a folder that scripts/amcsd_pull.js wrote (amcsd/page-NNNN.json), or
// the record cache scripts/cross_check_citation_api.js keeps (records/<uuid>.json), so working
// out the values makes no API calls.
//
//   node scripts/distance_upload.js pullDir                 dry run: no API calls; works out every
//                                                           record's value and writes a summary to
//                                                           data/distance_summary.json
//   node scripts/distance_upload.js pullDir --id 0001234    print one record's value
//   node scripts/distance_upload.js pullDir --csv outDir    no API calls; every distance as one CSV
//                                                           row (code, dataset, atom, element,
//                                                           occupancy, neighbour, its element and
//                                                           occupancy, distance) in
//                                                           outDir/distances.csv, and each record's
//                                                           mineral and IMA mineral in records.csv
//   node scripts/distance_upload.js --fields               log in and list the AMCSD fields, saved
//                                                           to data/amcsd_fields.json; says whether
//                                                           FIELD_NAME is there yet
//   node scripts/distance_upload.js pullDir --send --id 0001234   send one record (or --limit <n>,
//                                                           --start <id>, --all)
// Options: --cutoff <A>; --field "<name>" for a field named other than FIELD_NAME; --gap <ms> to
// space API calls further apart than 1100 ms.
//
// --send sets the value with POST record/<record_uuid>/<field_uuid>/value { "value": ... } and
// checks the value the response stores. The record UUIDs come from the pull (pull again if it
// predates amcsd_pull.js keeping them) and the field UUID from --fields. What was sent is kept
// in data/distance_sent.json (id -> a hash of the value), and a record whose value is unchanged
// isn't sent again. Logs in with username / password from .env; the run stops on the first
// HTTP error. A full run is one POST per record (about 6 hours for ~20,000 records).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const API = 'https://www.rruff.net/odr_rruff/api/v4';
const AMCSD_DB = 'bf04d8bf310bcf7a1126d2f042c6';
const IMA_DB = '8737e9e4212f5eac3703aeeb5cae';
// The AMCSD text field the distances go in. It doesn't exist yet: change this to its name once
// it is made (or pass --field), then run --fields.
const FIELD_NAME = 'Atom Distances';
const FIELDS_FILE = path.join(DATA, 'amcsd_fields.json');
const SENT_FILE = path.join(DATA, 'distance_sent.json');
const SUMMARY_FILE = path.join(DATA, 'distance_summary.json');
let GAP_MS = 1100;

// The browser scripts declare globals; load them into one function scope with the DOM stubbed
// out, as scripts/geometry.js does.
const stub = `
var document = { getElementById: () => ({ addEventListener(){}, value:'', textContent:'', style:{}, children: [] }), querySelectorAll: () => [], addEventListener(){}, dispatchEvent(){} };
var window = { location: { search: '' }, addEventListener(){} };
var navigator = { clipboard: { writeText: () => Promise.resolve() } };
`;
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const lib = new Function(`${stub}
${read('spacegroups.js')}
${read('symmetry.js')}
${read('spacegroupdata.js')}
${read('unitcell.js')}
${read('geometry.js')}
${read('cif.js')}
${read('app.js').replace(/^function setupDropZone[\s\S]*?^}\r?\n/m, 'function setupDropZone() {}\n')}
${read('amc2cif.js')}
return { Geometry, UnitCell, parseAmcText, unitCellOfDataset, parseCIF, unitCellFromCif };`)();

// Each dataset's { cell, atoms (the whole unit cell), sites (the atoms as listed) } from the
// record's AMC file, or when that is empty (a new record) from its minimal CIF, or else from the
// "Selected parts of the Original CIF Contents" (the authors' CIF, cell and atoms kept). A CIF's
// sites are each listed atom's first copy, the one the identity operation makes.
function datasetsOf(record) {
  if (record.amc.trim() || !(record.cif || '').trim()) {
    const { datasets } = lib.parseAmcText(record.amc);
    if (!datasets.length) throw new Error('No atom data found.');
    return datasets.map(lib.unitCellOfDataset);
  }
  return lib.unitCellFromCif(lib.parseCIF(record.cif)).map(({ cell, atoms }) => {
    const sites = [];
    for (const atom of atoms) if (!sites[atom.site]) sites[atom.site] = atom;
    return { cell, atoms, sites: sites.filter(Boolean) };
  });
}

// One record's value: each dataset's sites, each with its neighbours closer than `cutoff`.
// Returns { value, sites, rows }.
function distanceTable(record, cutoff) {
  const datasets = datasetsOf(record);
  const out = [];
  let sites = 0, rows = 0;
  datasets.forEach(({ cell, atoms, sites: listed }, i) => {
    if (datasets.length > 1 && i > 0) out.push(`Dataset ${i + 1}`, '');
    for (const { site, neighbours } of lib.Geometry.siteNeighbours(cell, listed, atoms, cutoff)) {
      out.push(site.label, ...neighbours.map(n => `${n.label.padEnd(10)}${n.distance.toFixed(3).padStart(8)}`), '');
      sites++;
      rows += neighbours.length;
    }
  });
  return { value: out.join('\n').trimEnd(), sites, rows };
}

// The element a label stands for, "Wat" (water) and "OH" (hydroxyl) being their O
// (UnitCell.atomsOf); '' when the label names none.
const elementOf = label => (lib.UnitCell.atomsOf(label)[0] || [''])[0];
const occText = occ => String(Number((Number.isFinite(occ) ? occ : 1).toFixed(4)));
const csvCell = v => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const CSV_HEADER = ['database_code_amcsd', 'Dataset', 'Atom', 'Atom Element', 'Atom Occupancy',
  'Neighbour', 'Neighbour Element', 'Neighbour Occupancy', 'Distance'];

// One record's distances as CSV rows: every site's neighbours closer than `cutoff`, with each
// atom's element and occupancy (a neighbour's being that of the listed atom it is a copy of).
function distanceRows(record, cutoff) {
  const rows = [];
  datasetsOf(record).forEach(({ cell, atoms, sites }, i) => {
    for (const { site, neighbours } of lib.Geometry.siteNeighbours(cell, sites, atoms, cutoff)) {
      const atom = [site.label, elementOf(site.label), occText(site.occ)];
      for (const n of neighbours) {
        const listed = sites.find(s => s.label === n.label) || {};
        rows.push([record.id, i + 1, ...atom, n.label, elementOf(n.label), occText(listed.occ), n.distance.toFixed(3)]
          .map(csvCell).join(','));
      }
    }
  });
  return rows;
}

// --csv outDir: distances.csv (one row per distance, every record) and records.csv (each
// record's code, mineral, IMA mineral and record UUID, for the IMA-list filter).
function writeCsv(records, cutoff, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const fd = fs.openSync(path.join(outDir, 'distances.csv'), 'w');
  fs.writeSync(fd, CSV_HEADER.join(',') + '\n');
  const failed = [];
  let count = 0;
  records.forEach((r, k) => {
    try {
      const rows = distanceRows(r, cutoff);
      if (rows.length) fs.writeSync(fd, rows.join('\n') + '\n');
      count += rows.length;
    } catch (e) {
      failed.push(`${r.id} ${r.name}: ${e.message}`);
    }
    if ((k + 1) % 2000 === 0) console.error(`${k + 1}/${records.length} records, ${count} distances`);
  });
  fs.closeSync(fd);
  const recordRows = records.map(r => [r.id, r.name, r.imaName || '', r.uuid || ''].map(csvCell).join(','));
  fs.writeFileSync(path.join(outDir, 'records.csv'), ['database_code_amcsd,Mineral,IMA Mineral,record_uuid', ...recordRows].join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'failed.txt'), failed.join('\n') + '\n');
  console.log(`Wrote ${count} distances from ${records.length - failed.length} record(s) to ${path.join(outDir, 'distances.csv')}`);
  console.log(`${failed.length} record(s) couldn't be read (failed.txt); records.csv lists every record`);
}

// The records of a pull folder: amcsd/page-NNNN.json from amcsd_pull.js, or records/<uuid>.json
// (one whole API record each) from cross_check_citation_api.js's cache.
function readPull(dir) {
  const cached = path.join(dir, 'records');
  if (fs.existsSync(cached)) {
    const field = (r, name) => ((r.fields || []).find(f => f.field_name === name) || {}).value || '';
    return fs.readdirSync(cached).filter(f => f.endsWith('.json')).map(f => {
      const r = JSON.parse(fs.readFileSync(path.join(cached, f), 'utf8'));
      const ima = (r.records || []).find(c => c.database_uuid === IMA_DB);
      return {
        id: field(r, 'database_code_amcsd'), uuid: r.record_uuid, name: field(r, 'Mineral'),
        imaName: ima ? field(ima, 'Mineral Name') : '', amc: field(r, 'AMC File Contents'),
        cif: field(r, 'Minimal CIF Contents') || field(r, 'Selected parts of the Original CIF Contents'),
      };
    }).sort((a, b) => a.id.localeCompare(b.id));
  }
  const pages = path.join(dir, 'amcsd');
  if (!fs.existsSync(pages)) throw new Error(`${pages} not found - run node scripts/amcsd_pull.js ${dir} first`);
  return fs.readdirSync(pages).filter(f => /^page-\d+\.json$/.test(f)).sort()
    .flatMap(f => JSON.parse(fs.readFileSync(path.join(pages, f), 'utf8')).records);
}

function readEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

let last = 0, calls = 0;
async function apiFetch(url, options = {}) {
  const wait = last + GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  calls++;
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${options.method || 'GET'} ${url}: HTTP ${res.status} ${res.statusText}`);
  return res;
}

let token = '', expiry = 0;
async function getToken() {
  if (token && Date.now() < expiry) return token;
  const { username, password } = readEnv();
  if (!username || !password) throw new Error('No username / password in .env');
  const res = await apiFetch(`${API}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : (await res.text()).trim();
  token = typeof data === 'string' ? data : (data.token && data.token.value) || data.token || data.access_token || data.jwt;
  if (!token || typeof token !== 'string') throw new Error('Login response had no token');
  try {
    expiry = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp * 1000 - 120000;
  } catch {
    expiry = Date.now() + 10 * 60000;
  }
  return token;
}

// Every AMCSD field, from the database's template (which, unlike a record, lists fields with no
// value yet): name -> field UUID.
async function readFields(fieldName) {
  const res = await apiFetch(`${API}/template/${AMCSD_DB}`, { headers: { Authorization: `Bearer ${await getToken()}` } });
  const { fields: list = [] } = await res.json();
  const fields = Object.fromEntries(list.map(f => [f.name, f.field_uuid]));
  fs.writeFileSync(FIELDS_FILE, JSON.stringify(fields, null, 2));
  console.log(`Saved ${list.length} AMCSD field UUIDs to ${FIELDS_FILE}`);
  console.log(fields[fieldName] ? `"${fieldName}" is there: ${fields[fieldName]}` : `No field named "${fieldName}" yet.`);
}

async function sendValue(recordUuid, fieldUuid, value) {
  const res = await apiFetch(`${API}/record/${encodeURIComponent(recordUuid)}/${encodeURIComponent(fieldUuid)}/value`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await getToken()}` },
    body: JSON.stringify({ value }),
  });
  const stored = ((await res.json()).fields || []).find(f => f.field_uuid === fieldUuid);
  return stored ? String(stored.value ?? '') : undefined;
}

function argValue(args, name) {
  const k = args.indexOf(name);
  if (k === -1) return undefined;
  if (!args[k + 1] || args[k + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[k + 1];
}

const hash = value => crypto.createHash('sha1').update(value).digest('hex');

async function main() {
  const args = process.argv.slice(2);
  const fieldName = argValue(args, '--field') || FIELD_NAME;
  const gap = argValue(args, '--gap');
  if (gap) {
    if (!(Number(gap) >= 1100)) throw new Error('--gap must be at least 1100 (ms)');
    GAP_MS = Number(gap);
  }
  if (args.includes('--fields')) return readFields(fieldName);

  const pullDir = args[0] && !args[0].startsWith('--') ? args[0] : null;
  if (!pullDir) throw new Error('Usage: node scripts/distance_upload.js pullDir [--id <id> | --send ...]  (or --fields)');
  const cutoffText = argValue(args, '--cutoff');
  const cutoff = cutoffText ? Number(cutoffText) : lib.Geometry.CUTOFF;
  if (!(cutoff > 0)) throw new Error('--cutoff has to be a number above 0');

  let records = readPull(pullDir);
  const id = argValue(args, '--id');
  const start = argValue(args, '--start');
  const limit = argValue(args, '--limit');
  if (id) records = records.filter(r => r.id === id);
  if (start) records = records.filter(r => r.id >= start);
  if (limit) records = records.slice(0, Number(limit));
  if (!records.length) throw new Error('No records selected');

  const csvDir = argValue(args, '--csv');
  if (csvDir) return writeCsv(records, cutoff, csvDir);
  const send = args.includes('--send');
  if (!send && id) {
    console.log(distanceTable(records[0], cutoff).value);
    return;
  }
  if (!send) {
    const summary = [], failed = [];
    let bytes = 0;
    for (const r of records) {
      try {
        const { value, sites, rows } = distanceTable(r, cutoff);
        summary.push({ id: r.id, name: r.name, sites, rows, bytes: value.length });
        bytes += value.length;
      } catch (e) {
        failed.push({ id: r.id, name: r.name, error: e.message });
      }
    }
    fs.writeFileSync(SUMMARY_FILE, JSON.stringify({ cutoff, records: summary, failed }, null, 1));
    const biggest = summary.reduce((m, s) => (s.bytes > m.bytes ? s : m), { bytes: 0 });
    console.log(`Dry run, cutoff ${cutoff} A: ${summary.length} record(s) worked out, ${failed.length} failed, no API calls.`);
    console.log(`  ${summary.reduce((n, s) => n + s.rows, 0)} distances, ${(bytes / 1e6).toFixed(1)} MB in all; biggest ${biggest.id} ${biggest.name} ${(biggest.bytes / 1e3).toFixed(0)} kB`);
    console.log(`  ${records.filter(r => !r.uuid).length} record(s) have no record UUID in the pull`);
    console.log(`Details in ${SUMMARY_FILE}`);
    return;
  }

  if (!id && !start && !limit && !args.includes('--all')) throw new Error('--send needs --id <id>, --limit <n>, --start <id> or --all');
  if (!fs.existsSync(FIELDS_FILE)) throw new Error(`${FIELDS_FILE} not found - run --fields first`);
  const fieldUuid = JSON.parse(fs.readFileSync(FIELDS_FILE, 'utf8'))[fieldName];
  if (!fieldUuid) throw new Error(`No field named "${fieldName}" in ${FIELDS_FILE} (make it in ODR, then rerun --fields)`);
  const sentLog = fs.existsSync(SENT_FILE) ? JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')) : {};

  for (const [k, r] of records.entries()) {
    const label = `${k + 1}/${records.length} ${r.id} ${r.name}`;
    if (!r.uuid) { console.log(`${label}: no record UUID in the pull, skipped (pull again)`); continue; }
    let value;
    try {
      ({ value } = distanceTable(r, cutoff));
    } catch (e) {
      console.log(`${label}: ${e.message}, skipped`);
      continue;
    }
    if (sentLog[r.id] === hash(value)) { console.log(`${label}: already sent`); continue; }
    const stored = await sendValue(r.uuid, fieldUuid, value);
    if (stored === value) {
      sentLog[r.id] = hash(value);
      fs.writeFileSync(SENT_FILE, JSON.stringify(sentLog));
      console.log(`${label}: sent (${value.length} characters)`);
    } else {
      console.log(`${label}: stored differently (${stored === undefined ? 'no value' : `${stored.length} characters`} back for ${value.length} sent)`);
    }
  }
  console.log(`done, ${calls} requests`);
}

main().catch(e => {
  console.error(`Stopped: ${e.message}${calls ? ` (${calls} requests)` : ''}`);
  process.exit(1);
});
