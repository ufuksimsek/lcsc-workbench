const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridgeDir = path.resolve(__dirname, '..', '..', 'integration', 'Library', 'StandardPassives');
const CFB = require(path.join(bridgeDir, 'node_modules', 'cfb'));
const { schematicLibrary, removeSchematicComponent } = require(path.join(bridgeDir, 'merge-libraries.cjs'));
const { acquireLock, releaseLock } = require(path.join(bridgeDir, 'update-intlib.cjs'));
const normalizer = path.join(bridgeDir, 'normalize-export.cjs');

function uint(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
}

function frame(buf) {
  return Buffer.concat([uint(buf.length), buf]);
}

function textFrame(text) {
  return frame(Buffer.from(text + '\0', 'latin1'));
}

function pascal(name) {
  const bytes = Buffer.from(name, 'latin1');
  return frame(Buffer.concat([Buffer.from([bytes.length]), bytes]));
}

function writeSyntheticSchLib(filePath, { libRef, lcscCode, modelName = 'R0603', sectionKey = libRef }) {
  const cfb = CFB.utils.cfb_new();
  const headerText = `|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|WEIGHT=10|FONTIDCOUNT=1|SIZE1=4|FONTNAME1=Times New Roman|COMPCOUNT=1|LIBREF0=${libRef}|COMPDESCR0=Test Part|PARTCOUNT0=2`;
  const fileHeader = Buffer.concat([textFrame(headerText), uint(1), pascal(libRef)]);
  const data = Buffer.concat([
    textFrame(`|RECORD=1|LIBREFERENCE=${libRef}|COMPONENTDESCRIPTION=Test Part|PARTCOUNT=2|DISPLAYMODECOUNT=1|DESIGNITEMID=${libRef}`),
    ...(lcscCode ? [textFrame(`|RECORD=41|OWNERPARTID=-1|NAME=NPNP_COMPONENT_ID|TEXT=${lcscCode}`)] : []),
    textFrame(`|RECORD=45|MODELNAME=${modelName}|MODELTYPE=PCBLIB|DATAFILECOUNT=1|MODELDATAFILEENTITY1=${modelName}.PcbLib`),
  ]);
  CFB.utils.cfb_add(cfb, 'FileHeader', fileHeader, { unsafe: true });
  CFB.utils.cfb_add(cfb, 'Storage', Buffer.from([1, 0, 0, 0, 0]), { unsafe: true });
  CFB.utils.cfb_add(cfb, `${sectionKey}/Data`, data, { unsafe: true });
  CFB.writeFile(cfb, filePath);
}

function writeSyntheticPcbLib(filePath, footprintName) {
  const cfb = CFB.utils.cfb_new();
  const libHeader = textFrame('|FILENAME=test.PcbLib');
  const libData = Buffer.concat([libHeader, uint(1), pascal(footprintName)]);
  CFB.utils.cfb_add(cfb, 'Library/Header', uint(1), { unsafe: true });
  CFB.utils.cfb_add(cfb, 'Library/Data', libData, { unsafe: true });
  CFB.utils.cfb_add(cfb, `${footprintName}/Data`, Buffer.from([0, 0, 0, 0]), { unsafe: true });
  CFB.writeFile(cfb, filePath);
}

test('normalize-export normalizes npnp 3.x exports without __CODE suffix and preserves legacy 1.2.x', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-norm-'));
  try {
    // 1. npnp 3.x: plain MPN filename & LIBREFERENCE, LCSC code in parameter
    const sch1 = path.join(dir, '0603WAF1002T5E.SchLib');
    writeSyntheticSchLib(sch1, { libRef: '0603WAF1002T5E', lcscCode: 'C25804', modelName: 'R0603' });
    const out1 = cp.execFileSync(process.execPath, [normalizer, 'C25804', sch1], { encoding: 'utf8' }).trim();
    assert.equal(out1, '0603WAF1002T5E__C25804');

    // 2. npnp 3.x: single underscore _C2040 with matching PcbLib
    const sch2 = path.join(dir, 'RP2040_C2040.SchLib');
    const pcb2 = path.join(dir, 'LQFN-56.PcbLib');
    writeSyntheticSchLib(sch2, { libRef: 'RP2040_C2040', lcscCode: 'C2040', modelName: 'LQFN-56' });
    writeSyntheticPcbLib(pcb2, 'LQFN-56');
    const out2 = cp.execFileSync(process.execPath, [normalizer, 'C2040', sch2, pcb2], { encoding: 'utf8' }).trim();
    assert.equal(out2, 'RP2040__C2040');

    // 3. Merge both normalized libraries cleanly
    const merged = path.join(dir, 'LCSC.SchLib');
    schematicLibrary([sch1, sch2], merged);
    const mergedCfb = CFB.read(merged, { type: 'file' });
    const fh = CFB.find(mergedCfb, '/FileHeader').content;
    const fhText = fh.subarray(4, 4 + fh.readUInt32LE(0)).toString('latin1');
    assert.match(fhText, /COMPCOUNT=2/);
    assert.match(fhText, /SIZE1=10/);
    assert.match(fhText, /LIBREF0=0603WAF1002T5E__C25804/);
    assert.match(fhText, /LIBREF1=RP2040__C2040/);

    // 3b. Remove one symbol cleanly from a 3-part library (verifying no CFB sibling corruption)
    const sch3 = path.join(dir, 'THIRD_C3000.SchLib');
    writeSyntheticSchLib(sch3, { libRef: 'THIRD__C3000', lcscCode: 'C3000', modelName: 'R0603' });
    const merged3 = path.join(dir, 'LCSC3.SchLib');
    schematicLibrary([merged, sch3], merged3);
    const reduced = path.join(dir, 'LCSC-reduced.SchLib');
    removeSchematicComponent(merged3, reduced, 'THIRD__C3000');
    const reducedCfb = CFB.read(reduced, { type: 'file' });
    const rfh = CFB.find(reducedCfb, '/FileHeader').content;
    const rfhText = rfh.subarray(4, 4 + rfh.readUInt32LE(0)).toString('latin1');
    assert.match(rfhText, /COMPCOUNT=2/);
    assert.ok(CFB.find(reducedCfb, '/0603WAF1002T5E/Data'));
    assert.ok(CFB.find(reducedCfb, '/RP2040_C2040/Data'));
    assert.equal(CFB.find(reducedCfb, '/THIRD__C3000/Data'), null);

    const reduced1 = path.join(dir, 'LCSC-reduced1.SchLib');
    removeSchematicComponent(reduced, reduced1, '0603WAF1002T5E__C25804');
    assert.throws(
      () => removeSchematicComponent(reduced1, path.join(dir, 'empty.SchLib'), 'RP2040__C2040'),
      /At least one component must remain/i
    );

    // 4. npnp 1.2.x legacy format (already ends with __CODE) stays untouched
    const schLegacy = path.join(dir, 'PART__C1234.SchLib');
    writeSyntheticSchLib(schLegacy, { libRef: 'PART__C1234', lcscCode: null });
    const outLegacy = cp.execFileSync(process.execPath, [normalizer, 'C1234', schLegacy], { encoding: 'utf8' }).trim();
    assert.equal(outLegacy, 'PART__C1234');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalize-export keeps the schematic index and PCB link valid for C37208', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-norm-'));
  try {
    const sch = path.join(dir, 'C37208_2.54-1x6P__.SchLib');
    const sectionKey = '2.54-1x6P____C37208';
    const modelName = 'HDR-TH_6P-P2.54-V-M-1__C37208';
    const oldRef = '2.54-1x6P&#30452;&#x9478;__C37208';
    writeSyntheticSchLib(sch, { libRef: oldRef, sectionKey, modelName });
    const original = CFB.read(sch, { type: 'file' });
    CFB.utils.cfb_add(original, 'SectionKeys', textFrame(`|KeyCount=1|LibRef0=${oldRef}|SectionKey0=${sectionKey}`), { unsafe: true });
    CFB.writeFile(original, sch);

    const normalize = () => cp.execFileSync(process.execPath, [normalizer, 'C37208', sch], { encoding: 'utf8' }).trim();
    assert.equal(normalize(), '2.54-1x6P__C37208');
    const normalized = fs.readFileSync(sch);
    assert.equal(normalize(), '2.54-1x6P__C37208');
    assert.deepEqual(fs.readFileSync(sch), normalized);

    const merged = path.join(dir, 'LCSC.SchLib');
    schematicLibrary([sch], merged);
    const library = CFB.read(merged, { type: 'file' });
    const header = CFB.find(library, '/FileHeader').content.toString('latin1');
    const keys = CFB.find(library, '/SectionKeys').content.toString('latin1');
    const symbol = CFB.find(library, `/${sectionKey}/Data`).content.toString('latin1');
    assert.ok(header.includes('|LIBREF0=2.54-1x6P__C37208|'));
    assert.ok(keys.includes(`|LibRef0=2.54-1x6P__C37208|SectionKey0=${sectionKey}`));
    assert.ok(symbol.includes('|LIBREFERENCE=2.54-1x6P__C37208|'));
    assert.ok(symbol.includes(`|MODELNAME=${modelName}|`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalize-export rejects mismatched LCSC codes and mismatched footprints', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-bad-'));
  try {
    const sch = path.join(dir, '0603WAF1002T5E.SchLib');
    const wrongPcb = path.join(dir, 'WRONG_FP.PcbLib');
    writeSyntheticSchLib(sch, { libRef: '0603WAF1002T5E', lcscCode: 'C25804', modelName: 'R0603' });
    writeSyntheticPcbLib(wrongPcb, 'SOMETHING_ELSE');

    assert.throws(
      () => cp.execFileSync(process.execPath, [normalizer, 'C999999', sch], { stdio: 'pipe' }),
      /different LCSC part/i
    );
    assert.throws(
      () => cp.execFileSync(process.execPath, [normalizer, 'C25804', sch, wrongPcb], { stdio: 'pipe' }),
      /different LCSC part/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schematicLibrary merges different font tables and remaps FONTIDs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-fonts-'));
  try {
    const baseSch = path.join(dir, 'LCSC.SchLib');
    const incomingSch = path.join(dir, 'NEW__C9999.SchLib');
    const outSch = path.join(dir, 'merged.SchLib');

    // Base library has 2 fonts (Times New Roman 10pt + Arial 12pt bold)
    const cfbBase = CFB.utils.cfb_new();
    const baseHeader = '|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|WEIGHT=10|FONTIDCOUNT=2|SIZE1=10|FONTNAME1=Times New Roman|SIZE2=12|FONTNAME2=Arial|BOLD2=T|COMPCOUNT=1|LIBREF0=OLD__C1111|COMPDESCR0=Old|PARTCOUNT0=2';
    CFB.utils.cfb_add(cfbBase, 'FileHeader', Buffer.concat([textFrame(baseHeader), uint(1), pascal('OLD__C1111')]), { unsafe: true });
    CFB.utils.cfb_add(cfbBase, 'Storage', Buffer.from([1, 0, 0, 0, 0]), { unsafe: true });
    CFB.utils.cfb_add(cfbBase, 'OLD__C1111/Data', Buffer.concat([
      textFrame('|RECORD=1|LIBREFERENCE=OLD__C1111|PARTCOUNT=2|DISPLAYMODECOUNT=1'),
      textFrame('|RECORD=34|OWNERPARTID=-1|FONTID=2|NAME=Designator|TEXT=U?'),
    ]), { unsafe: true });
    CFB.writeFile(cfbBase, baseSch);

    // Incoming library has 1 different font (Courier New 9pt) at FONTID=1
    const cfbInc = CFB.utils.cfb_new();
    const incHeader = '|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|WEIGHT=10|FONTIDCOUNT=1|SIZE1=9|FONTNAME1=Courier New|COMPCOUNT=1|LIBREF0=NEW__C9999|COMPDESCR0=New|PARTCOUNT0=2';
    CFB.utils.cfb_add(cfbInc, 'FileHeader', Buffer.concat([textFrame(incHeader), uint(1), pascal('NEW__C9999')]), { unsafe: true });
    CFB.utils.cfb_add(cfbInc, 'Storage', Buffer.from([1, 0, 0, 0, 0]), { unsafe: true });
    CFB.utils.cfb_add(cfbInc, 'NEW__C9999/Data', Buffer.concat([
      textFrame('|RECORD=1|LIBREFERENCE=NEW__C9999|PARTCOUNT=2|DISPLAYMODECOUNT=1'),
      textFrame('|RECORD=34|OWNERPARTID=-1|FONTID=1|NAME=Designator|TEXT=R?'),
    ]), { unsafe: true });
    CFB.writeFile(cfbInc, incomingSch);

    schematicLibrary([baseSch, incomingSch], outSch);
    const merged = CFB.read(outSch, { type: 'file' });
    const fh = CFB.find(merged, '/FileHeader').content;
    const fhText = fh.subarray(4, 4 + fh.readUInt32LE(0)).toString('latin1');
    assert.match(fhText, /FONTIDCOUNT=3/);
    assert.match(fhText, /FONTNAME3=Courier New/);
    const incData = CFB.find(merged, '/NEW__C9999/Data').content.toString('latin1');
    assert.match(incData, /\|FONTID=3\|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update-intlib recovers stale locks from dead PIDs and respects live locks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-lock-'));
  const lockPath = path.join(dir, 'worker.lock');
  try {
    // Write a lock owned by a dead PID (very high PID unlikely to exist)
    fs.writeFileSync(lockPath, '99999999\n');
    const fd = acquireLock(lockPath);
    assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), String(process.pid));

    // A second acquire while held by our live PID must throw EEXIST
    assert.throws(() => acquireLock(lockPath), err => err.code === 'EEXIST');

    releaseLock(fd, lockPath);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('schematicLibrary & removeSchematicComponent survive Altium save with asterisk/special chars (Issue #1)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-issue1-'));
  try {
    // Step 1: Initial import of 2.54-1*6__C5156615 (contains '*') and C475164
    const schStar = path.join(dir, 'C5156615.SchLib');
    const schOther = path.join(dir, 'C475164.SchLib');
    const schNew = path.join(dir, 'C204580.SchLib');
    writeSyntheticSchLib(schStar, { libRef: '2.54-1*6__C5156615', lcscCode: 'C5156615', modelName: 'HDR-6', sectionKey: '2.54-1*6__C5156615' });
    writeSyntheticSchLib(schOther, { libRef: 'EDITME__C475164', lcscCode: 'C475164', modelName: 'SOIC-8' });
    writeSyntheticSchLib(schNew, { libRef: 'NEWPART__C204580', lcscCode: 'C204580', modelName: 'R0603' });

    const mergedInitial = path.join(dir, 'LCSC.SchLib');
    schematicLibrary([schStar, schOther], mergedInitial);
    const initialCfb = CFB.read(mergedInitial, { type: 'file' });
    // Asterisk must be sanitized to OLE-safe '_' and indexed in SectionKeys immediately.
    assert.ok(CFB.find(initialCfb, '/2.54-1_6__C5156615/Data'));
    assert.equal(CFB.find(initialCfb, '/2.54-1*6__C5156615/Data'), null);
    const initialKeys = CFB.find(initialCfb, '/SectionKeys').content.toString('latin1');
    assert.ok(initialKeys.includes('|LibRef0=2.54-1*6__C5156615|SectionKey0=2.54-1_6__C5156615'));

    // Step 2A: Simulate Altium editing EDITME__C475164 and saving LCSC.SchLib without binary index or SectionKeys,
    // while Altium itself stores 2.54-1*6__C5156615 under sanitized key '2.54-1_6__C5156615'.
    const altiumSavedA = path.join(dir, 'LCSC-altium-A.SchLib');
    const cfbA = CFB.utils.cfb_new();
    const textHeaderA = '|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|WEIGHT=10|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Times New Roman|COMPCOUNT=2|LIBREF0=2.54-1*6__C5156615|COMPDESCR0=Header|PARTCOUNT0=2|LIBREF1=EDITME__C475164|COMPDESCR1=Edited|PARTCOUNT1=2';
    CFB.utils.cfb_add(cfbA, 'FileHeader', textFrame(textHeaderA), { unsafe: true });
    CFB.utils.cfb_add(cfbA, 'Storage', Buffer.from([1, 0, 0, 0, 0]), { unsafe: true });
    CFB.utils.cfb_add(cfbA, '2.54-1_6__C5156615/Data', textFrame('|RECORD=1|LIBREFERENCE=2.54-1*6__C5156615|PARTCOUNT=2|DISPLAYMODECOUNT=1'), { unsafe: true });
    CFB.utils.cfb_add(cfbA, 'EDITME__C475164/Data', textFrame('|RECORD=1|LIBREFERENCE=EDITME__C475164|PARTCOUNT=2|DISPLAYMODECOUNT=1'), { unsafe: true });
    CFB.writeFile(cfbA, altiumSavedA);

    // Step 3A: Importing any new component (C204580) must succeed with zero "Missing component stream" error.
    const mergedAfterA = path.join(dir, 'LCSC-after-A.SchLib');
    schematicLibrary([altiumSavedA, schNew], mergedAfterA);
    const afterACfb = CFB.read(mergedAfterA, { type: 'file' });
    const afterAFh = CFB.find(afterACfb, '/FileHeader').content.toString('latin1');
    assert.match(afterAFh, /COMPCOUNT=3/);
    assert.ok(CFB.find(afterACfb, '/2.54-1_6__C5156615/Data'));
    assert.ok(CFB.find(afterACfb, '/EDITME__C475164/Data'));
    assert.ok(CFB.find(afterACfb, '/NEWPART__C204580/Data'));

    // Step 2B: Even if Altium renamed the storage folder arbitrarily (e.g. 'RENAMED_HDR') without SectionKeys,
    // the Data-stream LIBREFERENCE fallback must still locate it cleanly.
    const altiumSavedB = path.join(dir, 'LCSC-altium-B.SchLib');
    const cfbB = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfbB, 'FileHeader', textFrame(textHeaderA), { unsafe: true });
    CFB.utils.cfb_add(cfbB, 'Storage', Buffer.from([1, 0, 0, 0, 0]), { unsafe: true });
    CFB.utils.cfb_add(cfbB, 'RENAMED_HDR/Data', textFrame('|RECORD=1|LIBREFERENCE=2.54-1*6__C5156615|PARTCOUNT=2|DISPLAYMODECOUNT=1'), { unsafe: true });
    CFB.utils.cfb_add(cfbB, 'EDITME__C475164/Data', textFrame('|RECORD=1|LIBREFERENCE=EDITME__C475164|PARTCOUNT=2|DISPLAYMODECOUNT=1'), { unsafe: true });
    CFB.writeFile(cfbB, altiumSavedB);

    const mergedAfterB = path.join(dir, 'LCSC-after-B.SchLib');
    schematicLibrary([altiumSavedB, schNew], mergedAfterB);
    const afterBCfb = CFB.read(mergedAfterB, { type: 'file' });
    assert.ok(CFB.find(afterBCfb, '/RENAMED_HDR/Data'));
    const afterBKeys = CFB.find(afterBCfb, '/SectionKeys').content.toString('latin1');
    assert.ok(afterBKeys.includes('|LibRef0=2.54-1*6__C5156615|SectionKey0=RENAMED_HDR'));

    // Step 4: Removing EDITME__C475164 from Altium-saved library must also preserve 2.54-1*6__C5156615 cleanly.
    const removedOut = path.join(dir, 'LCSC-removed.SchLib');
    removeSchematicComponent(altiumSavedA, removedOut, 'EDITME__C475164');
    const removedCfb = CFB.read(removedOut, { type: 'file' });
    assert.ok(CFB.find(removedCfb, '/2.54-1_6__C5156615/Data'));
    assert.equal(CFB.find(removedCfb, '/EDITME__C475164/Data'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
