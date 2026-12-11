const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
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

function parseAltiumDimMm(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const num = Number.parseFloat(s);
  if (!Number.isFinite(num)) return 0;
  if (s.endsWith('mm')) return num;
  if (s.endsWith('mil')) return num * 0.0254;
  return num * 0.0254;
}

function fmtMil(mm) {
  const mils = mm / 0.0254;
  if (Math.abs(mils) < 1e-4) return '0mil';
  return `${Number(mils.toFixed(4))}mil`;
}

function rotateZYX(x, y, z, rxDeg, ryDeg, rzDeg) {
  const rx = rxDeg * Math.PI / 180;
  const ry = ryDeg * Math.PI / 180;
  const rz = rzDeg * Math.PI / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const y1 = y * cx - z * sx;
  const z1 = y * sx + z * cx;
  const x1 = x;
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const x2 = x1 * cy + z1 * sy;
  const z2 = -x1 * sy + z1 * cy;
  const y2 = y1;
  const cz = Math.cos(rz), sz = Math.sin(rz);
  return [x2 * cz - y2 * sz, x2 * sz + y2 * cz, z2];
}

function resolveOcctModulePath() {
  const candidates = [
    process.env.LCSC_OCCT_PATH || '',
    path.resolve(__dirname, '..', '..', '..', 'panel', 'preview3d', 'node_modules', 'occt-import-js', 'dist', 'occt-import-js.js'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

async function alignPcbStepModels(targetPcbPath) {
  if (!targetPcbPath || !fs.existsSync(targetPcbPath)) return false;
  const occtPath = resolveOcctModulePath();
  if (!occtPath) return false;

  const pcb = CFB.read(targetPcbPath, { type: 'file' });
  const metaEntry = CFB.find(pcb, '/Library/Models/Data');
  if (!metaEntry?.content?.length) return false;
  const metadata = Buffer.from(metaEntry.content);
  const modelSteps = new Map();
  for (let off = 0, idx = 0; off + 4 <= metadata.length; idx++) {
    const len = metadata.readUInt32LE(off);
    off += 4;
    if (!len || off + len > metadata.length) break;
    const info = metadata.subarray(off, off + len).toString('latin1').replace(/\0+$/, '');
    off += len;
    const id = info.match(/(?:^|\|)ID=(\{[^|\x00]+\})/i)?.[1];
    if (!id) continue;
    const blob = CFB.find(pcb, `/Library/Models/${idx}`)?.content;
    if (!blob?.length) continue;
    let step;
    try {
      const raw = Buffer.from(blob);
      step = raw.subarray(0, 13).toString('ascii') === 'ISO-10303-21;'
        ? raw
        : zlib.inflateSync(raw, { maxOutputLength: 16 * 1024 * 1024 });
    } catch {
      continue;
    }
    if (!/^ISO-10303-21;/i.test(step.subarray(0, 25).toString('ascii').trimStart())) continue;
    modelSteps.set(id.toUpperCase(), step);
  }
  if (!modelSteps.size) return false;

  const dataEntries = [];
  const rootPrefix = pcb.FullPaths[0];
  pcb.FullPaths.forEach((fullPath, i) => {
    if (!fullPath || pcb.FileIndex[i].type !== 2) return;
    const rel = fullPath.slice(rootPrefix.length);
    const slash = rel.indexOf('/');
    if (slash <= 0 || rel.slice(slash + 1).toUpperCase() !== 'DATA') return;
    if (rel.slice(0, slash).toUpperCase() === 'LIBRARY') return;
    const entry = pcb.FileIndex[i];
    if (entry.content?.length) dataEntries.push(entry);
  });
  if (!dataEntries.length) return false;

  let occt = null;
  const meshCache = new Map();
  let modified = false;

  for (const entry of dataEntries) {
    const buf = Buffer.from(entry.content);
    if (buf.length < 6) continue;
    const nameLen = buf.readUInt32LE(0);
    if (4 + nameLen > buf.length) continue;
    const chunks = [buf.subarray(0, 4 + nameLen)];
    let off = 4 + nameLen;
    let entryChanged = false;
    let parseOk = true;

    while (off < buf.length) {
      const recStart = off;
      const recType = buf[off++];
      if (recType === 2) {
        for (let s = 0; s < 6; s++) {
          if (off + 4 > buf.length) { parseOk = false; break; }
          const len = buf.readUInt32LE(off);
          off += 4 + len;
        }
        if (!parseOk || off > buf.length) { parseOk = false; break; }
        chunks.push(buf.subarray(recStart, off));
      } else if (recType === 5) {
        for (let s = 0; s < 2; s++) {
          if (off + 4 > buf.length) { parseOk = false; break; }
          const len = buf.readUInt32LE(off);
          off += 4 + len;
        }
        if (!parseOk || off > buf.length) { parseOk = false; break; }
        chunks.push(buf.subarray(recStart, off));
      } else if (recType === 12) {
        if (off + 4 > buf.length) { parseOk = false; break; }
        const recLen = buf.readUInt32LE(off);
        const recEnd = off + 4 + recLen;
        if (recEnd > buf.length) { parseOk = false; break; }
        const rec = buf.subarray(off + 4, recEnd);
        off = recEnd;

        let replaced = null;
        if (rec.length > 26) {
          const strLen = rec.readUInt32LE(18);
          if (strLen >= 2 && 22 + strLen <= rec.length && rec[22] === 0x7c && rec[22 + strLen - 1] === 0x00) {
            const paramStr = rec.subarray(22, 22 + strLen - 1).toString('latin1');
            const bodyFields = paramStr.split('|').filter(Boolean);
            const modelId = (lookup(bodyFields, 'MODELID') || '').toUpperCase();
            const modelType = lookup(bodyFields, 'MODEL.MODELTYPE') || '';
            const ident = lookup(bodyFields, 'IDENTIFIER') || '';
            const stepBuf = modelType === '1' && ident !== 'LCSC_STEP_ALIGNED' ? modelSteps.get(modelId) : null;

            if (stepBuf) {
              if (!occt) {
                const factory = require(occtPath);
                occt = await factory();
              }
              let meshes = meshCache.get(modelId);
              if (!meshes) {
                const parsed = occt.ReadStepFile(new Uint8Array(stepBuf), null);
                meshes = parsed?.meshes || [];
                meshCache.set(modelId, meshes);
              }
              if (meshes.length) {
                const rx = Number(lookup(bodyFields, 'MODEL.3D.ROTX')) || 0;
                const ry = Number(lookup(bodyFields, 'MODEL.3D.ROTY')) || 0;
                const rz = (Number(lookup(bodyFields, 'MODEL.3D.ROTZ')) || 0) +
                  (Number(lookup(bodyFields, 'MODEL.2D.ROTATION')) || 0);
                let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
                for (const mesh of meshes) {
                  const pos = mesh?.attributes?.position?.array;
                  if (!pos) continue;
                  for (let p = 0; p + 2 < pos.length; p += 3) {
                    const [vx, vy] = rotateZYX(pos[p], pos[p + 1], pos[p + 2], rx, ry, rz);
                    if (vx < minX) minX = vx;
                    if (vx > maxX) maxX = vx;
                    if (vy < minY) minY = vy;
                    if (vy > maxY) maxY = vy;
                  }
                }
                if (Number.isFinite(minX) && Number.isFinite(minY)) {
                  const rcx = (minX + maxX) / 2;
                  const rcy = (minY + maxY) / 2;
                  if (Math.abs(rcx) > 0.05 || Math.abs(rcy) > 0.05) {
                    const origX = parseAltiumDimMm(lookup(bodyFields, 'MODEL.2D.X'));
                    const origY = parseAltiumDimMm(lookup(bodyFields, 'MODEL.2D.Y'));
                    let nextFields = setField(bodyFields, 'MODEL.2D.X', fmtMil(origX - rcx));
                    nextFields = setField(nextFields, 'MODEL.2D.Y', fmtMil(origY - rcy));
                    if (!ident) nextFields = setField(nextFields, 'IDENTIFIER', 'LCSC_STEP_ALIGNED');
                    const nextStrBuf = Buffer.from('|' + nextFields.join('|') + '\0', 'latin1');
                    const tail = rec.subarray(22 + strLen);
                    const nextRec = Buffer.concat([rec.subarray(0, 18), uint(nextStrBuf.length), nextStrBuf, tail]);
                    replaced = Buffer.concat([Buffer.from([12]), uint(nextRec.length), nextRec]);
                  }
                }
              }
            }
          }
        }
        if (replaced) {
          chunks.push(replaced);
          entryChanged = true;
        } else {
          chunks.push(buf.subarray(recStart, off));
        }
      } else {
        if (off + 4 > buf.length) { parseOk = false; break; }
        const len = buf.readUInt32LE(off);
        off += 4 + len;
        if (off > buf.length) { parseOk = false; break; }
        chunks.push(buf.subarray(recStart, off));
      }
    }

    if (parseOk && entryChanged) {
      const nextData = Buffer.concat(chunks);
      entry.content = nextData;
      entry.size = nextData.length;
      modified = true;
    }
  }

  if (!modified) return false;
  const output = CFB.write(pcb, { type: 'buffer' });
  const temporary = `${targetPcbPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, output, { flag: 'wx' });
  try {
    fs.renameSync(temporary, targetPcbPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return true;
}

(async () => {
  if (pcbPath) {
    try {
      await alignPcbStepModels(pcbPath);
    } catch {
      // Never fail component import if optional 3D alignment cannot parse a STEP file.
    }
  }
  console.log(targetRef);
})();
