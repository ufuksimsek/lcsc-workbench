const fs = require('node:fs');
const path = require('node:path');
const CFB = require('cfb');

const [profile, sourcePath, footprintPath, outputPath, positivePin] = process.argv.slice(2);
const profiles = {
  resistor: { category: 'Resistors', designator: 'R?', length: 10 },
  capacitor: { category: 'Capacitors', designator: 'C?', length: 17 },
  polarized: { category: 'Capacitors', designator: 'C?', length: 17 },
  inductor: { category: 'Inductors', designator: 'L?', length: 8 },
};
if (!Object.hasOwn(profiles, profile) || !outputPath ||
    (profile === 'polarized' ? !['1', '2'].includes(positivePin) : positivePin !== undefined) ||
    path.extname(sourcePath).toLowerCase() !== '.schlib' ||
    path.extname(footprintPath).toLowerCase() !== '.pcblib' ||
    path.extname(outputPath).toLowerCase() !== '.schlib') {
  throw new Error('Usage: node standardize-passive.cjs resistor|capacitor|polarized|inductor source.SchLib footprint.PcbLib output.SchLib [positive pin 1 or 2, required for polarized]');
}
const settings = profiles[profile];
const footprintFile = path.basename(footprintPath);
if (/[|=\0]/.test(footprintFile) || !fs.statSync(footprintPath).isFile()) {
  throw new Error('Invalid footprint library file');
}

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
      // Latin-1 keeps both legacy ANSI and explicitly UTF-8 fields byte-exact.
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

function schematicGraphic(type, fields) {
  return { type, fields: [`RECORD=${type}`, 'IsNotAccesible=T', 'OwnerPartId=1', ...fields, 'LineWidth=1', 'Color=128'] };
}

function line(x, y, endX, endY) {
  return schematicGraphic(13, [`Location.X=${x}`, `Location.Y=${y}`, `Corner.X=${endX}`, `Corner.Y=${endY}`]);
}

function bodyGraphics() {
  switch (profile) {
    case 'resistor':
      return [schematicGraphic(14, ['Location.X=-10', 'Location.Y=-4', 'Corner.X=10', 'Corner.Y=4'])];
    case 'capacitor':
      return [line(-3, -8, -3, 8), line(3, -8, 3, 8)];
    case 'polarized': {
      const plusX = positivePin === '1' ? -9 : 9;
      return [line(-3, -8, -3, 8), line(3, -8, 3, 8), line(plusX - 2, 10, plusX + 2, 10), line(plusX, 8, plusX, 12)];
    }
    case 'inductor':
      return [-9, -3, 3, 9].map(x => schematicGraphic(12, [`Location.X=${x}`, 'Location.Y=0', 'Radius=3', 'EndAngle=180.000']));
  }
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
  pin[flag] = (pin[flag] & ~15) | (number === 1 ? 2 : 0);
  pin.writeInt16LE(settings.length, flag + 1);
  pin.writeInt16LE((number === 1 ? -1 : 1) * (20 - settings.length), flag + 3);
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
    (category && category.split('/')[0] !== settings.category) ||
    /\b(array|network)\b/i.test(`${category ?? ''} ${description}`)) {
  throw new Error('Source must be a single-section passive of the selected category');
}
const pins = original.filter(record => record.pin);
if (pins.length !== 2 || new Set(pins.map(record => normalizePin(record.pin))).size !== 2) {
  throw new Error('Expected exactly two distinct passive pins');
}

const retained = original.slice(1).filter(record => !record.pin && ![3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 28, 30].includes(record.type));
const model = retained.filter(record => record.type === 45 && lookup(record, 'ModelType')?.toUpperCase() === 'PCBLIB');
if (model.length !== 1 || lookup(model[0], 'DataFileCount') !== '1') throw new Error('Expected one PCB footprint link');
const footprint = CFB.read(footprintPath, { type: 'file' });
const standardModel = process.env.LCSC_STANDARD_MODEL;
const modelName = standardModel || lookup(model[0], 'ModelName');
const modelPath = footprint.FullPaths.find(name => name.toUpperCase().endsWith(`/${modelName?.toUpperCase()}/DATA`));
if (!modelName || !modelPath) {
  throw new Error(`Footprint ${modelName ?? '(unnamed)'} is missing from the supplied PCB library`);
}
if (standardModel) {
  const data = CFB.find(footprint, modelPath).content;
  const pads = [];
  // Pad primitives start with record type 2 and a length-prefixed designator.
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

const designator = retained.find(record => record.type === 34);
if (designator) {
  assign(designator, 'Text', settings.designator);
  assign(designator, 'Location.X', -10);
  assign(designator, 'Location.Y', 10);
  assign(designator, 'Location.X_Frac', undefined);
  assign(designator, 'Location.Y_Frac', undefined);
}
const value = retained.find(record => lookup(record, 'Name') === 'Value');
const comment = retained.find(record => lookup(record, 'Name') === 'Comment');
if (comment && lookup(value, 'Text')) {
  assign(comment, 'Text', lookup(value, 'Text'));
  assign(comment, '%UTF8%Text', lookup(value, '%UTF8%Text'));
  assign(comment, 'Location.X', -10);
  assign(comment, 'Location.Y', -10);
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
dataEntry.size = dataEntry.content.length;
const fractionalPath = `${dataPath.slice(0, -4)}PinFrac`;
if (CFB.find(library, fractionalPath)) CFB.utils.cfb_del(library, fractionalPath);
const output = CFB.write(library, { type: 'buffer' });
const reread = CFB.find(CFB.read(output, { type: 'buffer' }), dataPath);
if (!reread?.content.equals(dataEntry.content)) throw new Error('Could not verify output schematic data');
fs.writeFileSync(outputPath, output, { flag: 'wx' });
console.log(`${lookup(component, 'LibReference')}: ${profile}, pins 1/2, ${modelName}, ${outputPath}`);
