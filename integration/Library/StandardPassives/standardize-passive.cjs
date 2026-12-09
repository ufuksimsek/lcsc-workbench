const fs = require('node:fs');
const path = require('node:path');
const CFB = require('cfb');

const [profile, sourcePath, footprintPath, outputPath, positivePin] = process.argv.slice(2);
const rawStyle = (process.env.LCSC_RESISTOR_STYLE || 'iec').toLowerCase();
const resistorStyle = ['iec', 'ieee', 'lcsc'].includes(rawStyle) ? rawStyle : 'iec';
const keepOriginalSymbol = resistorStyle === 'lcsc';
const passiveSpan = String(process.env.LCSC_PASSIVE_SPAN || '300') === '400' ? 400 : 300;
const overrideValue = (process.env.LCSC_PASSIVE_VALUE || '').trim();
const customDesignator = (process.env.LCSC_CUSTOM_DESIGNATOR || '').trim();

const profiles = {
  resistor: { designator: 'R?' },
  capacitor: { designator: 'C?' },
  polarized: { designator: 'C?' },
  inductor: { designator: 'L?' },
  ferrite: { designator: 'FB?' },
};

if (!Object.hasOwn(profiles, profile) || !outputPath ||
    (profile === 'polarized' ? !['1', '2'].includes(positivePin) : positivePin !== undefined) ||
    path.extname(sourcePath).toLowerCase() !== '.schlib' ||
    path.extname(footprintPath).toLowerCase() !== '.pcblib' ||
    path.extname(outputPath).toLowerCase() !== '.schlib') {
  throw new Error('Usage: node standardize-passive.cjs resistor|capacitor|polarized|inductor|ferrite source.SchLib footprint.PcbLib output.SchLib [positive pin 1 or 2, required for polarized]');
}

const settings = profiles[profile];
const footprintFile = path.basename(footprintPath);
if (/[|=\0]/.test(footprintFile) || !fs.statSync(footprintPath).isFile()) {
  throw new Error('Invalid footprint library file');
}

// Altium schematic grid: 1 unit = 10 mil, 10 units = 100 mil grid step.
// 300 mil: Pin 1 hot end = -10 (-100 mil), Pin 2 hot end = +20 (+200 mil), center cx = +5 (both pins on 100-mil grid).
// 400 mil: Pin 1 hot end = -20 (-200 mil), Pin 2 hot end = +20 (+200 mil), center cx = 0 (both pins on 100-mil grid).
const cx = passiveSpan === 300 ? 5 : 0;
const pin1HotX = passiveSpan === 300 ? -10 : -20;
const pin2HotX = 20;

function layoutMetrics() {
  if (passiveSpan === 300) {
    if (profile === 'resistor') {
      return resistorStyle === 'ieee'
        ? { bodyHalf: 8, pinLen: 7, topY: 6, bottomY: -10 }
        : { bodyHalf: 8, pinLen: 7, topY: 6, bottomY: -10 };
    }
    if (profile === 'ferrite') return { bodyHalf: 8, pinLen: 7, topY: 8, bottomY: -12 };
    if (profile === 'inductor') return { bodyHalf: 8, pinLen: 7, topY: 6, bottomY: -10 };
    return { bodyHalf: 2, pinLen: 13, topY: 9, bottomY: -13 }; // capacitor / polarized
  }
  if (profile === 'resistor') {
    return resistorStyle === 'ieee'
      ? { bodyHalf: 9, pinLen: 11, topY: 8, bottomY: -12 }
      : { bodyHalf: 10, pinLen: 10, topY: 8, bottomY: -12 };
  }
  if (profile === 'ferrite') return { bodyHalf: 10, pinLen: 10, topY: 9, bottomY: -13 };
  if (profile === 'inductor') return { bodyHalf: 12, pinLen: 8, topY: 8, bottomY: -12 };
  return { bodyHalf: 2, pinLen: 18, topY: 11, bottomY: -15 }; // capacitor / polarized
}

const metrics = layoutMetrics();

function decodeRecords(stream) {
  const records = [];
  for (let offset = 0; offset < stream.length;) {
    if (offset + 4 > stream.length) throw new Error('Incomplete record header');
    const header = stream.readUInt32LE(offset);
    const end = offset + 4 + (header & 0xffffff);
    const kind = header >>> 24;
    if (end > stream.length || end === offset + 4 || kind > 1) throw new Error('Invalid schematic record');
    const data = stream.subarray(offset + 4, end);
    if (kind === 1) {
      records.push({ pin: Buffer.from(data) });
    } else {
      if (data.at(-1) !== 0) throw new Error('Unterminated schematic record');
      const fields = data.subarray(0, -1).toString('latin1').split('|').slice(1);
      const type = Number(fields[0]?.match(/^RECORD=(\d+)$/i)?.[1]);
      if (!type) throw new Error('Missing schematic record type');
      records.push({ type, fields });
    }
    offset = end;
  }
  return records;
}

function lookup(record, name) {
  return record?.fields?.find(field => field.toUpperCase().startsWith(`${name.toUpperCase()}=`))?.slice(name.length + 1);
}

function assign(record, name, value) {
  const index = record.fields.findIndex(field => field.toUpperCase().startsWith(`${name.toUpperCase()}=`));
  if (index < 0 && value !== undefined) record.fields.push(`${name}=${value}`);
  if (index >= 0 && value !== undefined) record.fields[index] = `${name}=${value}`;
  if (index >= 0 && value === undefined) record.fields.splice(index, 1);
}

function toAltiumAscii(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 32 && code <= 126 && ch !== '|') out += ch;
    else if (ch === '|') out += '/';
    else out += `&#${code};`;
  }
  return out;
}

function assignText(record, text) {
  const clean = String(text || '').replace(/[\r\n\0]+/g, ' ').trim();
  if (!clean) return;
  const ascii = toAltiumAscii(clean);
  assign(record, 'Text', ascii);
  if (ascii !== clean) {
    assign(record, '%UTF8%Text', Buffer.from(clean, 'utf8').toString('latin1'));
  } else {
    assign(record, '%UTF8%Text', undefined);
  }
}

function schematicGraphic(type, fields, lineWidth = 1) {
  return {
    type,
    fields: [`RECORD=${type}`, 'IsNotAccesible=T', 'OwnerPartId=1', ...fields, `LineWidth=${lineWidth}`, 'Color=128'],
  };
}

function line(x1, y1, x2, y2, lineWidth = 1) {
  return schematicGraphic(13, [`Location.X=${x1}`, `Location.Y=${y1}`, `Corner.X=${x2}`, `Corner.Y=${y2}`], lineWidth);
}

function polyline(points, lineWidth = 1) {
  const fields = [`LocationCount=${points.length}`];
  points.forEach(([x, y], idx) => {
    fields.push(`X${idx + 1}=${x}`, `Y${idx + 1}=${y}`);
  });
  return schematicGraphic(6, fields, lineWidth);
}

function bodyGraphics() {
  const h = metrics.bodyHalf;
  if (profile === 'resistor') {
    if (resistorStyle === 'ieee') {
      if (passiveSpan === 300) {
        return [polyline([
          [cx - 8, 0], [cx - 7, 3], [cx - 4, -3], [cx - 1, 3],
          [cx + 2, -3], [cx + 5, 3], [cx + 7, -3], [cx + 8, 0],
        ], 1)];
      }
      return [polyline([
        [cx - 9, 0], [cx - 7, 4], [cx - 4, -4], [cx - 1, 4],
        [cx + 2, -4], [cx + 5, 4], [cx + 8, -4], [cx + 9, 0],
      ], 1)];
    }
    const ry = passiveSpan === 300 ? 3 : 4;
    return [schematicGraphic(14, [`Location.X=${cx - h}`, `Location.Y=${-ry}`, `Corner.X=${cx + h}`, `Corner.Y=${ry}`], 1)];
  }
  if (profile === 'ferrite') {
    const ry = passiveSpan === 300 ? 3 : 4;
    const slashX = passiveSpan === 300 ? 5 : 6;
    const slashY = passiveSpan === 300 ? 6 : 7;
    return [
      schematicGraphic(14, [`Location.X=${cx - h}`, `Location.Y=${-ry}`, `Corner.X=${cx + h}`, `Corner.Y=${ry}`], 1),
      line(cx - slashX, -slashY, cx + slashX, slashY, 1),
    ];
  }
  if (profile === 'capacitor') {
    const plateH = passiveSpan === 300 ? 7 : 8;
    return [
      line(cx - 2, -plateH, cx - 2, plateH, 1),
      line(cx + 2, -plateH, cx + 2, plateH, 1),
    ];
  }
  if (profile === 'polarized') {
    const plateH = passiveSpan === 300 ? 7 : 8;
    const posLeft = positivePin === '1';
    const posPlateX = posLeft ? cx - 2 : cx + 2;
    const plusX = posLeft ? cx - 6 : cx + 6;
    const plusY = passiveSpan === 300 ? 6 : 7;
    const arcR = passiveSpan === 300 ? 10 : 11;
    const arcCenterOffset = 2 + arcR;
    const negArc = posLeft
      ? schematicGraphic(12, [`Location.X=${cx + arcCenterOffset}`, 'Location.Y=0', `Radius=${arcR}`, 'StartAngle=135.000', 'EndAngle=225.000'], 1)
      : schematicGraphic(12, [`Location.X=${cx - arcCenterOffset}`, 'Location.Y=0', `Radius=${arcR}`, 'StartAngle=315.000', 'EndAngle=45.000'], 1);
    return [
      line(posPlateX, -plateH, posPlateX, plateH, 1),
      negArc,
      line(plusX - 2, plusY, plusX + 2, plusY, 1),
      line(plusX, plusY - 2, plusX, plusY + 2, 1),
    ];
  }
  if (profile === 'inductor') {
    if (passiveSpan === 300) {
      return [-6, -2, 2, 6].map(dx =>
        schematicGraphic(12, [`Location.X=${cx + dx}`, 'Location.Y=0', 'Radius=2', 'EndAngle=180.000'], 1));
    }
    return [-9, -3, 3, 9].map(dx =>
      schematicGraphic(12, [`Location.X=${cx + dx}`, 'Location.Y=0', 'Radius=3', 'EndAngle=180.000'], 1));
  }
  return [];
}

function normalizePin(pin) {
  const offset = pin[12];
  const flag = 15 + offset;
  const name = 26 + offset;
  const id = name + 1 + pin[name];
  if (pin.readUInt32LE(0) !== 2 || id + 1 >= pin.length || pin[id] !== 1 || pin[flag - 1] !== 4) {
    throw new Error('Expected a passive binary pin with a single-digit pad number');
  }
  const number = Number(String.fromCharCode(pin[id + 1]));
  if (![1, 2].includes(number)) throw new Error('Expected pin numbers 1 and 2');
  // Clear rotation (bits 0-1), Hidden (bit 2), ShowName (bit 3), ShowDesignator (bit 4) for clean passive pins.
  pin[flag] = (pin[flag] & ~31) | (number === 1 ? 2 : 0);
  pin.writeInt16LE(metrics.pinLen, flag + 1);
  // Pin base X: Pin 1 extends left (-pinLen) to pin1HotX; Pin 2 extends right (+pinLen) to pin2HotX.
  const baseX = number === 1 ? pin1HotX + metrics.pinLen : pin2HotX - metrics.pinLen;
  pin.writeInt16LE(baseX, flag + 3);
  pin.writeInt16LE(0, flag + 5);
  return number;
}

function encodeRecords(records) {
  return Buffer.concat(records.flatMap(record => {
    const data = record.pin ?? Buffer.from(`|${record.fields.join('|')}\0`, 'latin1');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(data.length + (record.pin ? 0x1000000 : 0));
    return [header, data];
  }));
}

const library = CFB.read(sourcePath, { type: 'file' });
const dataPaths = library.FullPaths.filter(name => /\/Data$/i.test(name));
if (dataPaths.length !== 1) throw new Error('Expected a single-component schematic source library');
const dataPath = dataPaths[0];
const dataEntry = CFB.find(library, dataPath);
const original = decodeRecords(dataEntry.content);
const component = original[0];
const category = lookup(original.find(record => lookup(record, 'Name') === 'Category'), 'Text');
const description = lookup(component, 'ComponentDescription') ?? '';
if (component.type !== 1 || lookup(component, 'PartCount') !== '2' ||
    lookup(component, 'DisplayModeCount') !== '1' ||
    /\b(array|network)\b/i.test(`${category ?? ''} ${description}`)) {
  throw new Error('Source must be a single-section passive of the selected category');
}
const pins = original.filter(record => record.pin);
if (!keepOriginalSymbol && (pins.length !== 2 || new Set(pins.map(record => normalizePin(record.pin))).size !== 2)) {
  throw new Error('Expected exactly two distinct passive pins');
}

const retained = keepOriginalSymbol
  ? original.slice(1)
  : original.slice(1).filter(record => !record.pin && ![3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 28, 30].includes(record.type));
const model = retained.filter(record => record.type === 45 && lookup(record, 'ModelType')?.toUpperCase() === 'PCBLIB');
if (model.length !== 1 || lookup(model[0], 'DataFileCount') !== '1') throw new Error('Expected one PCB footprint link');
const footprint = CFB.read(footprintPath, { type: 'file' });
const standardModel = process.env.LCSC_STANDARD_MODEL;
const modelName = standardModel || lookup(model[0], 'ModelName');
function resolveModelPath(pcb, name) {
  if (!name) return null;
  let section = name;
  const aliases = CFB.find(pcb, '/SectionKeys')?.content;
  if (aliases?.length >= 4) {
    let off = 4;
    const readName = () => {
      if (off + 5 > aliases.length) return '';
      const size = aliases.readUInt32LE(off);
      const end = off + 4 + size;
      if (!size || end > aliases.length) return '';
      const text = aliases.subarray(off + 5, Math.min(end, off + 5 + aliases[off + 4])).toString('latin1');
      off = end;
      return text;
    };
    const count = aliases.readUInt32LE(0);
    for (let i = 0; i < count; i++) {
      const full = readName(), alias = readName();
      if (full.toUpperCase() === name.toUpperCase() && alias) section = alias;
    }
  }
  return pcb.FullPaths.find(entry => entry.toUpperCase().endsWith(`/${section.toUpperCase()}/DATA`))
    || pcb.FullPaths.find(entry => entry.toUpperCase().endsWith(`/${name.toUpperCase()}/DATA`))
    || null;
}

const modelPath = resolveModelPath(footprint, modelName);
if (!modelName || !modelPath) {
  throw new Error(`Footprint ${modelName ?? '(unnamed)'} is missing from the supplied PCB library`);
}
if (standardModel) {
  const data = CFB.find(footprint, modelPath).content;
  const pads = [];
  const tag = Buffer.from([1, 0, 0, 0, 0, 5, 0, 0, 0, 4, 124, 38, 124, 48]);
  for (let offset = data.readUInt32LE(0) + 4; offset + 7 + tag.length < data.length; offset++) {
    if (data[offset] !== 2) continue;
    const length = data.readUInt32LE(offset + 1);
    const next = offset + 5 + length;
    if (length < 2 || next + tag.length > data.length || data[offset + 5] !== length - 1 ||
        !data.subarray(next, next + tag.length).equals(tag)) continue;
    pads.push(data.subarray(offset + 6, next).toString('latin1'));
  }
  if (pads.sort().join(',') !== '1,2') throw new Error(`Footprint ${modelName} must have pads 1 and 2`);
  assign(model[0], 'ModelName', modelName);
  const parameter = retained.find(record => lookup(record, 'Name')?.toUpperCase() === 'FOOTPRINT');
  if (parameter) {
    assign(parameter, 'Text', modelName);
    assign(parameter, '%UTF8%Text', undefined);
  }
}
assign(model[0], 'ModelDataFileEntity1', footprintFile);

if (keepOriginalSymbol) {
  if (customDesignator) {
    const desig = retained.find(record => record.type === 34);
    if (desig) assign(desig, 'Text', customDesignator);
  }
  dataEntry.content = encodeRecords([component, ...retained]);
} else {
  const designator = retained.find(record => record.type === 34);
  if (designator) {
    assign(designator, 'Text', customDesignator || settings.designator);
    assign(designator, 'Location.X', cx);
    assign(designator, 'Location.Y', metrics.topY);
    assign(designator, 'Justification', 1);
    assign(designator, 'Location.X_Frac', undefined);
    assign(designator, 'Location.Y_Frac', undefined);
  }

  const findParam = names => retained.find(record => names.includes((lookup(record, 'Name') || '').toLowerCase()));
  const valueRec = findParam(['value', 'resistance', 'capacitance', 'inductance', 'impedance @ frequency']);
  const comment = retained.find(record => lookup(record, 'Name') === 'Comment');
  if (comment) {
    if (overrideValue) {
      assignText(comment, overrideValue);
    } else if (valueRec && lookup(valueRec, 'Text')) {
      assign(comment, 'Text', lookup(valueRec, 'Text'));
      assign(comment, '%UTF8%Text', lookup(valueRec, '%UTF8%Text'));
    }
    assign(comment, 'IsHidden', undefined);
    assign(comment, 'Location.X', cx);
    assign(comment, 'Location.Y', metrics.bottomY);
    assign(comment, 'Justification', 1);
    assign(comment, 'Location.X_Frac', undefined);
    assign(comment, 'Location.Y_Frac', undefined);
  }

  const graphics = bodyGraphics();
  let slot = 0;
  for (const record of [...graphics, ...pins, ...retained]) {
    if (record.pin) {
      slot++;
    } else if (graphics.includes(record) || (record.type === 41 && Number(lookup(record, 'OwnerPartId') ?? '1') >= 1)) {
      assign(record, 'IndexInSheet', slot === 0 ? undefined : slot);
      slot++;
    }
  }
  dataEntry.content = encodeRecords([component, ...graphics, ...pins, ...retained]);
}
dataEntry.size = dataEntry.content.length;
const fractionalPath = `${dataPath.slice(0, -4)}PinFrac`;
if (!keepOriginalSymbol && CFB.find(library, fractionalPath)) CFB.utils.cfb_del(library, fractionalPath);
const output = CFB.write(library, { type: 'buffer' });
const reread = CFB.find(CFB.read(output, { type: 'buffer' }), dataPath);
if (!reread?.content.equals(dataEntry.content)) throw new Error('Could not verify output schematic data');
fs.writeFileSync(outputPath, output, { flag: 'wx' });
console.log(`${lookup(component, 'LibReference')}: ${profile} (${resistorStyle}/${passiveSpan}mil), pins 1/2, ${modelName}, ${outputPath}`);
