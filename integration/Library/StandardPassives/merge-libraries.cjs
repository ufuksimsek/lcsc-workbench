const fs = require('node:fs');
const { basename } = require('node:path');
const CFB = require('cfb');

const empty = Buffer.alloc(0);
const fold = value => value.toUpperCase();
const indexFields = /^(?:LIBREF|COMPDESCR|PARTCOUNT|SECTIONKEY)(\d+)$/i;
const stream = (file, name) => CFB.find(file, '/' + name)?.content ?? empty;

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

function pascal(name) {
  const bytes = Buffer.from(name, 'latin1');
  if (bytes.length > 255) throw new Error('Altium library name exceeds 255 bytes');
  return frame(Buffer.concat([Buffer.from([bytes.length]), bytes]));
}

function fromPascal(record) {
  if (record.length < 5 || record[4] > record.length - 5) throw new Error('Invalid Altium library name');
  return record.toString('latin1', 5, 5 + record[4]);
}

function parameters(record) {
  return record.toString('latin1', 4).replace(/\0$/, '').split('|').filter(Boolean);
}

function sanitizeSchematicKey(name) {
  return String(name || '').replace(/[\\/:*?"<>|!]/g, '_').slice(0, 31) || 'Component';
}

function schematicAliases(file) {
  const fields = parameters(stream(file, 'SectionKeys'));
  const result = new Map();
  for (const field of fields) {
    const match = /^LIBREF(\d+)=(.*)$/i.exec(field);
    if (match) {
      const key = parameter(fields, 'SectionKey' + match[1]);
      if (key) result.set(fold(match[2]), key);
    }
  }
  return result;
}

function hasSubtreeData(file, key) {
  if (!key) return false;
  const target = fold(file.FullPaths[0] + key + '/Data');
  return file.FullPaths.some((name, index) => fold(name) === target && file.FileIndex[index].type === 2);
}

function schematicDataIndex(file) {
  const index = new Map();
  const rootPrefix = file.FullPaths[0];
  file.FullPaths.forEach((fullPath, i) => {
    if (!fullPath || file.FileIndex[i].type !== 2) return;
    const rel = fullPath.slice(rootPrefix.length);
    const slash = rel.indexOf('/');
    if (slash <= 0 || fold(rel.slice(slash + 1)) !== 'DATA') return;
    const sectionKey = rel.slice(0, slash);
    const data = file.FileIndex[i].content;
    if (!data || data.length < 5) return;
    const len = data.readUInt32LE(0) & 0xffffff;
    if (len < 1 || 4 + len > data.length) return;
    const first = data.subarray(4, 4 + len).toString('latin1');
    const libRef = first.match(/\|LIBREFERENCE=([^|\x00]+)/i)?.[1];
    if (libRef && !index.has(fold(libRef))) index.set(fold(libRef), sectionKey);
  });
  return index;
}

function resolveSchematicKey(file, name, index, fields, aliases, dataIndexRef) {
  const candidates = [
    aliases.get(fold(name)),
    parameter(fields, 'SectionKey' + index),
    name.slice(0, 31),
    name.replace(/[\\/]/g, '_').slice(0, 31),
    sanitizeSchematicKey(name),
  ];
  for (const candidate of candidates) {
    if (candidate && hasSubtreeData(file, candidate)) return candidate;
  }
  if (!dataIndexRef.map) dataIndexRef.map = schematicDataIndex(file);
  const byData = dataIndexRef.map.get(fold(name));
  if (byData && hasSubtreeData(file, byData)) return byData;
  return sanitizeSchematicKey(name);
}

function parameter(fields, key) {
  const prefix = fold(key) + '=';
  return fields.find(field => fold(field).startsWith(prefix))?.slice(prefix.length);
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

function read(filename) {
  return CFB.read(filename, { type: 'file' });
}

function subtree(file, key) {
  const prefix = file.FullPaths[0] + key + '/';
  const children = new Map();
  file.FullPaths.forEach((name, index) => {
    if (fold(name).startsWith(fold(prefix)) && file.FileIndex[index].type === 2) {
      children.set(name.slice(prefix.length), file.FileIndex[index].content ?? empty);
    }
  });
  if (!children.has('Data')) throw new Error('Missing component stream for ' + key);
  return children;
}

function allocateKey(requested, used) {
  let key = requested;
  for (let suffix = 1; used.has(fold(key)); suffix++) {
    const tail = '_' + suffix;
    key = requested.slice(0, 31 - tail.length) + tail;
  }
  used.add(fold(key));
  return key;
}

function rootKeys(file) {
  return new Set(file.FullPaths.slice(1).filter(name => name && name !== '/')
    .map(name => fold(name.slice(file.FullPaths[0].length).split('/', 1)[0])));
}

function pcbLink(data) {
  return Buffer.concat(records(data, 0xffffff).map(record => {
    if (record[3] || !/^\|RECORD=45\|/i.test(record.toString('latin1', 4))) return record;
    const fields = parameters(record);
    if (fold(parameter(fields, 'ModelType') || '') !== 'PCBLIB') return record;
    const text = record.toString('latin1', 4);
    const updated = text.replace(/(\|(?:%UTF8%)?MODELDATAFILEENTITY\d+=)[^|\0]*/gi, '$1LCSC.PcbLib');
    return updated === text ? record : frame(Buffer.from(updated, 'latin1'));
  }));
}

const fontFieldPattern = /^(?:FONTIDCOUNT|(?:FONTNAME|SIZE|BOLD|ITALIC|UNDERLINE|STRIKEOUT|ROTATION|CHARSET)\d+)=/i;

function parseFonts(fields) {
  const count = Number(parameter(fields, 'FontIdCount')) || 0;
  const result = [];
  for (let id = 1; id <= count; id++) {
    const suffix = new RegExp(`^(FONTNAME|SIZE|BOLD|ITALIC|UNDERLINE|STRIKEOUT|ROTATION|CHARSET)${id}=(.*)$`, 'i');
    const props = new Map();
    for (const field of fields) {
      const match = suffix.exec(field);
      if (match) props.set(fold(match[1]), match[2]);
    }
    const signature = [...props.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`).join('|');
    result.push({ props, signature });
  }
  return result;
}

function serializeFonts(fonts) {
  const out = [`FONTIDCOUNT=${fonts.length}`];
  fonts.forEach((font, idx) => {
    const id = idx + 1;
    for (const [k, v] of font.props) out.push(`${k}${id}=${v}`);
  });
  return out;
}

function remapFontIds(data, fontMap) {
  if (!fontMap.size) return data;
  return Buffer.concat(records(data, 0xffffff).map(record => {
    if (record[3]) return record;
    const text = record.toString('latin1', 4);
    const updated = text.replace(/(\|FONTID=)(\d+)/gi, (full, prefix, rawId) => {
      const next = fontMap.get(Number(rawId));
      return next ? `${prefix}${next}` : full;
    });
    return updated === text ? record : frame(Buffer.from(updated, 'latin1'));
  }));
}

function schematicLibrary(files, output) {
  const base = read(files[0]);
  const out = CFB.utils.cfb_new();
  const reservedTop = new Set(['FILEHEADER', 'SECTIONKEYS', '\x01SH33TJ5']);
  const used = new Set(['FILEHEADER', 'STORAGE', 'LIBADDITIONAL', 'SECTIONKEYS']);
  const rootPrefix = base.FullPaths[0];
  base.FullPaths.forEach((fullPath, idx) => {
    if (!fullPath || base.FileIndex[idx].type !== 2) return;
    const rel = fullPath.slice(rootPrefix.length);
    if (!rel || rel.includes('/') || reservedTop.has(fold(rel))) return;
    setStream(out, rel, base.FileIndex[idx].content ?? empty);
    used.add(fold(rel));
  });
  const components = new Map();
  let commonHeader, mergedFonts, hasBinaryIndex;
  let weight = 1;
  for (const [fileIndex, filename] of files.entries()) {
    const file = fileIndex === 0 ? base : read(filename);
    const isMergedSource = fileIndex === 0 && fold(basename(filename)) === 'LCSC.SCHLIB';
    const header = stream(file, 'FileHeader');
    const end = 4 + header.readUInt32LE(0);
    if (end > header.length) throw new Error('Invalid schematic library header in ' + basename(filename));
    const fields = parameters(header.subarray(0, end));
    const fixNpnpFont = parameter(fields, 'FontIdCount') === '1' && parameter(fields, 'Size1') === '4';
    const normalizedFields = fixNpnpFont
      ? fields.map(field => /^SIZE1=4$/i.test(field) ? 'SIZE1=10' : field)
      : fields;
    const count = Number(parameter(normalizedFields, 'CompCount'));
    const aliases = schematicAliases(file);
    const dataIndexRef = { map: null };
    const fileFonts = parseFonts(normalizedFields);
    const fontMap = new Map();
    if (fileIndex === 0) {
      commonHeader = normalizedFields.filter(field => !indexFields.test(field.split('=')[0]) &&
        !fontFieldPattern.test(field) &&
        !/^(COMPCOUNT|WEIGHT|%UTF8%COMPDESCR\d+)=/i.test(field));
      mergedFonts = [...fileFonts];
      hasBinaryIndex = end < header.length;
    } else {
      if (!stream(file, 'Storage').equals(stream(base, 'Storage')) ||
          !stream(file, 'LibAdditional').equals(stream(base, 'LibAdditional'))) {
        throw new Error('Schematic libraries have different shared icons or metadata');
      }
      fileFonts.forEach((font, idx) => {
        const oldId = idx + 1;
        let matchIndex = mergedFonts.findIndex(existing => existing.signature === font.signature);
        if (matchIndex < 0) {
          matchIndex = mergedFonts.length;
          mergedFonts.push(font);
        }
        const newId = matchIndex + 1;
        if (newId !== oldId) fontMap.set(oldId, newId);
      });
    }
    if (!Number.isInteger(count) || count < 1 || count > file.FullPaths.length) {
      throw new Error('Invalid component count in ' + basename(filename));
    }
    // Altium may write only the textual FileHeader index when an editor saves the library.
    const binaryIndex = header.subarray(end);
    const names = binaryIndex.length ? records(binaryIndex.subarray(4)).map(fromPascal) :
      Array.from({ length: count }, (_, index) => parameter(fields, 'LibRef' + index));
    if (names.length !== count || names.some(name => !name) ||
        (binaryIndex.length && (binaryIndex.length < 4 || binaryIndex.readUInt32LE(0) !== count))) {
      throw new Error('Invalid schematic library index in ' + basename(filename));
    }
    weight += Math.max(0, (Number(parameter(fields, 'Weight')) || 1) - 1);
    for (let index = 0; index < count; index++) {
      const name = names[index];
      if (components.has(fold(name))) throw new Error('Duplicate schematic symbol ' + name);
      const sourceKey = resolveSchematicKey(file, name, index, fields, aliases, dataIndexRef);
      const targetKey = allocateKey(sanitizeSchematicKey(sourceKey), used);
      const children = subtree(file, sourceKey);
      for (const [child, data] of children) {
        let nextData = child === 'Data' && !isMergedSource ? pcbLink(data) : data;
        if (child === 'Data' && fontMap.size) nextData = remapFontIds(nextData, fontMap);
        setStream(out, targetKey + '/' + child, nextData);
      }
      const suffix = new RegExp('^(?:%UTF8%)?(?:LibRef|CompDescr|PartCount)' + index + '=', 'i');
      const rowFields = fields.filter(field => suffix.test(field)).map(field =>
        header.includes(Buffer.from('|' + field + '|||', 'latin1')) ? field + '||' : field);
      components.set(fold(name), { name, targetKey, fields: rowFields });
    }
  }
  const rows = [...components.values()];
  const fields = rows.flatMap((row, index) => row.fields.map(field =>
    field.replace(/\d+=/, index + '=')));
  const aliases = rows.filter(row => row.name !== row.targetKey);
  setStream(out, 'FileHeader', Buffer.concat([
    textFrame('|' + [...commonHeader, ...serializeFonts(mergedFonts), 'WEIGHT=' + weight, 'COMPCOUNT=' + rows.length, ...fields].join('|')),
    ...(hasBinaryIndex ? [uint(rows.length), ...rows.map(row => pascal(row.name))] : []),
  ]));
  if (aliases.length || stream(base, 'SectionKeys').length) {
    setStream(out, 'SectionKeys', textFrame('|KeyCount=' + aliases.length +
      aliases.map((row, index) => '|LibRef' + index + '=' + row.name + '|SectionKey' + index + '=' + row.targetKey).join('')));
  }
  CFB.writeFile(out, output);
}

function pcbIndex(file) {
  const data = stream(file, 'Library/Data');
  const end = 4 + data.readUInt32LE(0);
  const names = records(data.subarray(end + 4)).map(fromPascal);
  if (names.length !== data.readUInt32LE(end)) throw new Error('Invalid PCB library index');
  const sectionKeys = stream(file, 'SectionKeys');
  const entries = sectionKeys.length ? records(sectionKeys.subarray(4)).map(fromPascal) : [];
  if (sectionKeys.length && entries.length !== sectionKeys.readUInt32LE(0) * 2) throw new Error('Invalid PCB section keys');
  const aliases = new Map();
  for (let index = 0; index < entries.length; index += 2) aliases.set(fold(entries[index]), entries[index + 1]);
  return { header: data.subarray(0, end), entries: names.map(name => [name, aliases.get(fold(name)) || name]) };
}

function pcbLibrary(files, output, reuseModel, { replaceExisting = false } = {}) {
  const base = read(files[0]);
  if (files.length === 1 || (files.length === 2 && reuseModel && !replaceExisting &&
      pcbIndex(base).entries.some(([name]) => fold(name) === fold(reuseModel)))) {
    fs.copyFileSync(files[0], output);
    return;
  }
  const used = rootKeys(base);
  const footprints = new Map();
  const models = new Map();
  const toc = [];
  const hasStepAlignMarker = (cfb, key) => {
    const data = stream(cfb, key + '/Data');
    return data.length > 0 && data.toString('latin1').includes('IDENTIFIER=LCSC_STEP_ALIGNED');
  };
  for (const [fileIndex, filename] of files.entries()) {
    const file = fileIndex === 0 ? base : read(filename);
    const { entries } = pcbIndex(file);
    const keep = entries.filter(([name, key]) => {
      const existing = footprints.get(fold(name));
      if (!existing) return true;
      if (fileIndex === 0) return false;
      if (replaceExisting) return true;
      return hasStepAlignMarker(file, key) && !hasStepAlignMarker(base, existing[1]);
    });
    if (!keep.length) continue;
    for (const table of ['Textures', 'ModelsNoEmbed', 'PadViaLibrary']) {
      const header = stream(file, 'Library/' + table + '/Header');
      if (header.length && header.readUInt32LE(0) !== 0) throw new Error('Unsupported populated PCB table ' + table);
    }
    for (const key of ['Library/LayerKindMapping/Header', 'Library/LayerKindMapping/Data', 'Library/EmbeddedFonts',
      'FileVersionInfo/Header', 'FileVersionInfo/Data']) {
      const data = stream(file, key);
      const original = stream(base, key);
      if (!original.length && data.length) setStream(base, key, data);
      else if (data.length && !data.equals(original) && !key.startsWith('FileVersionInfo/')) {
        throw new Error('PCB libraries have incompatible shared metadata at ' + key);
      }
    }
    for (const [name, key] of keep) {
      const existing = footprints.get(fold(name));
      const targetKey = existing ? existing[1] : (fileIndex === 0 ? key : allocateKey(key, used));
      footprints.set(fold(name), [name, targetKey]);
      if (fileIndex !== 0) for (const [child, data] of subtree(file, key)) setStream(base, targetKey + '/' + child, data);
    }
    const directory = stream(file, 'Library/ComponentParamsTOC/Data');
    if (directory.length) toc.push(directory.toString('latin1', 4).replace(/\0$/, ''));
    const modelRecords = records(stream(file, 'Library/Models/Data'));
    for (const [index, record] of modelRecords.entries()) {
      const tags = parameters(record);
      const id = fold(parameter(tags, 'ID') || '');
      const blob = stream(file, 'Library/Models/' + index);
      if (!id || !blob.length) throw new Error('Only embedded 3D models can be merged safely');
      const previous = models.get(id);
      if (previous && !replaceExisting && (!blob.equals(previous.blob) || !record.equals(previous.record))) {
        throw new Error('Conflicting embedded PCB model ' + id);
      }
      if (!previous || replaceExisting) models.set(id, { record, blob });
    }
  }
  const rows = [...footprints.values()];
  const aliases = rows.filter(([name, key]) => name !== key);
  const assets = [...models.values()];
  setStream(base, 'Library/Data', Buffer.concat([pcbIndex(base).header, uint(rows.length), ...rows.map(([name]) => pascal(name))]));
  setStream(base, 'Library/Header', uint(rows.length));
  setStream(base, 'SectionKeys', Buffer.concat([uint(aliases.length), ...aliases.flatMap(([name, key]) => [pascal(name), pascal(key)])]));
  setStream(base, 'Library/Models/Header', uint(assets.length));
  setStream(base, 'Library/Models/Data', Buffer.concat(assets.map(asset => asset.record)));
  for (const [index, asset] of assets.entries()) setStream(base, 'Library/Models/' + index, asset.blob);
  if (toc.length) {
    setStream(base, 'Library/ComponentParamsTOC/Header', uint(1));
    setStream(base, 'Library/ComponentParamsTOC/Data', textFrame(toc.join('')));
  }
  CFB.writeFile(base, output);
}

function removeSchematicComponent(sourceFile, outputFile, symbolName) {
  const file = read(sourceFile);
  const header = stream(file, 'FileHeader');
  const end = 4 + header.readUInt32LE(0);
  if (end > header.length) throw new Error('Invalid schematic library header in ' + basename(sourceFile));
  const fields = parameters(header.subarray(0, end));
  const count = Number(parameter(fields, 'CompCount'));
  if (!Number.isInteger(count) || count < 1) throw new Error('Invalid component count in ' + basename(sourceFile));
  const aliases = schematicAliases(file);
  const binaryIndex = header.subarray(end);
  const hasBinaryIndex = binaryIndex.length > 0;
  const names = hasBinaryIndex ? records(binaryIndex.subarray(4)).map(fromPascal) :
    Array.from({ length: count }, (_, index) => parameter(fields, 'LibRef' + index));
  if (names.length !== count || names.some(name => !name)) {
    throw new Error('Invalid schematic library index in ' + basename(sourceFile));
  }
  const commonHeader = fields.filter(field => !indexFields.test(field.split('=')[0]) &&
    !/^(COMPCOUNT|WEIGHT|%UTF8%COMPDESCR\d+)=/i.test(field));
  const weight = Number(parameter(fields, 'Weight')) || 1;

  const targetFold = fold(symbolName);
  const dataIndexRef = { map: null };
  const used = new Set(['FILEHEADER', 'STORAGE', 'LIBADDITIONAL', 'SECTIONKEYS']);
  const kept = [];
  let removedKey = null;
  for (let index = 0; index < count; index++) {
    const name = names[index];
    const sourceKey = resolveSchematicKey(file, name, index, fields, aliases, dataIndexRef);
    if (fold(name) === targetFold) {
      removedKey = sourceKey;
      continue;
    }
    const targetKey = allocateKey(sanitizeSchematicKey(sourceKey), used);
    const suffix = new RegExp('^(?:%UTF8%)?(?:LibRef|CompDescr|PartCount)' + index + '=', 'i');
    const rowFields = fields.filter(field => suffix.test(field)).map(field =>
      header.includes(Buffer.from('|' + field + '|||', 'latin1')) ? field + '||' : field);
    kept.push({ name, sourceKey, targetKey, fields: rowFields });
  }
  if (!removedKey) throw new Error('Schematic symbol not found in LCSC.SchLib: ' + symbolName);
  if (kept.length === 0) throw new Error('At least one component must remain in LCSC.IntLib.');

  // Build a fresh CFB container to avoid cfb_del reparenting sibling storages.
  const clean = CFB.utils.cfb_new();
  const storage = stream(file, 'Storage');
  if (storage.length) setStream(clean, 'Storage', storage);
  const libAdditional = stream(file, 'LibAdditional');
  if (libAdditional.length) setStream(clean, 'LibAdditional', libAdditional);
  for (const row of kept) {
    for (const [child, data] of subtree(file, row.sourceKey)) {
      setStream(clean, row.targetKey + '/' + child, data);
    }
  }

  const nextFields = kept.flatMap((row, index) => row.fields.map(field =>
    field.replace(/\d+=/, index + '=')));
  const nextAliases = kept.filter(row => row.name !== row.targetKey);
  setStream(clean, 'FileHeader', Buffer.concat([
    textFrame('|' + [...commonHeader, 'WEIGHT=' + weight, 'COMPCOUNT=' + kept.length, ...nextFields].join('|')),
    ...(hasBinaryIndex ? [uint(kept.length), ...kept.map(row => pascal(row.name))] : []),
  ]));
  if (nextAliases.length || stream(file, 'SectionKeys').length) {
    setStream(clean, 'SectionKeys', textFrame('|KeyCount=' + nextAliases.length +
      nextAliases.map((row, index) => '|LibRef' + index + '=' + row.name + '|SectionKey' + index + '=' + row.targetKey).join('')));
  }
  CFB.writeFile(clean, outputFile);
}

function extractSingleFootprint(sourceFile, footprintName, outputFile) {
  const file = read(sourceFile);
  const { header, entries } = pcbIndex(file);
  const target = entries.find(([name]) => fold(name) === fold(footprintName));
  if (!target) throw new Error('Footprint not found in PCB library: ' + footprintName);
  const [name, key] = target;
  const children = subtree(file, key);
  const fpData = children.get('Data') || empty;
  const neededIds = new Set(
    [...fpData.toString('latin1').matchAll(/\|MODELID=(\{[^}]+\})/gi)].map(m => fold(m[1])),
  );

  const clean = CFB.utils.cfb_new();
  for (const meta of ['FileHeader', 'Library/LayerKindMapping/Header', 'Library/LayerKindMapping/Data',
    'Library/EmbeddedFonts', 'FileVersionInfo/Header', 'FileVersionInfo/Data']) {
    const content = stream(file, meta);
    if (content.length) setStream(clean, meta, content);
  }
  for (const table of ['Textures', 'ModelsNoEmbed', 'PadViaLibrary']) {
    const h = stream(file, 'Library/' + table + '/Header');
    if (h.length) setStream(clean, 'Library/' + table + '/Header', uint(0));
  }
  for (const [child, data] of children) {
    setStream(clean, key + '/' + child, data);
  }

  const keptModels = [];
  const modelsRaw = stream(file, 'Library/Models/Data');
  if (modelsRaw.length && neededIds.size) {
    const modelRecords = records(modelsRaw);
    for (const [index, record] of modelRecords.entries()) {
      const id = fold(parameter(parameters(record), 'ID') || '');
      if (!id || !neededIds.has(id)) continue;
      const blob = stream(file, 'Library/Models/' + index);
      if (blob.length) keptModels.push({ record, blob });
    }
  }
  setStream(clean, 'Library/Data', Buffer.concat([header, uint(1), pascal(name)]));
  setStream(clean, 'Library/Header', uint(1));
  if (name !== key) {
    setStream(clean, 'SectionKeys', Buffer.concat([uint(1), pascal(name), pascal(key)]));
  }
  setStream(clean, 'Library/Models/Header', uint(keptModels.length));
  setStream(clean, 'Library/Models/Data', Buffer.concat(keptModels.map(m => m.record)));
  for (const [index, asset] of keptModels.entries()) {
    setStream(clean, 'Library/Models/' + index, asset.blob);
  }
  CFB.writeFile(clean, outputFile);
  return { name, modelCount: keptModels.length };
}

module.exports = { schematicLibrary, pcbLibrary, removeSchematicComponent, extractSingleFootprint };
