const fs = require('node:fs');
const path = require('node:path');
const CFB = require('cfb');

const [rawCode, schPath, pcbPath] = process.argv.slice(2);
const code = (rawCode || '').toUpperCase();
if (!/^C[1-9]\d{2,10}$/.test(code) || !schPath) {
  throw new Error('Usage: node normalize-export.cjs <LCSC_CODE> <source.SchLib> [source.PcbLib]');
}

const fold = value => value.toUpperCase();
const stream = (file, name) => CFB.find(file, '/' + name)?.content ?? Buffer.alloc(0);

function uint(value) {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return data;
}

function frame(data) {
  return Buffer.concat([uint(data.length), data]);
}

function textFrame(text) {
  return frame(Buffer.from(text + '\0', 'latin1'));
}

function pascal(name) {
  const bytes = Buffer.from(name, 'latin1');
  if (bytes.length > 255) throw new Error('Altium library name exceeds 255 bytes');
  return frame(Buffer.concat([Buffer.from([bytes.length]), bytes]));
}

function fromPascal(record) {
  if (record.length < 5 || record[4] > record.length - 5) throw new Error('Invalid Altium library name');
  return record.toString('latin1', 5, 5 + record[4]);
}

function records(data, mask = 0xffffffff) {
  const result = [];
  for (let offset = 0; offset < data.length;) {
    const size = data.readUInt32LE(offset) & mask;
    const end = offset + 4 + size;
    if (end > data.length || size < 1) throw new Error('Invalid Altium library record length');
    result.push(data.subarray(offset, end));
    offset = end;
  }
  return result;
}

function parameters(record) {
  return record.toString('latin1', 4).replace(/\0$/, '').split('|').filter(Boolean);
}

function lookup(fields, key) {
  const prefix = fold(key) + '=';
  return fields.find(field => fold(field).startsWith(prefix))?.slice(prefix.length);
}

function setField(fields, key, value) {
  const target = fold(key) + '=';
  const utf8Target = '%UTF8%' + target;
  const filtered = fields.filter(field => !fold(field).startsWith(utf8Target));
  const index = filtered.findIndex(field => fold(field).startsWith(target));
  if (index >= 0) filtered[index] = `${key}=${value}`;
  else filtered.push(`${key}=${value}`);
  return filtered;
}

function setStream(file, name, data) {
  const existing = CFB.find(file, '/' + name);
  if (existing) {
    existing.content = data;
    existing.size = data.length;
  } else {
    CFB.utils.cfb_add(file, name, data, { unsafe: true });
  }
}

function pcbFootprints(filePath) {
  const file = CFB.read(filePath, { type: 'file' });
  const data = stream(file, 'Library/Data');
  if (data.length < 8) throw new Error('Invalid PCB library index');
  const end = 4 + data.readUInt32LE(0);
  const count = data.readUInt32LE(end);
  const names = records(data.subarray(end + 4)).map(fromPascal);
  if (names.length !== count) throw new Error('Invalid PCB library index');
  return new Set(names.map(fold));
}

const library = CFB.read(schPath, { type: 'file' });
const rootPrefix = library.FullPaths[0];
const dataPaths = library.FullPaths.filter(name => /\/Data$/i.test(name));
if (dataPaths.length !== 1) throw new Error('Expected a single-component schematic source library');
const dataPath = dataPaths[0];
const sectionKey = dataPath.slice(rootPrefix.length, -'/Data'.length);
const dataEntry = CFB.find(library, dataPath);
const dataRecords = records(dataEntry.content, 0xffffff);
if (!dataRecords.length || dataRecords[0][3] !== 0) throw new Error('Missing schematic component record');

const compFields = parameters(dataRecords[0]);
const oldRef = lookup(compFields, 'LIBREFERENCE');
if (!oldRef) throw new Error('Missing schematic reference');

const paramCodes = [];
const modelNames = [];
for (const record of dataRecords.slice(1)) {
  if (record[3] !== 0) continue;
  const fields = parameters(record);
  const type = lookup(fields, 'RECORD');
  if (type === '41') {
    const name = fold(lookup(fields, 'NAME') || '');
    const text = (lookup(fields, 'TEXT') || '').trim().toUpperCase();
    if (['NPNP_COMPONENT_ID', 'LCSC PART', 'SUPPLIER PART'].includes(name) && text) {
      paramCodes.push(text);
    }
  } else if (type === '45' && fold(lookup(fields, 'MODELTYPE') || '') === 'PCBLIB') {
    const modelName = lookup(fields, 'MODELNAME');
    if (modelName) modelNames.push(fold(modelName));
  }
}

const hasLegacySuffix = fold(oldRef).endsWith(`__${code}`) ||
  fold(path.parse(schPath).name).includes(`__${code}`);
const paramMatches = paramCodes.includes(code);
const paramConflicts = paramCodes.some(value => /^C[1-9]\d{2,10}$/.test(value) && value !== code);

if (paramConflicts || (!hasLegacySuffix && !paramMatches)) {
  throw new Error('The converter returned a different LCSC part.');
}

if (pcbPath) {
  const pcbHasSuffix = fold(path.parse(pcbPath).name).includes(`__${code}`);
  if (!pcbHasSuffix) {
    const footprints = pcbFootprints(pcbPath);
    if (!modelNames.some(name => footprints.has(name))) {
      throw new Error('The converter returned a different LCSC part.');
    }
  }
}

const header = stream(library, 'FileHeader');
if (header.length < 4) throw new Error('Invalid schematic library header');
const headerEnd = 4 + header.readUInt32LE(0);
if (headerEnd > header.length) throw new Error('Invalid schematic library header');
let headerFields = parameters(header.subarray(0, headerEnd));
const suffix = `__${code}`;
const baseRef = oldRef.replace(new RegExp(`_{1,2}${code}$`, 'i'), '')
  .replace(/&#(?:\d+|x[\da-f]+);/gi, '')
  .replace(/[^\x20-\x7e]|\|/g, '')
  .trim() || code;
const targetRef = baseRef.slice(0, 255 - suffix.length).trimEnd() + suffix;
const utf8Ref = lookup(compFields, '%UTF8%LIBREFERENCE');
const needsRefFix = targetRef !== oldRef || (utf8Ref !== undefined && utf8Ref !== targetRef);
const customDesignator = (process.env.LCSC_CUSTOM_DESIGNATOR || '').trim();
if (customDesignator && !/^[A-Za-z][A-Za-z0-9_]{0,14}\??$/.test(customDesignator)) {
  throw new Error('Invalid custom designator.');
}
const designatorIndex = customDesignator
  ? dataRecords.findIndex((rec, idx) => idx > 0 && rec[3] === 0 && lookup(parameters(rec), 'RECORD') === '34')
  : -1;
const needsDesignatorFix = designatorIndex > 0 &&
  lookup(parameters(dataRecords[designatorIndex]), 'TEXT') !== customDesignator;
const needsFontFix = lookup(headerFields, 'FONTIDCOUNT') === '1' && lookup(headerFields, 'SIZE1') === '4';

if (needsRefFix || needsFontFix || needsDesignatorFix) {
  if (needsRefFix) {
    let nextCompFields = setField(compFields, 'LIBREFERENCE', targetRef);
    if (lookup(nextCompFields, 'DESIGNITEMID') !== undefined) {
      nextCompFields = setField(nextCompFields, 'DESIGNITEMID', targetRef);
    }
    dataRecords[0] = textFrame('|' + nextCompFields.join('|'));

    headerFields = setField(headerFields, 'LIBREF0', targetRef);
    if (targetRef !== sectionKey || CFB.find(library, '/SectionKeys')) {
      setStream(library, 'SectionKeys', textFrame(`|KeyCount=1|LibRef0=${targetRef}|SectionKey0=${sectionKey}`));
    }
  }
  if (needsDesignatorFix) {
    const nextDesig = setField(parameters(dataRecords[designatorIndex]), 'Text', customDesignator);
    dataRecords[designatorIndex] = textFrame('|' + nextDesig.join('|'));
  }
  if (needsRefFix || needsDesignatorFix) {
    const nextData = Buffer.concat(dataRecords);
    dataEntry.content = nextData;
    dataEntry.size = nextData.length;
  }
  if (needsFontFix) {
    headerFields = setField(headerFields, 'SIZE1', '10');
  }

  const hasBinaryIndex = headerEnd < header.length;
  setStream(library, 'FileHeader', Buffer.concat([
    textFrame('|' + headerFields.join('|')),
    ...(hasBinaryIndex ? [uint(1), pascal(targetRef)] : []),
  ]));

  const output = CFB.write(library, { type: 'buffer' });
  const verify = CFB.find(CFB.read(output, { type: 'buffer' }), dataPath);
  const verifySize = verify?.content?.readUInt32LE(0) & 0xffffff;
  const verifyRef = verify?.content?.subarray(4, 4 + verifySize).toString('latin1')
    .match(/\|LIBREFERENCE=([^|\x00]+)/i)?.[1];
  if (verifyRef !== targetRef) throw new Error('Could not normalize exported schematic symbol.');
  const temporary = `${schPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, output, { flag: 'wx' });
  try {
    fs.renameSync(temporary, schPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

console.log(targetRef);
