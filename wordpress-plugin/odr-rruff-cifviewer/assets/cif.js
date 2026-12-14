// Reading CIF text, and working out the space group a CIF is in (the exact entry of the
// space group list: setting and origin shift). Shared by the viewer (app.js) and the
// symmetry page (symmetry-page.js). Needs spacegroups.js, symmetry.js and spacegroupdata.js.

function tokenizeLine(line) {
  const tokens = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && /\s/.test(line[i])) i++;
    if (i >= len) break;
    if (line[i] === '#') break;
    if (line[i] === "'" || line[i] === '"') {
      // Per the CIF spec, a quote only closes the string when immediately
      // followed by whitespace or end-of-line - an embedded quote with no
      // following space (e.g. the apostrophe in "D'Ippolito") is just part
      // of the value, not a terminator.
      const quote = line[i];
      const start = i + 1;
      let end = start;
      while (end < len && !(line[end] === quote && (end + 1 >= len || /\s/.test(line[end + 1])))) end++;
      tokens.push(line.slice(start, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < len && !/\s/.test(line[i])) i++;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

// Tracks which source line produced each token (a semicolon-delimited multi-line
// string counts as living on the line it started on), and whether that token came
// from such a multi-line block, so loop rows can be grouped by physical line rather
// than by counting up to the declared tag count - a loop row that's missing (or has
// an extra) trailing "." placeholder is a common real-world CIF typo, and count-based
// chunking lets that single typo desync every row after it. Line-based grouping is
// only safe for loops where each row genuinely is one physical line though - a row
// can legitimately spread its columns across several lines by giving one of them as
// a semicolon block (common in bibliographic loops like _publ_author_name, where the
// footnote/address columns are often multi-line blocks on their own lines) - isBlock
// lets the loop-row logic detect that and fall back to plain count-based chunking.
function tokenizeCIF(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const tokens = [];
  const tokenLineIndex = [];
  const tokenIsBlock = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith(';')) {
      const startLine = i;
      const content = [line.slice(1)];
      i++;
      while (i < lines.length && !lines[i].startsWith(';')) {
        content.push(lines[i]);
        i++;
      }
      i++;
      tokens.push(content.join('\n').trim());
      tokenLineIndex.push(startLine);
      tokenIsBlock.push(true);
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const lineTokens = tokenizeLine(line);
    tokens.push(...lineTokens);
    for (let k = 0; k < lineTokens.length; k++) {
      tokenLineIndex.push(i);
      tokenIsBlock.push(false);
    }
    i++;
  }
  return { tokens, tokenLineIndex, tokenIsBlock };
}

function parseCIF(text) {
  const { tokens, tokenLineIndex, tokenIsBlock } = tokenizeCIF(normalizeMinusSigns(text));
  // A CIF file can have multiple `data_` blocks (e.g. a "data_global" bibliographic
  // block plus one or more structural blocks like "data_I"/"data_II" for separately
  // refined twin domains). `blocks` keeps each one separate so callers that care about
  // block boundaries (e.g. per-dataset atom tables) can see them; the top-level
  // tags/loops/blockName remain a flat merge across all blocks for existing callers.
  const result = { blockName: '', tags: {}, loops: [], blocks: [] };
  let currentBlock = { blockName: '', tags: {}, loops: [] };
  result.blocks.push(currentBlock);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^data_/i.test(tok)) {
      currentBlock = { blockName: tok.slice(5), tags: {}, loops: [] };
      result.blocks.push(currentBlock);
      result.blockName = currentBlock.blockName;
      i++;
      continue;
    }
    if (/^loop_$/i.test(tok)) {
      i++;
      const loopTags = [];
      while (i < tokens.length && tokens[i].startsWith('_')) {
        loopTags.push(tokens[i]);
        i++;
      }
      // Collect this loop's data tokens first (without chunking into rows yet) so we
      // can decide how to split them into rows based on what's actually in there.
      const dataTokens = [];
      const dataLines = [];
      let anyBlockToken = false;
      while (
        i < tokens.length &&
        !tokens[i].startsWith('_') &&
        !/^loop_$/i.test(tokens[i]) &&
        !/^data_/i.test(tokens[i])
      ) {
        dataTokens.push(tokens[i]);
        dataLines.push(tokenLineIndex[i]);
        if (tokenIsBlock[i]) anyBlockToken = true;
        i++;
      }

      // Some CIFs (apparently converted from an .amc file by another tool) leak
      // that format's own "END" table-terminator in as stray trailing text after
      // the loop's real data - it's never legitimate loop data, so drop it before
      // chunking into rows, or it becomes a bogus extra row (e.g. a fake atom
      // labeled "END").
      while (dataTokens.length > 0 && /^END$/i.test(dataTokens[dataTokens.length - 1])) {
        dataTokens.pop();
        dataLines.pop();
      }

      const rows = [];
      if (anyBlockToken) {
        // A row's columns are spread across several physical lines (e.g. a
        // bibliographic loop with footnote/address as their own semicolon blocks) -
        // line boundaries don't mark row boundaries here, so just chunk by count.
        for (let start = 0; start < dataTokens.length; start += loopTags.length) {
          const row = dataTokens.slice(start, start + loopTags.length);
          while (row.length < loopTags.length) row.push('');
          rows.push(row);
        }
      } else {
        // Purely tabular data (e.g. _atom_site) is reliably one full row per physical
        // line, so group by line - this way a row that's missing (or has an extra)
        // trailing "." placeholder can't desync every row after it.
        let row = [];
        let rowLine = dataLines[0];
        for (let k = 0; k < dataTokens.length; k++) {
          if (row.length > 0 && dataLines[k] !== rowLine) {
            while (row.length < loopTags.length) row.push('');
            rows.push(row.slice(0, loopTags.length));
            row = [];
          }
          rowLine = dataLines[k];
          row.push(dataTokens[k]);
        }
        if (row.length > 0) {
          while (row.length < loopTags.length) row.push('');
          rows.push(row.slice(0, loopTags.length));
        }
      }
      const loop = { tags: loopTags, rows };
      currentBlock.loops.push(loop);
      result.loops.push(loop);
      continue;
    }
    if (tok.startsWith('_')) {
      const tag = tok;
      i++;
      if (i < tokens.length) {
        currentBlock.tags[tag] = tokens[i];
        result.tags[tag] = tokens[i];
        i++;
      }
      continue;
    }
    i++;
  }
  // Drop the placeholder block pushed before any "data_" token was seen, if nothing
  // was ever added to it (a well-formed CIF always starts with a data_ block).
  if (result.blocks[0].blockName === '' && Object.keys(result.blocks[0].tags).length === 0 && result.blocks[0].loops.length === 0 && result.blocks.length > 1) {
    result.blocks.shift();
  }
  return result;
}

function getLoopValues(data, tag) {
  for (const loop of data.loops) {
    const idx = loop.tags.indexOf(tag);
    if (idx !== -1) return loop.rows.map(row => row[idx]);
  }
  return null;
}

// Besides CIF's own formal null markers ("?" and "."), an unfilled publCIF template
// commonly leaves software-specific boilerplate behind instead, e.g. "Title (type
// here to add)" or "(type here to add abstract)" - that's just as much a placeholder
// as "?" and must be treated as missing data too, or it wins over real API data
// (e.g. the actual title) instead of falling back to it.
function isPlaceholderValue(value) {
  return value === undefined || value === '?' || value === '.' || /\(type here to add\b/i.test(value);
}

function getTag(data, tag) {
  const value = data.tags[tag];
  return isPlaceholderValue(value) ? undefined : value;
}

function getApiField(apiRecord, fieldName) {
  if (!apiRecord || !Array.isArray(apiRecord.fields)) return undefined;
  const field = apiRecord.fields.find(f => f.field_name === fieldName);
  if (!field || field.value === undefined || field.value === null || field.value === '') return undefined;
  return normalizeMinusSigns(field.value);
}

// Text pasted from PDFs, Word, web pages and the API can use look-alike dashes
// (Unicode minus, en/em dashes, non-breaking hyphens, full-width minus...) where
// a negative sign or page range is meant. Those break number parsing and don't
// belong in AMC/CIF files, so every one becomes the plain keyboard hyphen-minus. Text
// copied from PDFs can also hold the Symbol font's minus (U+F02D, a private-use character
// that shows as a box), superscript and heavy minus signs, and Windows-1252 dashes read
// as Latin-1 (U+0096, U+0097).
// Long dashes and rules (U+2E3A, U+2E3B, U+23AF, U+2500, U+2501) and the vertical-text
// dashes (U+FE31, U+FE32) are the same, and so is a minus sign whose UTF-8 bytes were read
// as Windows-1252 or Latin-1 ("âˆ’" for −, "â€“" for –, "â€”" for —).
const MINUS_SIGN_RE = /[\u2010-\u2015\u2212\u2043\u02D7\uFE58\uFE63\uFF0D\u2796\u207B\u208B\uF02D\u0096\u0097\u2E3A\u2E3B\u23AF\u2500\u2501\uFE31\uFE32]/g;
const MOJIBAKE_MINUS_RE = /\u00E2(?:\u02C6\u2019|\u0088\u0092|\u20AC[\u201C\u201D\u2018]|\u0080[\u0093\u0094\u0091])/g;

function normalizeMinusSigns(text) {
  return String(text).replace(MOJIBAKE_MINUS_RE, '-').replace(MINUS_SIGN_RE, '-');
}

function convertHermannMauguinToWyckoffSpaceGroup(hmSpaceGroup) {
  if (!hmSpaceGroup) return '';

  // An origin-choice/setting suffix (": 1", ": 2", ": H") is appended after
  // the symbol itself, e.g. "P 1 1 m : 1" -> "Pm:1" - pull it off before the
  // axis-setting cleanup below (which strips lone "1"s, and would otherwise
  // eat the "1" here too), then reattach it verbatim at the end.
  const originMatch = hmSpaceGroup.match(/\s*:\s*(\S+)\s*$/);
  const originSuffix = originMatch ? `:${originMatch[1]}` : '';
  const symbol = originMatch ? hmSpaceGroup.slice(0, originMatch.index) : hmSpaceGroup;

  let numSpaces = 0;
  for (const ch of symbol) {
    if (ch === ' ') numSpaces++;
  }

  let wyckoff = symbol;
  if (numSpaces > 1 && !symbol.includes('P 3') && !symbol.includes('P -3')) {
    wyckoff = wyckoff.split(' 1').join('');
  }

  // Some CIFs write screw-axis subscripts as e.g. "2(1)" instead of "21" -
  // (n) always means the same thing as the digit-pair form, so normalize it
  // to the digit-pair form first and let the table below turn it into "2_1".
  wyckoff = wyckoff.replace(/\((\d+)\)/g, '$1');

  const digitPairs = [
    ['21', '2_1'], ['31', '3_1'], ['32', '3_2'],
    ['41', '4_1'], ['42', '4_2'], ['43', '4_3'],
    ['61', '6_1'], ['62', '6_2'], ['63', '6_3'], ['64', '6_4'], ['65', '6_5'],
  ];
  for (const [search, replace] of digitPairs) {
    wyckoff = wyckoff.split(search).join(replace);
  }

  wyckoff = wyckoff.split(' ').join('');
  if (wyckoff.length === 1) wyckoff += '1';

  wyckoff = wyckoff.toLowerCase();
  wyckoff = wyckoff.charAt(0).toUpperCase() + wyckoff.slice(1);

  return wyckoff + originSuffix;
}

function getSpaceGroupSymbolFromITNumber(number) {
  const entries = SPACE_GROUP_TABLE[number];
  if (!entries) return undefined;
  // Only unambiguous when the IT number maps to a single Wyckoff symbol;
  // numbers with multiple axis-setting synonyms need the H-M text to disambiguate
  return entries.length === 1 ? entries[0] : undefined;
}

function resolveSpaceGroup(data) {
  const itNumber = getTag(data, '_space_group_IT_number');
  const hmText = getTag(data, '_symmetry_space_group_name_H-M') || getTag(data, '_space_group_name_H-M_alt');

  if (itNumber) {
    const calculated = getSpaceGroupSymbolFromITNumber(Number(itNumber));
    if (calculated) return calculated;

    if (hmText) {
      const converted = convertHermannMauguinToWyckoffSpaceGroup(hmText);
      const entries = SPACE_GROUP_TABLE[Number(itNumber)] || [];
      if (entries.includes(converted)) return converted;
    }
  }

  if (hmText) return convertHermannMauguinToWyckoffSpaceGroup(hmText);

  return '';
}

// The space group for the AMC cell line, checked against Downs' space group
// list (SPACE_GROUP_GENERATORS, from spacegroupdata.js). When the CIF lists its
// symmetry operators, they also say whether the structure is given with a
// shifted origin: operators that match the group itself give the plain symbol;
// operators that match it moved to an origin p ({M|t} -> {M | t + Mp - p})
// give "*" plus the symbol, with p on the line after the cell parameters, as
// AMCSD writes it. Returns { symbol, setting, shiftLine, ops } (setting as in the list's ':n', '' for none; shiftLine null when
// there is no shift; ops the group's operations at that origin, as 4x4
// matrices, identity first). Throws when the CIF has no space group, the group isn't in the
// list, or the CIF's operators match it at no origin.
function cifSymmetryOperators(data) {
  return getLoopValues(data, '_space_group_symop_operation_xyz') || getLoopValues(data, '_symmetry_equiv_pos_as_xyz');
}

// The space group a CIF with no space group tag has, worked out from its symmetry operators
// (see SpaceGroupSymmetry.groupsFromOperators). Groups in the list that differ only in their
// name have the same operators, so the operators alone can't tell them apart: `pickFirst`
// takes the first anyway (fine for the unit cell, whose operations are the same either way),
// otherwise that's an error. Throws when there are no operators or none of the groups fit.
function spaceGroupFromOperators(data, pickFirst) {
  const opsText = cifSymmetryOperators(data);
  if (!opsText) throw new Error('The CIF has no space group and no symmetry operators.');
  const names = SpaceGroupSymmetry.groupsFromOperators(SPACE_GROUP_GENERATORS, opsText);
  if (!names.length) throw new Error("The CIF has no space group, and its symmetry operators don't match any group in the space group list.");
  if (names.length > 1 && !pickFirst) {
    throw new Error(`The CIF has no space group, and its symmetry operators fit more than one group in the list: ${names.join(', ')}.`);
  }
  return names[0];
}

function amcSpaceGroupFromCif(data, sg, cell, pickFirst = false) {
  const S = SpaceGroupSymmetry;
  if (!sg) sg = spaceGroupFromOperators(data, pickFirst);
  // A CIF origin-choice suffix ("Fd-3m:2") isn't part of the list's names.
  const name = sg.replace(/:.*$/, '');
  const settings = S.groupSettings(SPACE_GROUP_GENERATORS, name);
  if (!settings.length) throw new Error(`Space group ${name} is not in the space group list.`);

  const opsText = cifSymmetryOperators(data);
  const cellSetting = S.settingFromCell(cell, settings);
  const cellIsClear = S.cellGivesSetting(cell, settings);
  if ((cellIsClear || !opsText) && !settings.includes(cellSetting)) {
    throw new Error(S.missingSettingMessage(name, cellSetting, settings));
  }
  if (!opsText) {
    return { symbol: sg, setting: cellSetting, shiftLine: null, ops: S.groupOperators(SPACE_GROUP_GENERATORS, name, cellSetting) };
  }
  const target = new Set(opsText.map(S.normalizeOperator));
  if (target.has(null)) throw new Error("Could not read the CIF's symmetry operators.");

  // The cell's own setting first, then any other setting the list has. No
  // shift at all is tried first, then the list's own starred shifts for the
  // group, so a match is written the way the list writes it. When the cell
  // itself gives the setting (one angle not 90, or one written "90.0"), the
  // operators have to be in that setting: a match in another one is an error.
  const zero = [S.frac(0), S.frac(0), S.frac(0)];
  const order = settings.includes(cellSetting) ? [cellSetting, ...settings.filter(s => s !== cellSetting)] : settings;
  for (const setting of order) {
    const base = S.groupOperators(SPACE_GROUP_GENERATORS, name, setting);
    const p = S.findOriginShift(base, target, [zero, ...S.tableShifts(SPACE_GROUP_GENERATORS, name, setting)]);
    if (!p) continue;
    if (cellIsClear && setting !== cellSetting) {
      throw new Error(`The CIF's symmetry operators are for ${name}:${setting}, but its cell angles put it in :${cellSetting}.`);
    }
    if (p.every(([num]) => num === 0)) return { symbol: sg, setting, shiftLine: null, ops: base };
    return { symbol: `*${name}`, setting, shiftLine: p.map(S.formatShiftValue).join(' '), ops: base.map(M => S.shiftOrigin(M, p)) };
  }
  throw new Error(`The CIF's symmetry operators don't match ${name} at any origin.`);
}
