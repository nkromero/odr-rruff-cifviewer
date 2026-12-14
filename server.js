// Local server for the standalone viewer: serves the page and fetches ODR
// records on its behalf. The browser can't call the API itself - requests with
// an Authorization header need a CORS preflight, and the API answers OPTIONS
// with 405, so the browser only reports "Failed to fetch". Doing the login and
// lookup here also keeps the .env credentials and token out of the browser.
//
// Usage: node server.js   (then open http://localhost:8000/?UUID=<record-uuid>, or
//        http://localhost:8000/symmetry.html/ for the symmetry page)
// Set PORT to use a different port. Needs Node 18+ for the built-in fetch.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { indexEntry, byGroupId, INDEX_FILE } = require('./scripts/symmetry_index.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8000;
// ODR_API_BASE points the server at another ODR server, e.g. https://zeta.odr.io/api/v4 to test.
const API_BASE = (process.env.ODR_API_BASE || 'https://www.rruff.net/odr_rruff/api/v4').replace(/\/+$/, '');
const TOKEN_URL = `${API_BASE}/token`;
const RECORD_URL = `${API_BASE}/dataset/record/`;
const FILE_URL = `${API_BASE}/file/`;
// POST /file uploads a file into a record's file field (multipart form).
const UPLOAD_URL = `${API_BASE}/file`;
// POST record/<record_uuid>/<field_uuid>/value with { "value": ... } sets a text field.
const fieldValueUrl = (recordUuid, fieldUuid) =>
  `${API_BASE}/record/${encodeURIComponent(recordUuid)}/${encodeURIComponent(fieldUuid)}/value`;
// GET template/<database_uuid> lists every field of a database, including ones a record leaves
// out because it has no value for them yet.
const TEMPLATE_URL = `${API_BASE}/template/`;
// Sending a CIF from AMC -> CIF (or an AMC file from CIF -> AMC) to a record writes to the
// database. It is on; start the server with ALLOW_MINIMAL_CIF_UPLOAD=0 to switch it off.
const ALLOW_MINIMAL_CIF_UPLOAD = process.env.ALLOW_MINIMAL_CIF_UPLOAD !== '0';
// What Send writes for each kind of file: the record's file field and the text field holding the
// same text, the file's name (from the record's Mineral and database_code_amcsd, the way AMCSD
// names its downloads) and how it is called in messages.
const RECORD_FILE_KINDS = {
  'minimal-cif': {
    fileField: 'Minimal CIF', textField: 'Minimal CIF Contents', label: 'minimal CIF', what: 'CIF',
    fileName: (mineral, code) => [mineral, 'minimal', code].filter(Boolean).join('__') + '.cif', type: 'chemical/x-cif',
  },
  'amc-file': {
    fileField: 'AMC File', textField: 'AMC File Contents', label: 'AMC file', what: 'AMC file',
    fileName: (mineral, code) => [mineral, code].filter(Boolean).join('__') + '.amc', type: 'text/plain',
  },
};
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
// The databases a new AMCSD record (Paper Table -> AMC, Save as a new record) is made in and
// linked to: the AMCSD records, the Bibliography (whose records are named by their Reference
// ID) and the IMA minerals (named by the mineral). Each AMCSD record is named by its code.
const AMCSD_DATABASE_UUID = 'bf04d8bf310bcf7a1126d2f042c6';
const BIBLIOGRAPHY_DATABASE_UUID = 'e7e7e1706e6163550eb03129883a';
const IMA_DATABASE_UUID = '8737e9e4212f5eac3703aeeb5cae';
// Every record's UUID and name; a limit of 0 returns all of them.
const recordListUrl = databaseUuid => `${API_BASE}/search/database/${databaseUuid}/records/0/0.json`;
const RECORD_LIST_CACHE_MS = 24 * 60 * 60 * 1000;
// The ODR symmetry database the symmetry page (symmetry.html) lists.
const SYMMETRY_DATABASE_UUID = 'e1caf946bba4b04aa57262848214';
// Every record's UUID; a limit of 0 returns all of them.
const SYMMETRY_LIST_URL = `${API_BASE}/search/database/${SYMMETRY_DATABASE_UUID}/records/0/0.json`;
const SYMMETRY_CACHE_MS = 24 * 60 * 60 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Same KEY=value parsing the old in-browser auth.js did, re-read on each login
// so edits to .env apply without restarting.
function readEnv() {
  const values = {};
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  } catch {
    return values;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

// One API login (username / password) for looking records up and for Send. A server such as
// zeta that doesn't have that account can use symmetry_username / symmetry_password instead,
// with ODR_USE_SYMMETRY_LOGIN=1. The token is cached until a minute before the JWT's own
// expiry (30 minutes if it doesn't carry one) so each record lookup doesn't log in again.
const LOGIN = process.env.ODR_USE_SYMMETRY_LOGIN === '1'
  ? { user: 'symmetry_username', pass: 'symmetry_password' }
  : { user: 'username', pass: 'password' };
const cached = { token: '', expiry: 0 };

function tokenExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (payload.exp) return payload.exp * 1000 - 60 * 1000;
  } catch {}
  return Date.now() + 30 * 60 * 1000;
}

async function getToken() {
  if (cached.token && Date.now() < cached.expiry) return cached.token;

  const env = readEnv();
  const { user, pass } = LOGIN;
  const username = env[user];
  const password = env[pass];
  if (!username || !password) {
    throw Object.assign(new Error(`No ${user} / ${pass} in .env - copy .env.example to .env and fill it in.`), { status: 500 });
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    throw Object.assign(new Error(`Login failed: ${res.status} ${res.statusText} - check the credentials in .env`), { status: 502 });
  }

  let token;
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    const data = await res.json();
    token = (data.token && data.token.value) || data.token || data.access_token || data.jwt;
  } else {
    token = (await res.text()).trim();
  }
  if (!token || typeof token !== 'string') throw Object.assign(new Error('Login response did not include a token'), { status: 502 });

  cached.token = token;
  cached.expiry = tokenExpiry(token);
  return token;
}

// Spaces lookups at least a second apart, matching the browser-side limit.
let lastApiRequestTime = 0;
let apiQueue = Promise.resolve();

function rateLimited(fn) {
  const run = apiQueue.then(async () => {
    const wait = Math.max(0, lastApiRequestTime + 1000 - Date.now());
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastApiRequestTime = Date.now();
    return fn();
  });
  apiQueue = run.catch(() => {});
  return run;
}

async function fetchRecord(uuid) {
  const text = await fetchApiJson(RECORD_URL + encodeURIComponent(uuid));
  allowCifFiles(JSON.parse(text));
  return text;
}

// The CIF files of the records handed out, the only files /api/file/ serves, so it can't be
// used to download any other file this account can see. ODR's own download links ask for a
// reCAPTCHA; the API's file route doesn't, with a token.
const CIF_FILE_FIELDS = ['Original CIF', 'Minimal CIF'];
const allowedCifFiles = new Set();

function allowCifFiles(record) {
  for (const field of record.fields || []) {
    if (!CIF_FILE_FIELDS.includes(field.field_name)) continue;
    for (const file of field.files || []) allowedCifFiles.add(file.file_uuid);
  }
}

async function fetchCifFile(fileUuid) {
  if (!allowedCifFiles.has(fileUuid)) {
    throw Object.assign(new Error('That file is not a CIF of a record looked up here.'), { status: 404 });
  }
  return JSON.stringify({ text: await fetchApiText(FILE_URL + encodeURIComponent(fileUuid)) });
}

async function fetchApiJson(url) {
  const text = await fetchApiText(url);
  try {
    JSON.parse(text);
  } catch {
    throw Object.assign(new Error('The API returned a record that is not valid JSON.'), { status: 502 });
  }
  return text;
}

async function fetchApiText(url, init = {}) {
  const token = await getToken();
  const res = await rateLimited(() => fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  }));
  // Which request it was, e.g. "POST /file", so an error says which step failed.
  const request = `${init.method || 'GET'} ${new URL(url).pathname.replace(/^.*\/api\/v4/, '')}`;
  if (res.status === 401) {
    // Drop the cached token so the next lookup logs in afresh.
    cached.token = '';
    throw Object.assign(new Error(`${request} failed: 401 - the API rejected the token.`), { status: 401 });
  }
  if (res.status === 403) {
    // The login worked but this account may not do this (e.g. no edit rights on the database).
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw Object.assign(new Error(`${request} failed: 403 - the ${LOGIN.user} account isn't allowed to do this${detail ? ` (${detail})` : ''}.`), { status: 403 });
  }
  if (!res.ok) {
    // ODR's error replies say what was wrong with a write, so keep the start of them.
    const detail = init.method ? (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300) : '';
    throw Object.assign(new Error(`${request} failed: ${res.status} ${res.statusText}${detail ? ` - ${detail}` : ''}`), { status: res.status === 404 ? 404 : 502 });
  }
  return (await res.text()).trim();
}

// Sends a file to the record, replacing what is there: a CIF made in AMC -> CIF as the Minimal
// CIF file (Mineral__minimal__<code>.cif) and Minimal CIF Contents text, or an AMC file made in
// CIF -> AMC as the AMC File (Mineral__<code>.amc) and AMC File Contents text (RECORD_FILE_KINDS).
// The record is looked up first for the field UUIDs; a field with no value is left out of the
// record, so then it comes from the database's template. The file goes first: the old file is
// only deleted once the new one is in the field, so a failed upload changes nothing. The text ODR
// stores is checked against what was sent.
async function uploadRecordFile(kind, { recordUuid, text }) {
  const { what } = RECORD_FILE_KINDS[kind];
  if (!ALLOW_MINIMAL_CIF_UPLOAD) {
    throw Object.assign(new Error('Sending to the database is switched off for now.'), { status: 403 });
  }
  if (typeof recordUuid !== 'string' || !/^[0-9a-fA-F]{1,64}$/.test(recordUuid)) {
    throw Object.assign(new Error('Missing or invalid record UUID.'), { status: 400 });
  }
  if (typeof text !== 'string' || !text.trim()) {
    throw Object.assign(new Error(`There is no ${what} to send.`), { status: 400 });
  }
  const record = JSON.parse(await fetchApiJson(RECORD_URL + encodeURIComponent(recordUuid)));
  return JSON.stringify(await putRecordFile(kind, record, text));
}

// A field of the record by name, or from its database's template (fetched once per `cache`)
// when the record leaves it out for having no value; null when the database has no such field.
async function recordFieldByName(record, name, cache = {}) {
  const field = (record.fields || []).find(f => f.field_name === name);
  if (field) return field;
  cache.template = cache.template || JSON.parse(await fetchApiJson(TEMPLATE_URL + encodeURIComponent(record.database_uuid)));
  const found = (cache.template.fields || []).find(f => f.name === name);
  return found ? { field_uuid: found.field_uuid, template_field_uuid: found.template_field_uuid, files: [] } : null;
}

// Puts the text into the record (fetched just before) as a file and as text: see uploadRecordFile.
async function putRecordFile(kind, record, text) {
  const { fileField: FILE_FIELD, textField: TEXT_FIELD, label, what, fileName: nameFile, type } = RECORD_FILE_KINDS[kind];
  const recordUuid = record.record_uuid;
  const recordField = name => (record.fields || []).find(f => f.field_name === name);
  const cache = {};
  async function findField(name) {
    const field = await recordFieldByName(record, name, cache);
    if (!field) throw Object.assign(new Error(`That record's database has no ${name} field.`), { status: 400 });
    return field;
  }
  const fileField = await findField(FILE_FIELD);
  const textField = await findField(TEXT_FIELD);

  const value = name => String((recordField(name) || {}).value || '').replace(/[^\w.-]+/g, '_');
  const fileName = nameFile(value('Mineral'), value('database_code_amcsd'));

  // The file.
  const env = readEnv();
  const form = new FormData();
  form.append('name', fileName);
  form.append('file', new Blob([text], { type }), fileName);
  form.append('dataset_uuid', record.database_uuid);
  form.append('template_field_uuid', fileField.template_field_uuid || '');
  form.append('user_email', env.user_email || env[LOGIN.user] || '');
  form.append('field_uuid', fileField.field_uuid);
  form.append('record_uuid', recordUuid);
  const oldUuids = new Set((fileField.files || []).map(f => f.file_uuid));
  let updated = JSON.parse(await fetchApiText(UPLOAD_URL, { method: 'POST', body: form }));
  const filesIn = rec => ((rec.fields || []).find(f => f.field_uuid === fileField.field_uuid) || {}).files || [];
  const after = filesIn(updated);
  if (!after.some(f => !oldUuids.has(f.file_uuid))) {
    throw Object.assign(new Error(`The upload went through, but the new file is not in the ${FILE_FIELD} field, so nothing else was changed.`), { status: 502 });
  }
  let removed = 0;
  for (const old of after.filter(f => oldUuids.has(f.file_uuid))) {
    try {
      updated = JSON.parse(await fetchApiText(FILE_URL + encodeURIComponent(old.file_uuid), { method: 'DELETE' }));
      removed++;
    } catch (err) {
      throw Object.assign(new Error(`The new file was uploaded, but the old ${label} (${old.original_name}) could not be deleted: ${err.message}`), { status: err.status || 502 });
    }
  }
  allowCifFiles(updated);

  // The text.
  const replaced = removed > 0 || (typeof textField.value === 'string' && textField.value.trim() !== '');
  updated = JSON.parse(await fetchApiText(fieldValueUrl(recordUuid, textField.field_uuid), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: text }),
  }));
  const stored = ((updated.fields || []).find(f => f.field_uuid === textField.field_uuid) || {}).value;
  const normalize = v => String(v ?? '').replace(/\r\n/g, '\n').trim();
  if (normalize(stored) !== normalize(text)) {
    throw Object.assign(new Error(`The file was sent, but the ${TEXT_FIELD} ODR stored is not the ${what} that was sent.`), { status: 502 });
  }
  console.log(`${FILE_FIELD} sent to record ${recordUuid}: file ${fileName} (${removed} old file(s) deleted), text ${text.length} chars`);
  return { replaced, fileName, removed, length: text.length };
}

// --- A new AMCSD record from Paper Table -> AMC ---

// Each database's list of { unique_id, record_name }, kept for a day. fresh: fetched now
// whatever the age (the AMCSD codes, read when a code is given out).
const recordLists = new Map();

async function recordList(databaseUuid, { fresh = false, maxAgeMs = RECORD_LIST_CACHE_MS } = {}) {
  const cachedList = recordLists.get(databaseUuid);
  if (!fresh && cachedList && Date.now() - cachedList.time < maxAgeMs) return cachedList.records;
  const { records = [] } = JSON.parse(await fetchApiJson(recordListUrl(databaseUuid)));
  recordLists.set(databaseUuid, { records, time: Date.now() });
  return records;
}

// The IMA mineral names for the Name box's list, as { minerals: [{ name, uuid }] }.
async function fetchMineralList() {
  const records = await recordList(IMA_DATABASE_UUID);
  const minerals = records.filter(r => r.record_name).map(r => ({ name: String(r.record_name), uuid: r.unique_id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({ minerals });
}

// The IMA mineral record of this name (case ignored), or undefined.
async function findMineral(name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return undefined;
  return (await recordList(IMA_DATABASE_UUID)).find(r => String(r.record_name).trim().toLowerCase() === wanted);
}

// The Bibliography record with this Reference ID, or undefined. A reference added since the
// list was read is found by reading it again (at most once a minute).
async function findReference(referenceId) {
  const find = records => records.find(r => String(r.record_name) === String(referenceId));
  let found = find(await recordList(BIBLIOGRAPHY_DATABASE_UUID));
  if (!found) found = find(await recordList(BIBLIOGRAPHY_DATABASE_UUID, { maxAgeMs: 60 * 1000 }));
  return found;
}

// The reference's Bibliography record, as { referenceId, record }.
async function fetchReference(referenceId) {
  const found = await findReference(referenceId);
  if (!found) throw Object.assign(new Error(`No reference with the ID ${referenceId}.`), { status: 404 });
  const record = JSON.parse(await fetchApiJson(RECORD_URL + encodeURIComponent(found.unique_id)));
  return JSON.stringify({ referenceId: String(referenceId), record });
}

// The AMC's cell line: a b c alpha beta gamma and the space group.
const AMC_CELL_LINE_RE = /^\s*(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\S+)\s*$/;
const AMC_CODE_LINE_RE = /^_database_code_amcsd\b.*$/m;

// The AMC text with this code in its _database_code_amcsd line, which goes just before the cell
// line when the text has none.
function withAmcsdCode(text, code) {
  const line = `_database_code_amcsd ${code}`;
  if (AMC_CODE_LINE_RE.test(text)) return text.replace(AMC_CODE_LINE_RE, line);
  const lines = text.split(/\r?\n/);
  const cell = lines.findIndex(l => AMC_CELL_LINE_RE.test(l));
  lines.splice(cell, 0, line);
  return lines.join('\n');
}

// The next AMCSD code: one more than the highest any record has, seven digits.
async function nextAmcsdCode() {
  const records = await recordList(AMCSD_DATABASE_UUID, { fresh: true });
  const highest = Math.max(0, ...records.map(r => String(r.record_name)).filter(n => /^\d+$/.test(n)).map(Number));
  return String(highest + 1).padStart(7, '0');
}

// POST dataset/<uuid>/record makes an empty record; ODR answers with a redirect to
// dataset/record/<new uuid>, which is read without following it. With public_date the record is
// public at once (the API default is private).
async function createEmptyRecord(databaseUuid, makePublic) {
  const token = await getToken();
  const body = new URLSearchParams(makePublic ? { public_date: new Date().toISOString().replace('T', ' ').slice(0, 19) } : {});
  const res = await rateLimited(() => fetch(`${API_BASE}/dataset/${encodeURIComponent(databaseUuid)}/record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` },
    body: body.toString(),
    redirect: 'manual',
  }));
  const uuid = (res.headers.get('location') || '').match(/dataset\/record\/(\w+)/);
  if (!uuid) {
    if (res.status === 401) cached.token = '';
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw Object.assign(new Error(`POST /dataset/record failed: ${res.status}${detail ? ` - ${detail}` : ''}`), { status: res.status === 403 ? 403 : 502 });
  }
  return uuid[1];
}

// Sets one text field and checks the value ODR stored; returns the updated record.
async function setRecordValue(recordUuid, field, value) {
  const updated = JSON.parse(await fetchApiText(fieldValueUrl(recordUuid, field.field_uuid), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value }),
  }));
  const stored = ((updated.fields || []).find(f => f.field_uuid === field.field_uuid) || {}).value;
  if (String(stored ?? '').trim() !== String(value).trim()) {
    throw Object.assign(new Error(`ODR didn't store ${field.field_name || 'a field'} as sent.`), { status: 502 });
  }
  return updated;
}

// One save at a time, so two saves on this server can't take the same code.
let newRecordQueue = Promise.resolve();

// Makes a new AMCSD record for an AMC file of one dataset (Paper Table -> AMC, Save as a new
// record): the next AMCSD code is given out only now, so a record abandoned before saving uses
// none. The record is made, linked to the reference (by Reference ID) and the IMA mineral of
// that name (when there is one), its code, name, locality, cell and space group are set, and the
// AMC (with its _database_code_amcsd line) goes in as the AMC File and AMC File Contents. Another
// record given the same code meanwhile (from ODR's own pages) is found by reading the codes again
// once it is set, and the code moved on. If a step fails the new record is deleted again, so
// nothing is left half made.
function createAmcRecord(body) {
  const run = newRecordQueue.then(() => createAmcRecordNow(body));
  newRecordQueue = run.catch(() => {});
  return run;
}

async function createAmcRecordNow({ text, name, referenceId, locality, makePublic }) {
  if (!ALLOW_MINIMAL_CIF_UPLOAD) {
    throw Object.assign(new Error('Sending to the database is switched off for now.'), { status: 403 });
  }
  if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('There is no AMC file to save.'), { status: 400 });
  const cellLines = text.split(/\r?\n/).filter(l => AMC_CELL_LINE_RE.test(l));
  if (cellLines.length !== 1) {
    throw Object.assign(new Error(cellLines.length ? 'The AMC has more than one dataset; a new record takes one.' : 'The AMC has no cell line (a b c alpha beta gamma space group).'), { status: 400 });
  }
  name = String(name || text.split(/\r?\n/)[0] || '').trim();
  if (!name) throw Object.assign(new Error('The record needs a name.'), { status: 400 });
  referenceId = String(referenceId || '').trim();
  if (referenceId && !/^\d+$/.test(referenceId)) throw Object.assign(new Error('The Reference ID is a number.'), { status: 400 });

  // Everything that is only looked up comes first, so a mistake there makes no record.
  const reference = referenceId ? await findReference(referenceId) : undefined;
  if (referenceId && !reference) throw Object.assign(new Error(`No reference with the ID ${referenceId}.`), { status: 400 });
  const mineral = await findMineral(name);

  const recordUuid = await createEmptyRecord(AMCSD_DATABASE_UUID, !!makePublic);
  try {
    const links = [
      ...(reference ? [{ database_uuid: BIBLIOGRAPHY_DATABASE_UUID, record_uuid: reference.unique_id }] : []),
      ...(mineral ? [{ database_uuid: IMA_DATABASE_UUID, record_uuid: mineral.unique_id }] : []),
    ];
    if (links.length) {
      const linked = JSON.parse(await fetchApiText(`${API_BASE}/dataset/record`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ record_uuid: recordUuid, database_uuid: AMCSD_DATABASE_UUID, records: links }),
      }));
      const missing = links.filter(l => !(linked.records || []).some(r => r.record_uuid === l.record_uuid));
      if (missing.length) throw Object.assign(new Error('ODR did not link the record to its reference and mineral.'), { status: 502 });
    }

    let record = JSON.parse(await fetchApiJson(RECORD_URL + encodeURIComponent(recordUuid)));
    const cache = {};
    const field = async (fieldName, required) => {
      const found = await recordFieldByName(record, fieldName, cache);
      if (!found && required) throw Object.assign(new Error(`The AMCSD database has no ${fieldName} field.`), { status: 400 });
      return found && { ...found, field_name: fieldName };
    };
    const codeField = await field('database_code_amcsd', true);

    // The code, moved on if another record took the same one meanwhile.
    let code;
    for (let attempt = 0; ; attempt++) {
      code = await nextAmcsdCode();
      record = await setRecordValue(recordUuid, codeField, code);
      const others = (await recordList(AMCSD_DATABASE_UUID, { fresh: true }))
        .filter(r => String(r.record_name) === code && r.unique_id !== recordUuid);
      if (!others.length) break;
      if (attempt === 2) throw Object.assign(new Error(`Another record took the code ${code}; try again.`), { status: 409 });
    }

    const [a, b, c, alpha, beta, gamma, spaceGroup] = cellLines[0].trim().split(/\s+/);
    const values = [
      ['Mineral', name, true],
      ['Locality', String(locality || '').trim()],
      ...Object.entries({ a, b, c, alpha, beta, gamma }),
      ['Space Group', spaceGroup.replace(/^\*/, '')],
    ];
    for (const [fieldName, value, required] of values) {
      if (!value) continue;
      const f = await field(fieldName, required);
      if (f) record = await setRecordValue(recordUuid, f, value);
    }

    const amc = withAmcsdCode(text.replace(/\r\n/g, '\n'), code);
    const file = await putRecordFile('amc-file', record, amc);
    console.log(`New AMCSD record ${recordUuid}: code ${code}, ${name}${reference ? `, reference ${referenceId}` : ''}${mineral ? ', IMA mineral linked' : ''}`);
    return JSON.stringify({
      recordUuid, code, fileName: file.fileName, text: amc,
      reference: reference ? referenceId : '', mineral: mineral ? String(mineral.record_name) : '', public: !!makePublic,
    });
  } catch (err) {
    // Nothing half made is left behind.
    try {
      await fetchApiText(`${API_BASE}/record/${encodeURIComponent(recordUuid)}`, { method: 'DELETE' });
      err.message += ' The new record was deleted again, so nothing was saved.';
    } catch (deleteErr) {
      err.message += ` The new record (${recordUuid}) could not be deleted again: ${deleteErr.message}`;
    }
    throw err;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) {
        reject(Object.assign(new Error('The file is too large to send.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('The request body is not valid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// The symmetry page's list of every space group. GET dataset/<uuid>.json only gives this account
// 100 records, so the list starts from the plugin's data/symmetry_index.json (written by
// scripts/symmetry_index.js) and is synced with ODR once a day, the way the plugin's daily task
// does it: one call for every record UUID, then each new record (and SYMMETRY_SYNC_BATCH
// existing ones in turn, to pick up edits) fetched on its own. Records that are gone drop out.
// The sync runs in the background, so the list is served at once. The batch is smaller than the
// plugin's, since this server syncs on every start.
const SYMMETRY_SYNC_BATCH = 5;
const symmetry = {
  groups: JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')).groups,
  syncedAt: 0,
  cursor: 0,
  syncing: null,
};

async function syncSymmetryIndex() {
  const { records = [] } = JSON.parse(await fetchApiJson(SYMMETRY_LIST_URL));
  const listed = new Set(records.map(r => r.unique_id));
  const kept = symmetry.groups.filter(g => listed.has(g.uuid));
  const known = new Set(kept.map(g => g.uuid));
  const added = [...listed].filter(uuid => !known.has(uuid)).slice(0, SYMMETRY_SYNC_BATCH);
  const refreshCount = Math.min(kept.length, SYMMETRY_SYNC_BATCH - added.length);
  const refresh = Array.from({ length: refreshCount }, (_, i) => kept[(symmetry.cursor + i) % kept.length].uuid);

  const entries = new Map(kept.map(g => [g.uuid, g]));
  let errors = 0;
  for (const uuid of [...added, ...refresh]) {
    try {
      const record = JSON.parse(await fetchRecord(uuid));
      if (record.database_uuid === SYMMETRY_DATABASE_UUID) entries.set(uuid, indexEntry(record));
    } catch (err) {
      errors++;
      console.error(`Symmetry sync, record ${uuid}: ${err.message}`);
    }
  }
  const removed = symmetry.groups.length - kept.length;
  symmetry.groups = [...entries.values()].sort(byGroupId);
  symmetry.cursor = kept.length ? (symmetry.cursor + refreshCount) % kept.length : 0;
  console.log(`Symmetry list synced: ${symmetry.groups.length} groups, ${added.length} new, ${removed} removed, ${refreshCount} refreshed, ${errors} errors`);
}

function fetchSymmetryIndex() {
  if (!symmetry.syncing && Date.now() - symmetry.syncedAt > SYMMETRY_CACHE_MS) {
    symmetry.syncedAt = Date.now();
    symmetry.syncing = syncSymmetryIndex()
      .catch(err => console.error(`Symmetry sync: ${err.message}`))
      .finally(() => { symmetry.syncing = null; });
  }
  return JSON.stringify({ groups: symmetry.groups });
}

// One symmetry record, kept like the index. Only records of the symmetry database are passed on.
const symmetryRecords = new Map();

async function fetchSymmetryRecord(uuid) {
  const cached = symmetryRecords.get(uuid);
  if (cached && Date.now() - cached.time < SYMMETRY_CACHE_MS) return cached.text;
  const text = await fetchRecord(uuid);
  if (JSON.parse(text).database_uuid !== SYMMETRY_DATABASE_UUID) {
    throw Object.assign(new Error('That record is not in the symmetry database.'), { status: 404 });
  }
  symmetryRecords.set(uuid, { text, time: Date.now() });
  return text;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function serveStatic(res, urlPath) {
  // "/symmetry.html/" is the page itself, so its links can end in /?UUID=.
  const pagePath = urlPath === '/' ? '/index.html' : urlPath.replace(/\.html\/$/, '.html');
  const relative = path.normalize(decodeURIComponent(pagePath)).replace(/^[\\/]+/, '');
  const filePath = path.join(ROOT, relative);
  // Stay inside the repo and never serve dotfiles (.env, .git) or the server itself.
  const parts = relative.split(/[\\/]/);
  if (!filePath.startsWith(ROOT + path.sep) || parts.some(p => p.startsWith('.') || p === 'node_modules') || relative === 'server.js') {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  const recordMatch = pathname.match(/^\/api\/record\/([0-9a-fA-F]{1,64})$/);
  if (recordMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await fetchRecord(recordMatch[1]));
    } catch (err) {
      console.error(`Record ${recordMatch[1]}: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  const fileMatch = pathname.match(/^\/api\/file\/([0-9a-fA-F]{1,64})$/);
  if (fileMatch) {
    if (req.method !== 'GET') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await fetchCifFile(fileMatch[1]));
    } catch (err) {
      console.error(`File ${fileMatch[1]}: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  const referenceMatch = pathname.match(/^\/api\/reference\/(\d{1,12})$/);
  const lookupRoute = pathname === '/api/minerals' ? fetchMineralList
    : referenceMatch ? () => fetchReference(referenceMatch[1]) : null;
  if (lookupRoute) {
    if (req.method !== 'GET') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await lookupRoute());
    } catch (err) {
      console.error(`${pathname}: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  if (pathname === '/api/new-amc-record') {
    if (req.method !== 'POST') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await createAmcRecord(await readJsonBody(req)));
    } catch (err) {
      console.error(`New AMCSD record: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  const sendKind = pathname.startsWith('/api/') ? pathname.slice('/api/'.length) : '';
  if (Object.hasOwn(RECORD_FILE_KINDS, sendKind)) {
    if (req.method !== 'POST') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await uploadRecordFile(sendKind, await readJsonBody(req)));
    } catch (err) {
      console.error(`${RECORD_FILE_KINDS[sendKind].fileField} upload: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  const symmetryMatch = pathname.match(/^\/api\/symmetry\/record\/([0-9a-fA-F]{1,64})$/);
  const symmetryRoute = pathname === '/api/symmetry' ? fetchSymmetryIndex
    : symmetryMatch ? () => fetchSymmetryRecord(symmetryMatch[1]) : null;
  if (symmetryRoute) {
    if (req.method !== 'GET') return sendJson(res, 405, { message: 'Method not allowed' });
    try {
      sendJson(res, 200, await symmetryRoute());
    } catch (err) {
      console.error(`Symmetry ${pathname}: ${err.message}`);
      sendJson(res, err.status || 500, { message: err.message });
    }
    return;
  }
  if (pathname.startsWith('/api/')) return sendJson(res, 404, { message: 'Unknown API route' });

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end('Method not allowed');
    return;
  }
  serveStatic(res, pathname);
});

// Bound to localhost only, so other machines on the network can't use the proxy.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`CIF Viewer running at http://localhost:${PORT}/`);
});
