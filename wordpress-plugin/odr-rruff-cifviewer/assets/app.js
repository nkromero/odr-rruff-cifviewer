// The citation (Article Title/Journal/Year/Volume/Pages) for this specific AMCSD
// record lives in a "Bibliography" record that is a direct sibling of the Mineral
// record in the top-level `records` array. The same Bibliography database_uuid also
// shows up much deeper in the tree (e.g. under the Mineral's other locality/reference
// entries) but those are unrelated citations, so only the top-level array is searched.
const CITATION_DATABASE_UUID = 'e7e7e1706e6163550eb03129883a';

function findRecordByDatabaseUuid(record, databaseUuid) {
  if (!record || !Array.isArray(record.records)) return undefined;
  return record.records.find(child => child.database_uuid === databaseUuid);
}

// The IMA ideal formula ("Valence Formula") of the record's IMA mineral, the Mineral
// record among its children, or undefined. It sets the scale of the formulas computed
// from the atoms (see UnitCell.chemistry), so they read like the IMA's.
const IMA_MINERAL_DATABASE_UUID = '8737e9e4212f5eac3703aeeb5cae';

function imaIdealFormula(apiRecord) {
  const minerals = (apiRecord && apiRecord.records || []).filter(child => child.database_uuid === IMA_MINERAL_DATABASE_UUID);
  return minerals.map(mineral => getApiField(mineral, 'Valence Formula')).find(Boolean);
}

// Citation fields come from the API's raw bibliography entry, which uses diacritics
// and wiki-style markup (_2_ subscript, ^-^ superscript, <i> italics, · multiplication)
// that .amc files can't contain. ODR's own generated "AMC File Contents" field shows
// the correct ASCII target, e.g. "Al_2_(H_2_O)(OH)_4_·<i>n</i>(Cl,OH^-^,H_2_O)"
// becomes "Al2(H2O)(OH)4*n(Cl,OH-,H2O)" - the rules below reproduce that exactly.
function stripDiacritics(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function convertCitationMarkup(text) {
  return text
    .replace(/_(.+?)_/g, '$1')
    .replace(/<i>(.*?)<\/i>/gi, '$1')
    .replace(/·/g, '*')
    .replace(/\^(.+?)\^/g, '$1')
    .replace(/◻/g, '[]');
}

function sanitizeCitationText(text) {
  return stripDiacritics(convertCitationMarkup(text));
}

// AMC and CIF files may only contain plain ASCII. Accented letters lose their
// accents ("Bačík" -> "Bacik"), a few common symbols get an ASCII stand-in,
// and anything else outside ASCII is dropped.
const ASCII_REPLACEMENTS = {
  'ß': 'ss', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ø': 'o', 'Ø': 'O',
  'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'Th', 'ı': 'i',
  '‘': "'", '’': "'", '‚': "'", '′': "'", '“': '"', '”': '"', '„': '"', '″': '"',
  '·': '*', '×': 'x', '…': '...', '◻': '[]', '□': '[]', 'µ': 'u', 'μ': 'u',
  ' ': ' ', ' ': ' ', ' ': ' ', '°': '',
};

function toAscii(text) {
  return stripDiacritics(normalizeMinusSigns(text))
    .replace(/[^\x00-\x7F]/g, ch => ASCII_REPLACEMENTS[ch] ?? '');
}

function getCitationField(apiRecord, fieldName) {
  const citationRecord = findRecordByDatabaseUuid(apiRecord, CITATION_DATABASE_UUID);
  const value = getApiField(citationRecord, fieldName);
  return value === undefined ? undefined : sanitizeCitationText(value);
}

function formatAuthors(data, apiRecord) {
  let names = [];
  if (getTag(data, '_publ_author_name')) {
    names = [getTag(data, '_publ_author_name')];
  } else {
    // getLoopValues doesn't filter placeholder values the way getTag does, so an
    // unfilled author loop (a lone "?" row, common in never-completed publCIF
    // templates) would otherwise count as real data and incorrectly win over the
    // API's actual Authors field.
    names = (getLoopValues(data, '_publ_author_name') || []).filter(name => !isPlaceholderValue(name));
  }
  const fromCif = names
    .map(name => name.replace(/[,.]/g, '').replace(/\s+/g, ' ').trim())
    .join(', ');
  // The API record is whatever was fetched first and deliberately looked up, so it
  // takes priority over the CIF's own (often unfilled/boilerplate) header fields.
  // Newer records can leave the record's own Authors field empty; the record's
  // citation (Bibliography) entry still lists them.
  return getApiField(apiRecord, 'Authors') || getCitationField(apiRecord, 'Authors') || fromCif || '';
}

// AMCSD file names are conventionally "MineralName__<id>.cif" (sometimes with an
// "__original__" marker in between) - the part before the first "__" is the name.
function mineralNameFromFileName(fileName) {
  if (!fileName) return '';
  return fileName.replace(/\.cif$/i, '').split('__')[0].trim();
}

function getMineralName(data, apiRecord, fileName) {
  return getApiField(apiRecord, 'Mineral') || getTag(data, '_chemical_name_mineral') ||
    mineralNameFromFileName(fileName) || 'No Name Found';
}

// The AMC header's text fields: { name, authors, journal, title (may hold several
// lines), locality, code }, '' where there's none. The paper-table converter
// (table2amc.js) fills its own header fields from these.
function amcHeaderFields(data, apiRecord, fileName) {
  const fields = { name: getMineralName(data, apiRecord, fileName), authors: formatAuthors(data, apiRecord) };

  // The API record (already fetched and looked up deliberately) takes priority over
  // the CIF's own header fields, which are frequently unfilled/boilerplate - the CIF
  // is only the fallback here. This does NOT apply to cell params/space group below,
  // which must only ever come from the CIF.
  const journal = getCitationField(apiRecord, 'Journal') || getTag(data, '_journal_name_full') || '';
  const volume = getCitationField(apiRecord, 'Volume') || getTag(data, '_journal_volume') || '';
  const year = getCitationField(apiRecord, 'Year') || getTag(data, '_journal_year') || '';
  // Some papers have an article ID instead of pages: the citation's Pages is then the
  // end of its DOI link ("S2052520619000933" for https://doi.org/10.1107/S2052520619000933),
  // and the AMC header has the whole link, the way the published AMC files do.
  // A reference with no pages yet (a new paper) gets the end of its DOI instead, the
  // article number ("2600045" for https://doi.org/10.3749/2600045), not the whole link,
  // which the database may not read as pages.
  let pages = getCitationField(apiRecord, 'Pages');
  const url = (getCitationField(apiRecord, 'URL') || '').trim();
  const pageFirst = getTag(data, '_journal_page_first') || '';
  const isDoi = /^https?:\/\/(dx\.)?doi\.org\//i.test(url);
  if (isDoi && pages && url.toLowerCase().endsWith('/' + pages.trim().toLowerCase())) {
    pages = url;
  } else if (isDoi && !pages && !pageFirst) {
    pages = url.replace(/[/?#]+$/, '').split('/').pop();
  }
  const pageLast = getTag(data, '_journal_page_last') || '';
  let journalLine = journal;
  if (volume) journalLine += ` ${volume}`;
  if (year) journalLine += ` (${year})`;
  if (pages) {
    journalLine += ` ${pages}`;
  } else if (pageFirst) {
    journalLine += ` ${pageFirst}${pageLast ? '-' + pageLast : ''}`;
  }
  fields.journal = journalLine.trim();

  const title = getCitationField(apiRecord, 'Article Title') || getTag(data, '_publ_section_title') || '';
  fields.title = title.split('\n').map(l => l.trim()).filter(l => l.length).join('\n');
  fields.locality = getApiField(apiRecord, 'Locality') || getTag(data, '_chemical_compound_source') || '';
  fields.code = getApiField(apiRecord, 'database_code_amcsd') || getTag(data, '_database_code_amcsd') || '';
  return fields;
}

// The header lines from amcHeaderFields-shaped fields, in AMC order: name, authors,
// journal, title, any extra lines (notes, pressure, temperature), "Locality: ...",
// "_database_code_amcsd ...". Name, authors and journal always get a line.
function amcHeaderLines({ name, authors, journal, title, extra, locality, code }) {
  const lines = text => (text || '').split('\n').map(l => l.trim()).filter(Boolean);
  return [
    name || '',
    authors || '',
    journal || '',
    ...lines(title),
    ...lines(extra),
    ...(locality ? [`Locality: ${locality}`] : []),
    ...(code ? [`_database_code_amcsd ${code}`] : []),
  ];
}

// The CIF's data blocks as one view per dataset: each block with its own atom table,
// merged with the blocks without one (such as a "data_global" block holding the
// citation), the same way unitCellFromCif reads them. A CIF with no atom table at all
// is one view of the whole file.
function cifDatasetViews(data) {
  const atomBlocks = data.blocks.filter(getAtomSiteLoop);
  if (atomBlocks.length === 0) return [{ view: data, block: null }];
  const shared = data.blocks.filter(block => !getAtomSiteLoop(block));
  const sharedTags = Object.assign({}, ...shared.map(block => block.tags));
  const sharedLoops = shared.flatMap(block => block.loops);
  return atomBlocks.map(block => ({
    view: { tags: { ...sharedTags, ...block.tags }, loops: [...block.loops, ...sharedLoops] },
    block,
  }));
}

// A number from the first of the CIF tags it has, uncertainty dropped, or NaN.
function cifNumber(data, tags) {
  for (const tag of tags) {
    const value = getTag(data, tag);
    if (value !== undefined) return parseFloat(stripUncertainty(value));
  }
  return NaN;
}

const PRESSURE_TAGS = ['_cell_measurement_pressure', '_diffrn_ambient_pressure'];

// The temperature (K) and pressure (kPa, as CIF gives it) the data was measured at, and
// the pressure as written, uncertainty included.
function measurementConditions(data) {
  return {
    T: cifNumber(data, ['_cell_measurement_temperature', '_diffrn_ambient_temperature']),
    P: cifNumber(data, PRESSURE_TAGS),
    rawP: PRESSURE_TAGS.map(tag => getTag(data, tag)).find(Boolean),
  };
}

// A number without float noise or padding zeros (3.50 -> "3.5").
const plainNumber = value => String(Number(value.toPrecision(6)));

// A CIF pressure in kPa as AMCSD writes it, in GPa with its uncertainty kept:
// "2900000(200000)" -> "2.9(2)", "300000(120000)" -> "0.30(12)".
function formatPressureGPa(raw) {
  const m = String(raw).trim().match(/^([\d.]+)(?:\((\d+)\))?$/);
  const value = parseFloat(m ? m[1] : raw) / 1e6;
  if (!m || !m[2]) return plainNumber(value);
  // The uncertainty applies to the last digit written, so in kPa it's scaled by that digit.
  const valuePlaces = (m[1].split('.')[1] || '').length;
  const esd = parseInt(m[2], 10) / 10 ** valuePlaces / 1e6;
  let places = 0;
  while (places < 12 && Math.abs(esd * 10 ** places - Math.round(esd * 10 ** places)) > 1e-9) places++;
  return `${value.toFixed(places)}(${Math.round(esd * 10 ** places)})`;
}

const ROOM_TEMPERATURE_K = [283, 303];
const AMBIENT_PRESSURE_KPA = 1000;

// "Note: T = 100 K" / "Note: P = 2.9(2) GPa" for each dataset, as AMCSD writes them.
// A temperature or pressure is noted when it's away from room conditions, or when the
// datasets differ in it (a temperature or pressure series notes every step, room
// conditions included).
function conditionNotes(conditions) {
  const differs = key => new Set(conditions.map(c => c[key]).filter(Number.isFinite)).size > 1;
  const noteT = differs('T');
  const noteP = differs('P');
  return conditions.map(({ T, P, rawP }) => {
    const parts = [];
    if (Number.isFinite(T) && (noteT || T < ROOM_TEMPERATURE_K[0] || T > ROOM_TEMPERATURE_K[1])) parts.push(`T = ${plainNumber(T)} K`);
    if (Number.isFinite(P) && (noteP || P > AMBIENT_PRESSURE_KPA)) parts.push(`P = ${formatPressureGPa(rawP)} GPa`);
    return parts.length ? `Note: ${parts.join(', ')}` : '';
  });
}

// --- Notes under the title. AMCSD writes notes ("Sample FP2 [note: ideal = ...]",
// "Note: T = 100 K") under the article title, and AMC -> CIF puts them in the CIF's
// _publ_section_title with the title. CIF -> AMC takes the title from the record's citation,
// so the notes are found apart from it: a line of the CIF's title block, or of the record's
// current AMC header, that isn't part of the citation's title is a note. Both are read (a
// record may have no AMC yet), and a note in both is kept once. ---

// Text for comparing: ASCII, lowercase, words only.
const noteWords = text => toAscii(String(text)).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Whether a line is (a piece of) the title: its words appear in it in order (a long title is
// wrapped over lines), also with the spaces taken out (a formula spaced differently,
// "La4-2x Ba2+2x" for "La4-2xBa2+2x"), or nearly all of them do (a word spelled differently).
function isTitleLine(line, title) {
  const words = noteWords(line), titleText = noteWords(title);
  if (!words) return true;
  if (` ${titleText} `.includes(` ${words} `)) return true;
  if (words.length >= 8 && titleText.replace(/ /g, '').includes(words.replace(/ /g, ''))) return true;
  const titleSet = new Set(titleText.split(' '));
  const list = words.split(' ');
  return list.length >= 3 && list.filter(w => titleSet.has(w)).length / list.length >= 0.8;
}

// The note lines among lines that hold the title and then any notes: the lines after the
// last one that's part of the title and aren't part of it. When no line is part of the title
// (a CIF from the paper, its own wording of it), there are none.
function notesAfterTitle(lines, title) {
  const kept = lines.map(l => l.trim()).filter(Boolean);
  if (!title) return [];
  let last = -1;
  kept.forEach((line, i) => { if (isTitleLine(line, title)) last = i; });
  if (last === -1) return [];
  return kept.slice(last + 1).filter(line => !isTitleLine(line, title));
}

// Each dataset's header lines in an AMC file (the lines before each cell line, back to the
// end of the dataset before it).
function amcDatasetHeaders(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const isAtomRow = line => {
    const t = line.trim().split(/\s+/);
    return t.length >= 4 && t.slice(1, 4).every(v => /^-?[\d.]+(\(\d+\))?$/.test(v));
  };
  const headers = [];
  let start = 0;
  lines.forEach((line, i) => {
    if (!isAmcCellLine(line)) return;
    headers.push(lines.slice(start, i).filter(l => l.trim()));
    // The next header starts after this dataset's atom table.
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || isAtomTableHeaderLine(lines[j]) || isAtomRow(lines[j]) || j === i + 1)) j++;
    start = j;
  });
  return headers;
}

// The notes for each dataset: from the CIF's title block and from the record's current AMC
// (dataset by dataset), each kept once, then the temperature/pressure note unless a note
// already says it.
function headerNotes(datasets, apiRecord, title, conditionNotesList) {
  const amcHeaders = apiRecord ? amcDatasetHeaders(getApiField(apiRecord, 'AMC File Contents')) : [];
  return datasets.map(({ view }, i) => {
    const cifLines = (getTag(view, '_publ_section_title') || '').split('\n');
    let amcLines = [];
    const amcHeader = amcHeaders[i] || (amcHeaders.length === 1 ? amcHeaders[0] : null);
    if (amcHeader) {
      const parsed = parseAmcHeaderLines(amcHeader);
      amcLines = [...parsed.titleLines, ...parsed.notes];
    }
    const notes = [];
    const seen = new Set();
    for (const line of [...notesAfterTitle(cifLines, title), ...notesAfterTitle(amcLines, title)]) {
      const key = noteWords(line);
      if (!seen.has(key)) { seen.add(key); notes.push(line); }
    }
    const condition = conditionNotesList[i];
    const conditionKey = noteWords((condition || '').replace(/^Note:\s*/i, ''));
    if (condition && ![...seen].some(k => k.includes(conditionKey))) notes.push(condition);
    return notes.join('\n');
  });
}

// The dataset's cell line ("a b c alpha beta gamma spacegroup") and, for a shifted
// origin, the line after it. Cell parameters and space group come only from the CIF,
// never the API.
function amcCellLines(data) {
  const a = getTag(data, '_cell_length_a');
  const b = getTag(data, '_cell_length_b');
  const c = getTag(data, '_cell_length_c');
  const alpha = getTag(data, '_cell_angle_alpha');
  const beta = getTag(data, '_cell_angle_beta');
  const gamma = getTag(data, '_cell_angle_gamma');
  if (!(a && b && c && alpha && beta && gamma)) return [];
  // Refinement uncertainty (the "(12)" in "19.840(12)") isn't wanted here.
  const [a2, b2, c2] = trimSharedZeros([a, b, c]);
  const [alpha2, beta2, gamma2] = [alpha, beta, gamma].map(stripUncertainty);
  const { symbol, shiftLine } = amcSpaceGroupFromCif(data, resolveSpaceGroup(data), { alpha: alpha2, beta: beta2, gamma: gamma2 });
  return [`${a2} ${b2} ${c2} ${alpha2} ${beta2} ${gamma2} ${symbol}`.trim(), ...(shiftLine ? [shiftLine] : [])];
}

// The AMC file for the CIF: every dataset (data block with its own atom table) gets the
// full header, its own temperature/pressure note, its own cell line and its own atom
// table, as AMCSD files repeat them. newHeader, when given, replaces the citation for
// every dataset ({ name, authors, journal, title, locality }, as amcHeaderFields gives
// them): for a CIF from another paper than the record's own. It has no AMCSD code.
function buildAmcHeader(data, apiRecord, fileName, newHeader = null) {
  const datasets = cifDatasetViews(data);
  const conditions = conditionNotes(datasets.map(({ view }) => measurementConditions(view)));
  // A new header is another paper's, so the record's notes don't belong to it.
  const notes = newHeader ? conditions
    : headerNotes(datasets, apiRecord, amcHeaderFields(datasets[0].view, apiRecord, fileName).title, conditions);
  const out = datasets.flatMap(({ view, block }, i) => {
    const fields = newHeader ? { ...newHeader, code: '' } : amcHeaderFields(view, apiRecord, fileName);
    const lines = [...amcHeaderLines({ ...fields, extra: notes[i] }), ...amcCellLines(view)];
    // Only the header lines are word-wrapped at 80 characters: the atom table is
    // fixed-width columns and must never be wrapped.
    const wrapped = wrapHeaderLines(lines);
    const table = block && buildAtomTableRows(block);
    if (table) wrapped.push(...formatAmcAtomTable(table.rows, table.isoLabel));
    return wrapped;
  });
  return toAscii(out.join('\n'));
}

const ATOM_SITE_TAGS = ['_atom_site_label', '_atom_site_fract_x', '_atom_site_fract_y', '_atom_site_fract_z'];

function getAtomSiteLoop(block) {
  return block.loops.find(loop => ATOM_SITE_TAGS.every(tag => loop.tags.includes(tag))) || null;
}

function getAtomSiteAnisoLoop(block) {
  return block.loops.find(loop => loop.tags.includes('_atom_site_aniso_label')) || null;
}

function stripUncertainty(rawValue) {
  return rawValue.replace(/\(\d+\)/g, '');
}

// Some CIFs label a water oxygen site as all-caps "WAT" or as its formula "H2O"
// instead of the correct AMC-style "Wat" (see e.g. Petersite-(Ce)'s "WAT" atom, or
// the Abellaite CIF's own comment: "Wat == water, O-H == hydroxyl"). Only the
// label's display form is normalized - any numeric/prime suffix is kept as-is.
function normalizeAtomLabel(label) {
  return label.replace(/^(WAT|H2O)(.*)$/, (_, __, suffix) => `Wat${suffix}`);
}

// In a hexagonal-setting cell (alpha=beta=90, gamma=120), atoms sitting on a 3-fold
// axis land at x=1/3 or 2/3 exactly, which refinement software still writes out as a
// long decimal like "0.333333" - AMC convention writes these as the actual fraction.
const THIRDS_TOLERANCE = 0.001;
const THIRD_FRACTIONS = [[1 / 3, '1/3'], [-1 / 3, '-1/3'], [2 / 3, '2/3'], [-2 / 3, '-2/3']];

function matchThirdFraction(numericValue) {
  const wrapped = numericValue - Math.trunc(numericValue);
  for (const [target, label] of THIRD_FRACTIONS) {
    if (Math.abs(wrapped - target) < THIRDS_TOLERANCE) return label;
  }
  return null;
}

// A value's integer part (e.g. the "1" in "1.08330") is kept as-is, not
// collapsed to 0 - the real published AMC files keep it too (a twin-related
// position shifted by a whole unit translation is written out with that
// offset, not silently wrapped into (-1, 1)). Refinement uncertainty in
// parens is dropped, and a leading zero before the decimal point is dropped,
// e.g. "-0.35390(4)" -> "-.35390". A coordinate fixed by symmetry has no
// refinement uncertainty and is written by the refinement software padded to
// match the column width of refined values (e.g. "0.500000"), so trailing
// zeros are trimmed down to the true value (-> ".5") - but only when there's
// no uncertainty, since for a genuinely refined value (e.g. "0.7520(5)") a
// trailing zero is real precision and must be kept as-is.
function formatAmcCoordinate(rawValue, allowThirds) {
  if (rawValue === undefined) return rawValue;
  const hasUncertainty = /\(\d+\)/.test(rawValue);
  const value = stripUncertainty(rawValue);
  const numericValue = parseFloat(value);
  if (numericValue === 0) return '0';
  if (allowThirds) {
    const fraction = matchThirdFraction(numericValue);
    if (fraction) return fraction;
  }
  const decimalMatch = value.match(/^(-?)(\d+)\.(\d+)$/);
  if (decimalMatch) {
    const [, sign, intPart, rawDecimals] = decimalMatch;
    const decimals = hasUncertainty ? rawDecimals : rawDecimals.replace(/0+$/, '');
    if (decimals === '') return intPart === '0' ? '0' : `${sign}${intPart}`;
    const intPrefix = intPart === '0' ? '' : intPart;
    return `${sign}${intPrefix}.${decimals}`;
  }
  const intMatch = value.match(/^(-?)(\d+)$/);
  if (intMatch && intMatch[2] === '1') return '0';
  return value;
}

// Occupancies and ADP terms just drop refinement uncertainty, collapse an exact zero
// to "0", and drop a leading zero otherwise - unlike fractional coordinates they are
// NOT wrapped mod 1 (an occupancy of "1.88" stays "1.88"; see conversation re:
// Cadwaladerite's CL3 site, which really represents a Cl/water disorder the CIF
// doesn't itself resolve - so it's kept as literal CIF data) and their trailing zeros
// are kept as-is (they convey the refined value's actual precision).
function formatAmcDecimal(rawValue) {
  // A "?"/"." placeholder for just this one atom (column exists, but this row never
  // got a value) must not leak into the table as literal text - treat it the same as
  // the column being absent entirely, i.e. blank.
  if (rawValue === undefined || isPlaceholderValue(rawValue)) return '';
  const value = stripUncertainty(rawValue);
  if (parseFloat(value) === 0) return '0';
  return value.replace(/^(-?)0\./, '$1.');
}

// --- Precision (significant decimal places) ---
// CIFs often pad every number to a fixed width ("0.07600", "0.50000", "5.43200"), so a
// trailing zero may be padding or genuine precision - the CIF alone can't say which. The
// rules below recover the intended precision from the values reported alongside instead;
// they were checked against ~21,500 published AMC files. A value carrying a refinement
// uncertainty, e.g. "0.7520(5)", is never touched: there, every digit shown is real.
const PLAIN_DECIMAL_RE = /^(-?)(\d+)(?:\.(\d*))?$/;

// Decimal places a value needs once trailing zeros are dropped ("0.07600" -> 3, "0.5000"
// -> 1), or null when the rules don't apply to it: a placeholder, a value with an
// uncertainty, anything other than a plain decimal, or zero (always written "0").
function significantDecimals(rawValue) {
  if (rawValue === undefined || isPlaceholderValue(rawValue) || /\(\d+\)/.test(rawValue)) return null;
  const m = rawValue.trim().match(PLAIN_DECIMAL_RE);
  if (!m || parseFloat(rawValue) === 0) return null;
  return (m[3] || '').replace(/0+$/, '').length;
}

// The value written with `places` decimal places and no leading zero ("0.07600", 4 ->
// ".0760"). Only trailing zeros are ever dropped or added, never a nonzero digit, so a
// value with more significant decimals than `places` keeps all of them.
function withDecimals(rawValue, places) {
  const [, sign, intPart, decimals = ''] = rawValue.trim().match(PLAIN_DECIMAL_RE);
  const digits = decimals.replace(/0+$/, '').padEnd(places, '0');
  if (!digits) return `${sign}${intPart}`;
  return `${sign}${intPart === '0' ? '' : intPart}.${digits}`;
}

// Places for a value given the values reported alongside it (the rest of its row): at
// least as many as the least precise of them. Values in one row are normally reported to
// similar precision, so "0.43700" next to "0.05521" and "0.83810" is .4370, not .437 - but
// a row can legitimately mix 4 and 5 places (".1867 .19583 .2905"), which is why the floor
// is the least precise neighbour rather than the most precise one.
function placesAmongNeighbours(rawValue, neighbours) {
  const others = neighbours.map(significantDecimals).filter(p => p !== null);
  return Math.max(significantDecimals(rawValue), others.length ? Math.min(...others) : 0);
}

// Cell lengths padded with zeros ("5.43200 5.43200 10.12300") lose the zeros that a, b
// and c all end with (-> 5.432 5.432 10.123). Only shared zeros go, and none are ever
// added: a, b and c are often reported to different precision (8.306 8.52 6.043), so
// one length ending in zero is no evidence of padding on its own. When all three are the
// same number (a cubic cell) they're no evidence for each other either, so a single
// trailing zero is kept (8.1010 is usually real) and only a run of two or more goes.
function trimSharedZeros(rawValues) {
  const decimals = rawValues.map(raw => (significantDecimals(raw) === null ? null : (raw.trim().match(PLAIN_DECIMAL_RE)[3] || '')));
  if (decimals.some(d => d === null)) return rawValues.map(stripUncertainty);
  let shared = Math.min(...decimals.map(d => d.length - d.replace(/0+$/, '').length));
  const allSame = rawValues.every(raw => raw.trim() === rawValues[0].trim());
  if (allSame && shared < 2) shared = 0;
  return rawValues.map((raw, i) => withDecimals(raw, decimals[i].length - shared));
}

// Coordinates fixed by symmetry - multiples of 1/8 (0, .125, .25, .5, .75 ...) - are
// written as short as possible rather than padded to their neighbours' precision.
const isEighthMultiple = v => Math.abs(v * 8 - Math.round(v * 8)) < 1e-9;

// Rewrites the precision of an atom table's cells in place (rows as built by
// buildAtomTableRows; the raw* arrays hold the matching CIF strings, one entry per row):
//  - x, y, z: a coordinate fixed by symmetry (a multiple of 1/8, or 1/3 / 2/3 in a
//    hexagonal cell) stays short; any other gets at least as many places as the least
//    precise of the other refined coordinates in its row (a lone .289 among 4-place values
//    becomes .2890).
//  - occ: trailing zeros dropped (.5000 -> .5); occupancies are mostly simple fractions.
//  - Uiso/Biso: at least as many places as the column's median, so a column padded to
//    "0.00840" comes out .0084, while a .065 among 4-place values stays .0650.
//  - U(i,j): like coordinates, at least the least precise of the atom's other five terms.
function applyPrecision(rows, rawCoords, rawOcc, rawIso, rawAniso, allowThirds) {
  rawCoords.forEach((raws, i) => {
    const refined = raws.map(raw => {
      if (significantDecimals(raw) === null) return false;
      const v = parseFloat(raw);
      return !isEighthMultiple(v) && !(allowThirds && matchThirdFraction(v));
    });
    raws.forEach((raw, k) => {
      if (!refined[k]) return;
      const neighbours = raws.filter((_, kk) => kk !== k && refined[kk]);
      rows[i][1 + k] = withDecimals(raw, placesAmongNeighbours(raw, neighbours));
    });
  });

  if (rawOcc) {
    rawOcc.forEach((raw, i) => {
      if (rows[i][4] !== '' && significantDecimals(raw) !== null) rows[i][4] = withDecimals(raw, 0);
    });
  }

  if (rawIso) {
    const places = rawIso.map(significantDecimals).filter(p => p !== null).sort((a, b) => a - b);
    const median = places.length ? places[Math.floor((places.length - 1) / 2)] : 0;
    rawIso.forEach((raw, i) => {
      const own = significantDecimals(raw);
      if (own !== null) rows[i][5] = withDecimals(raw, Math.max(own, median));
    });
  }

  if (rawAniso) {
    rawAniso.forEach((raws, i) => {
      raws.forEach((raw, j) => {
        if (significantDecimals(raw) === null) return;
        rows[i][6 + j] = withDecimals(raw, placesAmongNeighbours(raw, raws.filter((_, jj) => jj !== j)));
      });
    });
  }
}

function isFullOccupancy(rawValue) {
  const parsed = parseFloat(stripUncertainty(rawValue));
  return Number.isFinite(parsed) && Math.abs(parsed - 1) < 1e-9;
}

function padColumn(text, width, alignRight) {
  const pad = ' '.repeat(Math.max(0, width - text.length));
  return alignRight ? pad + text : text + pad;
}

// AMC column order differs from the CIF aniso loop's own column order.
const ANISO_COLUMN_ORDER = [
  '_atom_site_aniso_U_11', '_atom_site_aniso_U_22', '_atom_site_aniso_U_33',
  '_atom_site_aniso_U_12', '_atom_site_aniso_U_13', '_atom_site_aniso_U_23',
];

const CELL_ANGLE_TOLERANCE = 0.05;

// Whether this block's own cell is in the hexagonal setting (alpha=beta=90,
// gamma=120), which is when atom coordinates can legitimately be exactly 1/3 or 2/3.
function isHexagonalCellAngles(block) {
  const alpha = parseFloat(stripUncertainty(block.tags['_cell_angle_alpha'] || ''));
  const beta = parseFloat(stripUncertainty(block.tags['_cell_angle_beta'] || ''));
  const gamma = parseFloat(stripUncertainty(block.tags['_cell_angle_gamma'] || ''));
  const is90 = angle => Math.abs(angle - 90) < CELL_ANGLE_TOLERANCE;
  const is120 = angle => Math.abs(angle - 120) < CELL_ANGLE_TOLERANCE;
  return is90(alpha) && is90(beta) && is120(gamma);
}

// The atom loop's isotropic displacement column and whether it is Uiso or Biso.
function isoColumn(atomLoop) {
  // Some CIFs report the isotropic displacement parameter as B instead of U (two
  // different unit conventions for the same physical quantity, B = 8pi^2 * U) via a
  // completely separate tag, _atom_site_B_iso_or_equiv - when that tag is present,
  // it should be used (and labeled "Biso") instead of _atom_site_U_iso_or_equiv.
  const bisoIdx = atomLoop.tags.indexOf('_atom_site_B_iso_or_equiv');
  const uisoIdx = atomLoop.tags.indexOf('_atom_site_U_iso_or_equiv');
  const isoIdx = bisoIdx !== -1 ? bisoIdx : uisoIdx;

  // Some CIFs store the value under _atom_site_U_iso_or_equiv but the column is
  // actually B, not U - the only indicator is a separate _atom_site_thermal_displace_type
  // column reading "Biso" (the tag name itself is misleading there). That type column
  // is authoritative over the value tag's own name when it says Biso.
  const thermalTypeIdx = atomLoop.tags.indexOf('_atom_site_thermal_displace_type');
  const typedAsBiso = thermalTypeIdx !== -1 &&
    atomLoop.rows.some(row => (row[thermalTypeIdx] || '').trim().toLowerCase() === 'biso');
  return { isoIdx, isoLabel: (bisoIdx !== -1 || typedAsBiso) ? 'Biso' : 'Uiso' };
}

// Builds one block's atom table (label, x, y, z, occupancy, Uiso, and the 6 ADP terms
// when refined anisotropically) straight from that block's own _atom_site/
// _atom_site_aniso loops, keeping the CIF's own atom labels and values as-is - no
// relabeling or splitting of disordered sites (that requires chemistry knowledge -
// e.g. which fraction of a mixed site is Cl vs water - that isn't present in the CIF).
function buildAtomTableRows(block) {
  const atomLoop = getAtomSiteLoop(block);
  if (!atomLoop) return null;

  const labelIdx = atomLoop.tags.indexOf('_atom_site_label');
  const xIdx = atomLoop.tags.indexOf('_atom_site_fract_x');
  const yIdx = atomLoop.tags.indexOf('_atom_site_fract_y');
  const zIdx = atomLoop.tags.indexOf('_atom_site_fract_z');
  const occIdx = atomLoop.tags.indexOf('_atom_site_occupancy');
  const { isoIdx, isoLabel } = isoColumn(atomLoop);

  const anisoLoop = getAtomSiteAnisoLoop(block);
  const anisoLabelIdx = anisoLoop ? anisoLoop.tags.indexOf('_atom_site_aniso_label') : -1;
  const anisoColumnIdx = anisoLoop ? ANISO_COLUMN_ORDER.map(tag => anisoLoop.tags.indexOf(tag)) : null;
  const anisoByLabel = new Map();
  if (anisoLoop) {
    for (const row of anisoLoop.rows) anisoByLabel.set(row[anisoLabelIdx], row);
  }

  const allowThirds = isHexagonalCellAngles(block);

  const rows = atomLoop.rows.map(row => {
    const cells = [
      normalizeAtomLabel(row[labelIdx]),
      formatAmcCoordinate(row[xIdx], allowThirds),
      formatAmcCoordinate(row[yIdx], allowThirds),
      formatAmcCoordinate(row[zIdx], allowThirds),
      occIdx !== -1 && !isFullOccupancy(row[occIdx]) ? formatAmcDecimal(row[occIdx]) : '',
      isoIdx !== -1 ? formatAmcDecimal(row[isoIdx]) : '',
    ];
    const anisoRow = anisoByLabel.get(row[labelIdx]);
    for (const anisoTagIdx of anisoColumnIdx || []) {
      cells.push(anisoRow ? formatAmcDecimal(anisoRow[anisoTagIdx]) : '');
    }
    while (cells.length < 12) cells.push('');
    return cells;
  });

  applyPrecision(
    rows,
    atomLoop.rows.map(row => [row[xIdx], row[yIdx], row[zIdx]]),
    occIdx !== -1 ? atomLoop.rows.map(row => row[occIdx]) : null,
    isoIdx !== -1 ? atomLoop.rows.map(row => row[isoIdx]) : null,
    anisoLoop ? atomLoop.rows.map(row => {
      const anisoRow = anisoByLabel.get(row[labelIdx]);
      return anisoColumnIdx.map(j => (anisoRow ? anisoRow[j] : undefined));
    }) : null,
    allowThirds,
  );

  return { rows, isoLabel };
}

// Every atom in the unit cell of each block that has its own _atom_site loop
// (see unitcell.js), as [{ cell, atoms }]. A block's cell, space group and
// symmetry operators are its own, or else those of the blocks without atoms
// (such as a "data_global" block), never another structure's. The
// operations are the space group list's, at the origin the CIF's operators
// put it (see amcSpaceGroupFromCif), so the result is the same as for the
// AMC file of the same structure (unitCellFromAmc).
function unitCellFromCif(data) {
  const shared = data.blocks.filter(block => !getAtomSiteLoop(block));
  const sharedTags = Object.assign({}, ...shared.map(block => block.tags));
  const sharedLoops = shared.flatMap(block => block.loops);
  const results = data.blocks.filter(getAtomSiteLoop).map(block => {
    const view = { tags: { ...sharedTags, ...block.tags }, loops: [...block.loops, ...sharedLoops] };
    const raw = Object.fromEntries(['a', 'b', 'c', 'alpha', 'beta', 'gamma'].map(k => {
      const value = getTag(view, `_cell_${k.length === 1 ? 'length' : 'angle'}_${k}`);
      if (!value) throw new Error(`The CIF has no _cell_${k.length === 1 ? 'length' : 'angle'}_${k}.`);
      return [k, stripUncertainty(value)];
    }));
    const cell = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, parseFloat(v)]));
    const { ops } = amcSpaceGroupFromCif(view, resolveSpaceGroup(view), raw, true);

    const loop = getAtomSiteLoop(block);
    const col = tag => loop.tags.indexOf(tag);
    const [labelIdx, xIdx, yIdx, zIdx, occIdx] = [...ATOM_SITE_TAGS, '_atom_site_occupancy'].map(col);
    const number = value => parseFloat(stripUncertainty(value));
    const given = value => value !== undefined && !isPlaceholderValue(value);
    // The Uiso or Biso, as buildAtomTableRows reads it, and the aniso loop's U_ij terms, or
    // its beta_ij ones (which an AMC file calls B(i,j)).
    const { isoIdx, isoLabel } = isoColumn(loop);
    const anisoLoop = getAtomSiteAnisoLoop(block);
    const [aniso, anisoIdx] = [['U', ANISO_COLUMN_ORDER], ['B', ANISO_COLUMN_ORDER.map(tag => tag.replace('_U_', '_beta_'))]]
      .map(([name, tags]) => [name, anisoLoop ? tags.map(tag => anisoLoop.tags.indexOf(tag)) : []])
      .find(([, idx]) => idx.length && idx.every(k => k !== -1)) || [undefined, []];
    const anisoByLabel = new Map(aniso ? anisoLoop.rows.map(row => [row[anisoLoop.tags.indexOf('_atom_site_aniso_label')], row]) : []);
    const atoms = loop.rows.map(row => {
      const anisoRow = anisoByLabel.get(row[labelIdx]);
      const anisoText = anisoRow ? anisoIdx.map(k => anisoRow[k]) : [];
      return {
        label: normalizeAtomLabel(row[labelIdx]),
        x: number(row[xIdx]),
        y: number(row[yIdx]),
        z: number(row[zIdx]),
        places: [xIdx, yIdx, zIdx].map(k => UnitCell.writtenPlaces(row[k])),
        // A missing occupancy is a full one.
        occ: occIdx !== -1 && !isPlaceholderValue(row[occIdx]) ? number(row[occIdx]) : 1,
        ...(isoIdx !== -1 && given(row[isoIdx]) ? { iso: number(row[isoIdx]), isoPlaces: UnitCell.writtenPlaces(row[isoIdx]) } : {}),
        ...(anisoText.length && anisoText.every(given) ? { aniso: anisoText.map(number), anisoPlaces: Math.max(...anisoText.map(UnitCell.writtenPlaces)) } : {}),
      };
    });
    const labels = { iso: isoIdx !== -1 ? isoLabel : undefined, aniso };
    return { cell, atoms: UnitCell.expandAtoms(cell, ops, atoms), labels, symmetryCount: ops.length };
  });
  if (results.length === 0) throw new Error('No atom data found.');
  return results;
}

// All 12 columns (atom, x, y, z, occ, Uiso, U(1,1)-U(2,3)) are shown.
const VISIBLE_ATOM_COLUMNS = 12;

// One dataset's AMC atom table as lines, header row first and "END" last. rows
// hold atom, x, y, z, occ, the isotropic term and the six anisotropic terms;
// isoLabel is "Uiso" or "Biso" and anisoLabel "U" or "B", whichever the
// source used.
function formatAmcAtomTable(fullRows, isoLabel, anisoLabel = 'U') {
  let rows = fullRows.map(row => row.slice(0, VISIBLE_ATOM_COLUMNS));
  let headers = ['atom', 'x', 'y', 'z', 'occ', isoLabel, ...['1,1', '2,2', '3,3', '1,2', '1,3', '2,3'].map(ij => `${anisoLabel}(${ij})`)]
    .slice(0, VISIBLE_ATOM_COLUMNS);
  let alignRight = headers.map((_, col) => col > 0);

  // Drop any column beyond atom/x/y/z entirely (header included) if not a single
  // atom in this dataset has a value for it - e.g. no anisotropic data at all means
  // 6 empty U(i,j) columns showing headers over nothing but blank cells.
  const keepColumn = headers.map((_, col) => col < 4 || rows.some(r => r[col] !== ''));
  if (keepColumn.includes(false)) {
    headers = headers.filter((_, col) => keepColumn[col]);
    alignRight = alignRight.filter((_, col) => keepColumn[col]);
    rows = rows.map(row => row.filter((_, col) => keepColumn[col]));
  }

  // Each column is padded to the widest value it holds (label included), so
  // columns line up regardless of how long any individual atom label or
  // coordinate is - this is plain fixed-width text, not an HTML table.
  const widths = headers.map((header, col) => Math.max(header.length, ...rows.map(r => r[col].length)));
  const formatRow = cells => cells.map((cell, col) => padColumn(cell, widths[col], alignRight[col])).join('  ').trimEnd();

  return [formatRow(headers), ...rows.map(formatRow), 'END'];
}

// Shows every atom in the unit cell, built from whichever file (CIF or AMC)
// was loaded last by `build` (unitCellFromCif or unitCellFromAmc), under the
// chemistry of the cell as CIF lines (formula, Z, volume, density; see
// UnitCell.chemistry).
function renderUnitCell(fileName, build) {
  const output = document.getElementById('unitCellOutput');
  const status = document.getElementById('unitCellStatus');
  document.getElementById('unitCellSection').hidden = false;
  try {
    const datasets = build();
    const unknown = new Set();
    const idealFormula = imaIdealFormula(currentApiRecord);
    output.value = datasets.map(({ cell, atoms, labels, symmetryCount }, i) => {
      const chem = UnitCell.chemistry(atoms, cell, { symmetryCount, idealFormula });
      chem.unknown.forEach(label => unknown.add(label));
      return [
        ...(datasets.length > 1 ? [`Dataset ${i + 1}`] : []),
        ...UnitCell.chemistryCifLines(chem).flat(),
        '',
        UnitCell.formatTable(UnitCell.mergeSharedSites(cell, atoms), labels),
      ].join('\n');
    }).join('\n\n');
    status.textContent = `From ${fileName}: ${datasets.map(({ atoms }) => atoms.length).join(' + ')} atoms in the cell`
      + (unknown.size ? `. No element found for ${[...unknown].join(', ')}, so they're left out of the formula and there's no density.` : '');
  } catch (err) {
    output.value = '';
    status.textContent = `Error: ${err.message}`;
  }
  autoSizeTextarea(output);
}

let currentCifData = null;
let currentApiRecord = null;
let currentFileName = '';
let currentGMatrix = null;
let currentCellParams = null;
let currentCellVolume = null;

// A fixed row count either wastes space (short header) or forces scrolling (long
// one with a big atom table) - grow the textarea to fit its content instead.
function autoSizeTextarea(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight}px`;
}

const METRIC_TENSOR_AXES = ['a', 'b', 'c'];

function renderMetricTensorTable(container, G) {
  if (!G) {
    container.innerHTML = '';
    return;
  }
  const headerRow = `<tr><th></th>${METRIC_TENSOR_AXES.map(axis => `<th>${axis}</th>`).join('')}</tr>`;
  const bodyRows = G.map((row, i) => {
    const cells = row.map((v, j) => `<td${i === j ? ' class="diagonal"' : ''}>${v.toFixed(4)}</td>`).join('');
    return `<tr><th>${METRIC_TENSOR_AXES[i]}</th>${cells}</tr>`;
  }).join('');
  container.innerHTML = `<table class="matrix-table"><thead>${headerRow}</thead><tbody>${bodyRows}</tbody></table>`;
}

function renderData(data) {
  const metricTensorOutput = document.getElementById('metricTensorOutput');
  const a = parseFloat(stripUncertainty(getTag(data, '_cell_length_a') || ''));
  const b = parseFloat(stripUncertainty(getTag(data, '_cell_length_b') || ''));
  const c = parseFloat(stripUncertainty(getTag(data, '_cell_length_c') || ''));
  const alpha = parseFloat(stripUncertainty(getTag(data, '_cell_angle_alpha') || ''));
  const beta = parseFloat(stripUncertainty(getTag(data, '_cell_angle_beta') || ''));
  const gamma = parseFloat(stripUncertainty(getTag(data, '_cell_angle_gamma') || ''));
  const G = [a, b, c, alpha, beta, gamma].every(Number.isFinite)
    ? computeMetricTensor(a, b, c, alpha, beta, gamma)
    : null;
  renderMetricTensorTable(metricTensorOutput, G);
  // The G-Matrix section stays hidden (it starts hidden in the markup); G is still worked out
  // for the unit cell volume.
  currentGMatrix = G;
  currentCellParams = G ? { a, b, c, alpha, beta, gamma } : null;
  currentCellVolume = G ? computeCellVolume(a, b, c, alpha, beta, gamma) : null;
  document.getElementById('cellVolumeDisplay').textContent = currentCellVolume ? `Unit cell volume: ${currentCellVolume.toFixed(4)} Å³` : '';

  renderAmcHeader(data);
  // The paper-table converter (table2amc.js) takes its header from the same record.
  document.dispatchEvent(new Event('amcheaderchange'));
}

function renderAmcHeader(data) {
  const amcHeaderOutput = document.getElementById('amcHeaderOutput');
  const status = document.getElementById('cifToAmcStatus');
  try {
    amcHeaderOutput.value = buildAmcHeader(data, currentApiRecord, currentFileName, currentNewHeader());
    status.textContent = '';
  } catch (err) {
    amcHeaderOutput.value = '';
    status.textContent = `Error: ${err.message}`;
  }
  autoSizeTextarea(amcHeaderOutput);
  updateSendHeaderBtn();
}

// Send is only usable with an AMC file in the box and a record (?UUID=) to send it to.
function updateSendHeaderBtn() {
  const uuid = new URLSearchParams(window.location.search).get('UUID');
  document.getElementById('sendHeaderBtn').disabled = !uuid || !document.getElementById('amcHeaderOutput').value;
}

// "New header": the record the page was opened from is often only a convenient way in,
// and the CIF belongs to another paper. Then its citation is typed (or corrected) here,
// starting from what the CIF itself says, and every dataset gets it in place of the
// record's.
const NEW_HEADER_FIELDS = { name: 'newHeaderName', authors: 'newHeaderAuthors', journal: 'newHeaderJournal', title: 'newHeaderTitle', locality: 'newHeaderLocality' };

function currentNewHeader() {
  if (!document.getElementById('newHeaderToggle').checked) return null;
  return Object.fromEntries(Object.entries(NEW_HEADER_FIELDS).map(([key, id]) => [key, document.getElementById(id).value.trim()]));
}

// Fills the fields from a newly loaded CIF (never the record). A field the CIF has nothing
// for keeps what was typed, such as a locality, which CIFs rarely give.
function fillNewHeaderFields(data, fileName) {
  const fromCif = amcHeaderFields(cifDatasetViews(data)[0].view, null, fileName);
  for (const [key, id] of Object.entries(NEW_HEADER_FIELDS)) {
    const value = key === 'name' && fromCif.name === 'No Name Found' ? '' : toAscii(fromCif[key] || '');
    if (value) document.getElementById(id).value = value;
  }
}

document.getElementById('newHeaderToggle').addEventListener('change', event => {
  document.getElementById('newHeaderFields').hidden = !event.target.checked;
  if (currentCifData) renderAmcHeader(currentCifData);
});
Object.values(NEW_HEADER_FIELDS).forEach(id => document.getElementById(id).addEventListener('input', () => {
  if (currentCifData) renderAmcHeader(currentCifData);
}));

// Dropping a file onto a .drop-zone feeds it through the zone's file input
// and fires 'change', so drag-and-drop and "choose a file" share one handler.
function setupDropZone(input) {
  const zone = input.closest('.drop-zone');
  const fileLabel = zone.querySelector('.drop-zone-file');
  const allowedExts = input.accept.split(',').map(s => s.trim().toLowerCase()).filter(s => s.startsWith('.'));
  if (input.accept.includes('text/plain')) allowedExts.push('.txt');

  // While a record is loaded from ?UUID= its own files fill the page, so the drop zone waits
  // behind a button; without a record it is all there is, so it shows straight away.
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'drop-zone-toggle';
  zone.before(toggle);
  const setOpen = open => {
    zone.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.innerHTML = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="${open ? 'M3 8h10' : 'M8 3v10M3 8h10'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>` +
      (open ? 'Hide the upload' : `Upload your own ${allowedExts[0]} file`);
  };
  setOpen(!new URLSearchParams(window.location.search).get('UUID'));
  toggle.addEventListener('click', () => setOpen(zone.hidden));

  input.addEventListener('change', () => {
    const file = input.files[0];
    fileLabel.textContent = file ? file.name : '';
    zone.classList.toggle('has-file', !!file);
  });

  let dragDepth = 0;
  zone.addEventListener('dragenter', event => {
    event.preventDefault();
    dragDepth++;
    zone.classList.add('dragover');
  });
  zone.addEventListener('dragover', event => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  zone.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      zone.classList.remove('dragover');
    }
  });
  zone.addEventListener('drop', event => {
    event.preventDefault();
    dragDepth = 0;
    zone.classList.remove('dragover');
    const file = event.dataTransfer.files[0];
    if (!file) return;
    const name = file.name.toLowerCase();
    if (allowedExts.length && !allowedExts.some(ext => name.endsWith(ext))) {
      fileLabel.textContent = `Not a ${allowedExts[0]} file: ${file.name}`;
      zone.classList.remove('has-file');
      return;
    }
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  });
}

// A file dropped just outside a drop zone would otherwise make the browser
// navigate away from the page to open it.
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());

setupDropZone(document.getElementById('fileInput'));

// `withUnitCell` false leaves the Unit Cell Atoms as they are: a record's CIF only fills it
// when the record has nothing it ranks higher (see recordUnitCellSource).
function loadCifText(fileName, text, withUnitCell = true) {
  currentFileName = fileName;
  currentCifData = parseCIF(text);
  fillNewHeaderFields(currentCifData, fileName);
  renderData(currentCifData);
  if (withUnitCell) renderUnitCell(fileName, () => unitCellFromCif(currentCifData));
}

document.getElementById('fileInput').addEventListener('change', event => {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    // A dropped file replaces whichever of the record's CIFs was showing.
    recordCifRequest++;
    markCifSource(null);
    loadCifText(file.name, reader.result);
  };
  reader.readAsText(file);
});

// The record's two CIFs: the original, which the record only has as a file (downloaded
// through the proxy), and the minimal one, whose text is in the record. The AMC header is
// made from the original when there is one; the dropdown under the drop zone changes between them.
const CIF_SOURCE_LABELS = { original: 'original CIF', minimal: 'minimal CIF' };
let recordCifs = {};
let recordCifRequest = 0;

function recordFile(apiRecord, fieldName) {
  const field = (apiRecord.fields || []).find(f => f.field_name === fieldName);
  return field && Array.isArray(field.files) ? field.files[0] : undefined;
}

function setupRecordCifs(apiRecord) {
  const original = recordFile(apiRecord, 'Original CIF');
  const minimal = recordFile(apiRecord, 'Minimal CIF');
  const minimalText = getApiField(apiRecord, 'Minimal CIF Contents');
  recordCifs = {
    original: original && { name: original.original_name, fileUuid: original.file_uuid },
    minimal: (minimal || minimalText) && { name: minimal ? minimal.original_name : 'minimal.cif', fileUuid: minimal && minimal.file_uuid, text: minimalText },
  };
  document.querySelectorAll('#cifSource option').forEach(option => {
    if (option.value in recordCifs) option.hidden = option.disabled = !recordCifs[option.value];
  });
  document.getElementById('cifSourceSwitch').hidden = !recordCifs.original && !recordCifs.minimal;
  const first = ['original', 'minimal'].find(source => recordCifs[source]);
  if (first) loadRecordCif(first);
  // The dropdown's CIF only makes the AMC header; the unit cell comes from its own source.
  const cellSource = recordUnitCellSource(apiRecord);
  if (cellSource && cellSource !== 'amc' && cellSource !== first) showRecordCifUnitCell(cellSource);
}

// What the record's calculations (the Unit Cell Atoms) are made from: its AMC file when it has
// one (shown by showCifFromApiRecord), else its minimal CIF, else its original CIF. A minimal
// CIF made from the AMC file is only a copy, and the original CIF may leave things out (such
// as the space group), so neither replaces the AMC file.
function recordUnitCellSource(apiRecord) {
  if (getApiField(apiRecord, 'AMC File Contents')) return 'amc';
  return ['minimal', 'original'].find(source => recordCifs[source]);
}

async function recordCifText(cif) {
  if (cif.text === undefined) cif.text = (await fetchCifFile(cif.fileUuid)).text;
  return cif.text;
}

async function showRecordCifUnitCell(source) {
  const cif = recordCifs[source];
  try {
    const data = parseCIF(await recordCifText(cif));
    renderUnitCell(cif.name, () => unitCellFromCif(data));
  } catch (err) {
    renderUnitCell(cif.name, () => { throw new Error(`Could not load the record's ${CIF_SOURCE_LABELS[source]}: ${err.message}`); });
  }
}

// null for a dropped file, which the dropdown then names.
function markCifSource(source) {
  document.getElementById('cifSource').value = source || 'file';
}

async function loadRecordCif(source) {
  const cif = recordCifs[source];
  const label = CIF_SOURCE_LABELS[source];
  const status = document.getElementById('cifToAmcStatus');
  const request = ++recordCifRequest;
  markCifSource(source);
  try {
    if (cif.text === undefined) status.textContent = `Downloading the record's ${label}...`;
    await recordCifText(cif);
    // Switched again, or a file was dropped, while this one downloaded.
    if (request !== recordCifRequest) return;
    loadCifText(cif.name, cif.text, recordUnitCellSource(currentApiRecord) === source);
    // renderData leaves an error here if the header couldn't be built.
    if (!status.textContent) status.textContent = `From the record's ${label} (${cif.name}).`;
  } catch (err) {
    if (request === recordCifRequest) status.textContent = `Error loading the record's ${label}: ${err.message}`;
  }
}

document.getElementById('cifSource').addEventListener('change', event => loadRecordCif(event.target.value));

// odrRruffCifViewer is injected by odr-rruff-cifviewer.php via
// wp_localize_script. Records are fetched through the plugin's own REST route,
// which calls the ODR API server-side: the browser can't call the API directly
// because it answers the CORS preflight with 405, and this way the token and
// credentials never reach the browser.
const cifViewerConfig = typeof window.odrRruffCifViewer === 'object' && window.odrRruffCifViewer ? window.odrRruffCifViewer : {};

let lastApiRequestTime = 0;

async function rateLimitedFetch(url, options) {
  const wait = Math.max(0, lastApiRequestTime + 1000 - Date.now());
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  lastApiRequestTime = Date.now();
  return fetch(url, options);
}

async function fetchAmcsdRecord(uuid) {
  return fetchFromProxy(`${cifViewerConfig.recordProxyUrl}${encodeURIComponent(uuid)}`);
}

// One of the record's CIF files, as { text }.
async function fetchCifFile(fileUuid) {
  return fetchFromProxy(`${cifViewerConfig.fileProxyUrl}${encodeURIComponent(fileUuid)}`);
}

// Sends a CIF to the record's Minimal CIF file and Minimal CIF Contents text (the plugin's
// admin-only minimal-cif route), as { replaced, fileName, removed, length }.
async function sendMinimalCif(recordUuid, text) {
  return fetchFromProxy(cifViewerConfig.minimalCifUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordUuid, text }),
  });
}

// Sends an AMC file to the record's AMC File and AMC File Contents text (the plugin's
// admin-only amc-file route), as { replaced, fileName, removed, length }.
async function sendAmcFile(recordUuid, text) {
  return fetchFromProxy(cifViewerConfig.amcFileUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordUuid, text }),
  });
}

// The IMA mineral names for Paper Table -> AMC's Name list, as { minerals: [{ name, uuid }] }.
async function fetchMineralList() {
  return fetchFromProxy(cifViewerConfig.mineralsUrl);
}

// The Bibliography record with this Reference ID, as { referenceId, record }.
async function fetchReference(referenceId) {
  return fetchFromProxy(`${cifViewerConfig.referenceUrl}${encodeURIComponent(referenceId)}`);
}

// Saves an AMC file of one dataset as a new AMCSD record (the plugin's admin-only new-amc-record route),
// which gives it the next AMCSD code and links it to the reference and IMA mineral:
// { recordUuid, code, fileName, text, reference, mineral, public }.
async function createAmcRecord({ text, name, referenceId, locality, makePublic }) {
  return fetchFromProxy(cifViewerConfig.newAmcRecordUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, name, referenceId, locality, makePublic }),
  });
}

async function fetchFromProxy(url, options = {}) {
  // The nonce lets WordPress recognise a logged-in admin, so the route can
  // include the detailed reason when something goes wrong.
  const headers = { ...options.headers, ...(cifViewerConfig.restNonce ? { 'X-WP-Nonce': cifViewerConfig.restNonce } : {}) };
  const res = await rateLimitedFetch(url, { ...options, headers, credentials: 'same-origin' });
  if (!res.ok) {
    let message = `Request failed: ${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body && body.message) message = body.message;
    } catch {}
    throw new Error(message);
  }
  return res.json();
}

// The AMCSD Record section starts hidden and only shows when the record couldn't be loaded.
function showRecordProblem(message) {
  document.getElementById('apiStatus').textContent = message;
  document.getElementById('apiSection').hidden = false;
}

async function fetchRecordForUuid(uuid) {
  const status = document.getElementById('apiStatus');
  if (!cifViewerConfig.recordProxyUrl) {
    showRecordProblem('Error: the viewer is missing its server configuration.');
    return;
  }
  status.textContent = 'Fetching...';
  try {
    currentApiRecord = await fetchAmcsdRecord(uuid);
    status.textContent = 'Fetched successfully.';
    if (currentCifData) renderData(currentCifData);
    else renderData({ blockName: '', tags: {}, loops: [], blocks: [] });
    // Also turn the record's AMC file into a CIF (amc2cif-ui.js, loaded after this file),
    // and its CIF into an AMC header.
    showCifFromApiRecord(currentApiRecord);
    setupRecordCifs(currentApiRecord);
  } catch (err) {
    showRecordProblem(`Error: ${err.message}`);
  }
}

// The record loads automatically from ?UUID=<record-uuid> in the page URL.
const recordId = new URLSearchParams(window.location.search).get('UUID');
if (recordId) {
  fetchRecordForUuid(recordId.trim());
} else {
  showRecordProblem('No record UUID in URL (expected ?UUID=...).');
}

function copyTextarea(id) {
  const textarea = document.getElementById(id);
  textarea.select();
  navigator.clipboard.writeText(textarea.value).catch(() => document.execCommand('copy'));
}

document.getElementById('copyHeaderBtn').addEventListener('click', () => copyTextarea('amcHeaderOutput'));
document.getElementById('copyUnitCellBtn').addEventListener('click', () => copyTextarea('unitCellOutput'));
document.getElementById('copyCitationBtn').addEventListener('click', () => copyTextarea('citationOutput'));

// Each output box is read-only until its Edit button (data-edits names the
// box) is pressed; pressing it again (Done) locks the box with the edits kept.
// Copy, Download and Send take whatever the box holds, edits included.
function setupEditButton(button) {
  const box = document.getElementById(button.dataset.edits);
  if (!box) return;
  button.addEventListener('click', () => {
    const editing = box.readOnly;
    box.readOnly = !editing;
    box.classList.toggle('editing', editing);
    button.textContent = editing ? 'Done' : 'Edit';
    if (editing) box.focus();
  });
  box.addEventListener('input', () => autoSizeTextarea(box));
}
document.querySelectorAll('button[data-edits]').forEach(setupEditButton);

// --- Folder tabs ---
// The converter's sections sit behind a row of folder tabs, one per section
// (named by its title), and only the chosen section shows. A section the page
// keeps hidden until it has something to show (G-Matrix, Unit Cell Atoms) gets
// its tab when it appears. The chosen tab is remembered in the viewer's browser,
// and comes back to the front when its section appears later in the load. The
// AMCSD Record box, shown only when a record can't be loaded, isn't a tab: it
// stays above the tabs so the problem can't sit unseen behind one.
// When the tabs don't fit on one row they first get tighter (less padding,
// smaller text), and only if that isn't enough (a narrow window) give way to
// a single tab holding a dropdown of the sections: a second row of tabs would
// leave the first floating above the card.
const ACTIVE_TAB_KEY = 'cifViewerTab';

function readActiveTab() {
  try {
    return localStorage.getItem(ACTIVE_TAB_KEY);
  } catch {
    return null;
  }
}

function writeActiveTab(id) {
  try {
    localStorage.setItem(ACTIVE_TAB_KEY, id);
  } catch {
    // Storage blocked (private window): tabs still switch, the choice just isn't remembered.
  }
}

function setupFolderTabs() {
  const panel = document.getElementById('panel');
  if (!panel) return;
  const sections = [...panel.children].filter(section => section.id && section.id !== 'apiSection'
    && section.firstElementChild && section.firstElementChild.tagName === 'H3');
  if (!sections.length) return;

  const bar = document.createElement('nav');
  bar.className = 'folder-tabs';
  bar.setAttribute('role', 'tablist');
  sections[0].before(bar);
  panel.classList.add('has-folder-tabs');

  // The dropdown shown in place of the tabs when they don't fit.
  const picker = document.createElement('select');
  picker.className = 'folder-tab-picker';
  picker.setAttribute('aria-label', 'Section');
  bar.appendChild(picker);

  const tabs = new Map();
  let active = null;
  let wanted = readActiveTab();

  const select = section => {
    active = section;
    for (const [s, tab] of tabs) {
      const on = s === section;
      s.classList.toggle('active-tab', on);
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    picker.value = section ? section.id : '';
    // A box sized while its section was out of view measured as empty, so it's sized again.
    if (section) section.querySelectorAll('textarea').forEach(t => { if (t.style.height) autoSizeTextarea(t); });
  };
  const shown = () => sections.filter(section => !section.hidden);
  // Tabs, tighter tabs or dropdown: the tabs are measured on one row, at their
  // full size and then tighter, and the first that fits the card's width is used.
  const fit = () => {
    const overflows = () => bar.scrollWidth > bar.clientWidth + 1;
    bar.classList.remove('tight', 'compact');
    if (!overflows()) return;
    bar.classList.add('tight');
    if (overflows()) bar.classList.replace('tight', 'compact');
  };
  const refresh = () => {
    for (const [section, tab] of tabs) tab.hidden = section.hidden;
    for (const option of picker.options) option.hidden = option.disabled = document.getElementById(option.value).hidden;
    const pick = shown().find(section => section.id === wanted);
    if (pick) {
      if (pick !== active) select(pick);
    } else if (!active || active.hidden) {
      select(shown()[0] || null);
    }
    fit();
  };
  const choose = section => {
    wanted = section.id;
    writeActiveTab(wanted);
    select(section);
  };

  for (const section of sections) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'folder-tab';
    tab.id = `${section.id}Tab`;
    tab.textContent = section.firstElementChild.textContent;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', section.id);
    section.setAttribute('role', 'tabpanel');
    section.setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('click', () => choose(section));
    tab.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const list = shown();
      const next = list[(list.indexOf(section) + (event.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length];
      choose(next);
      tabs.get(next).focus();
    });
    tabs.set(section, tab);
    picker.before(tab);
    picker.appendChild(new Option(tab.textContent, section.id));
    new MutationObserver(refresh).observe(section, { attributes: true, attributeFilter: ['hidden'] });
  }
  picker.addEventListener('change', () => choose(document.getElementById(picker.value)));
  let width = 0;
  const onResize = () => {
    if (panel.clientWidth === width) return;
    width = panel.clientWidth;
    fit();
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(onResize).observe(panel);
  else window.addEventListener('resize', onResize);
  refresh();
}

setupFolderTabs();

// Runs a submit.js call, showing "Sending..." then the result in `statusId` -
// shared by every "Send" button so each one only has to say what to send.
async function runSubmit(statusId, submitFn) {
  const status = document.getElementById(statusId);
  status.textContent = 'Sending...';
  try {
    await submitFn();
    status.textContent = 'Sent.';
  } catch (err) {
    status.textContent = `Error: ${err.message}`;
  }
}

function currentDatabaseCode() {
  return getApiField(currentApiRecord, 'database_code_amcsd') ||
    (currentCifData ? getTag(currentCifData, '_database_code_amcsd') : undefined);
}

document.getElementById('sendGMatrixBtn').addEventListener('click', () => {
  runSubmit('sendGMatrixStatus', () => submitGMatrix({
    gMatrix: currentGMatrix,
    cell: currentCellParams,
    cellVolume: currentCellVolume,
    databaseCode: currentDatabaseCode(),
  }));
});

// Header lines (amcHeaderLines' order) word-wrapped at 80 characters, except the journal line
// (the third), which AMC files keep whole even when a DOI link makes it longer.
function wrapHeaderLines(lines) {
  return lines.flatMap((line, i) => (i === 2 ? [toAscii(line)] : wrapText(toAscii(line), 80)));
}

function wrapText(text, maxWidth) {
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if (current && (current + ' ' + word).length > maxWidth) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function parseCitationString(citation) {
  const cleaned = normalizeMinusSigns(citation).trim().replace(/\s+/g, ' ');

  const yearMatch = cleaned.match(/^(.*?)\s*\((\d{4})\)\s*(.*)$/);
  if (!yearMatch) return null;
  const authors = yearMatch[1].trim();
  const year = yearMatch[2];
  const remainder = yearMatch[3].trim();

  // Greedy title capture backtracks to the LAST ". " in the string, which is what
  // separates the title from "Journal Volume, Pages" even when the title itself
  // contains internal periods (e.g. "...carbonates. III. Crystal structures...")
  const tailMatch = remainder.match(/^(.*)\.\s+([A-Za-z][A-Za-z .]*?)\s+([A-Za-z0-9]+(?:\([^)]*\))?),\s*(\d+(?:-\d+)?)\s*$/);
  if (!tailMatch) return null;

  const titleRaw = tailMatch[1].trim();
  const journal = tailMatch[2].trim();
  const volume = tailMatch[3].trim();
  const pages = tailMatch[4].trim();
  const journalLine = `${journal} ${volume} (${year}) ${pages}`;

  let mineralName = null;
  let localityLine = null;
  let title = titleRaw;

  // "New mineral" description papers reliably end in "...a new X mineral from <locality>."
  // and start with "<MineralName>, <formula...>, ..." - pull both out when that pattern shows up
  const hasMineralWord = /\bmineral\b/i.test(titleRaw);
  const localityMatch = hasMineralWord && titleRaw.match(/^(.*)\bfrom\s+(.+)$/i);

  if (localityMatch) {
    const titleMain = localityMatch[1].trim().replace(/,$/, '');
    const locality = localityMatch[2].trim();
    title = `${titleMain} from ${locality}`;
    localityLine = `Locality: ${locality}`;

    const nameMatch = titleRaw.match(/^([A-Z][^,]*),/);
    if (nameMatch) mineralName = nameMatch[1].trim();
  }

  return {
    mineralName: mineralName ? sanitizeCitationText(mineralName) : null,
    authors: sanitizeCitationText(authors),
    journalLine: sanitizeCitationText(journalLine),
    title: sanitizeCitationText(title),
    localityLine: localityLine ? sanitizeCitationText(localityLine) : null,
  };
}

function formatCitationBlock(citation) {
  const parsed = parseCitationString(citation);
  if (!parsed) return null;
  const lines = [];
  if (parsed.mineralName) lines.push(parsed.mineralName);
  lines.push(parsed.authors);
  lines.push(parsed.journalLine);
  lines.push(parsed.title);
  if (parsed.localityLine) lines.push(parsed.localityLine);
  // Same line-wrapping method as the AMC header: word-wrap every line at 80 chars.
  return lines.flatMap(line => wrapText(toAscii(line), 80)).join('\n');
}

document.getElementById('formatCitationBtn').addEventListener('click', () => {
  const input = document.getElementById('citationInput').value;
  const status = document.getElementById('citationStatus');
  const output = document.getElementById('citationOutput');

  const formatted = formatCitationBlock(input);
  if (formatted === null) {
    status.textContent = "Couldn't parse that citation - expected format: Authors (Year) Title. Journal Volume, Pages";
    output.value = '';
  } else {
    status.textContent = '';
    output.value = formatted;
  }
  autoSizeTextarea(output);
});

document.getElementById('citationInput').addEventListener('input', event => autoSizeTextarea(event.target));
