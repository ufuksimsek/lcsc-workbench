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

test('normalize-export aligns off-center STEP 3D models in PcbLib and is idempotent (Issue #2)', () => {
  const occtJs = path.resolve(bridgeDir, '..', '..', '..', 'panel', 'preview3d', 'node_modules', 'occt-import-js', 'dist', 'occt-import-js.js');
  if (!fs.existsSync(occtJs)) return; // Skip cleanly in CI environments without preview3d dev deps
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcsc-wb-step-'));
  try {
    // Minimal valid STEP solid: a 2x2x2 mm box offset to X=[-10..-8], Y=[-1..1], Z=[0..2] (center X=-9, Y=0)
    const stepText = [
      'ISO-10303-21;',
      'HEADER;',
      "FILE_DESCRIPTION(('box'),'2;1');",
      "FILE_NAME('box.step','2026-01-01',(''),(''),'','','');",
      "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));",
      'ENDSEC;',
      'DATA;',
      '#1=APPLICATION_PROTOCOL_DEFINITION(\'international standard\',\'automotive_design\',2000,#2);',
      '#2=APPLICATION_CONTEXT(\'core data for automotive mechanical design processes\');',
      '#3=SHAPE_DEFINITION_REPRESENTATION(#4,#10);',
      '#4=PRODUCT_DEFINITION_SHAPE(\'\',\'\',#5);',
      '#5=PRODUCT_DEFINITION(\'design\',\'\',#6,#9);',
      '#6=PRODUCT_DEFINITION_FORMATION(\'\',\'\',#7);',
      '#7=PRODUCT(\'box\',\'box\',\'\',(#8));',
      '#8=PRODUCT_CONTEXT(\'\',#2,\'mechanical\');',
      '#9=PRODUCT_DEFINITION_CONTEXT(\'part definition\',#2,\'design\');',
      '#10=ADVANCED_BREP_SHAPE_REPRESENTATION(\'\',(#11,#15),#14);',
      '#11=AXIS2_PLACEMENT_3D(\'\',#12,#13,#140);',
      '#12=CARTESIAN_POINT(\'\',(0.,0.,0.));',
      '#13=DIRECTION(\'\',(0.,0.,1.));',
      '#140=DIRECTION(\'\',(1.,0.,0.));',
      '#14=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#141))GLOBAL_UNIT_ASSIGNED_CONTEXT((#142,#143,#144))REPRESENTATION_CONTEXT(\'box\',\'3D\'));',
      '#141=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#142,\'\',\'\');',
      '#142=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));',
      '#143=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));',
      '#144=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());',
      '#15=MANIFOLD_SOLID_BREP(\'box\',#16);',
      '#16=CLOSED_SHELL(\'\',(#20,#21,#22,#23,#24,#25));',
      '#30=CARTESIAN_POINT(\'\',(-10.,-1.,0.));#31=CARTESIAN_POINT(\'\',(-8.,-1.,0.));',
      '#32=CARTESIAN_POINT(\'\',(-8.,1.,0.));#33=CARTESIAN_POINT(\'\',(-10.,1.,0.));',
      '#34=CARTESIAN_POINT(\'\',(-10.,-1.,2.));#35=CARTESIAN_POINT(\'\',(-8.,-1.,2.));',
      '#36=CARTESIAN_POINT(\'\',(-8.,1.,2.));#37=CARTESIAN_POINT(\'\',(-10.,1.,2.));',
      '#40=VERTEX_POINT(\'\',#30);#41=VERTEX_POINT(\'\',#31);#42=VERTEX_POINT(\'\',#32);#43=VERTEX_POINT(\'\',#33);',
      '#44=VERTEX_POINT(\'\',#34);#45=VERTEX_POINT(\'\',#35);#46=VERTEX_POINT(\'\',#36);#47=VERTEX_POINT(\'\',#37);',
      '#50=DIRECTION(\'\',(1.,0.,0.));#51=DIRECTION(\'\',(0.,1.,0.));#52=DIRECTION(\'\',(0.,0.,1.));',
      '#53=DIRECTION(\'\',(-1.,0.,0.));#54=DIRECTION(\'\',(0.,-1.,0.));#55=DIRECTION(\'\',(0.,0.,-1.));',
      '#60=VECTOR(\'\',#50,1.);#61=VECTOR(\'\',#51,1.);#62=VECTOR(\'\',#52,1.);',
      '#70=LINE(\'\',#30,#60);#71=LINE(\'\',#31,#61);#72=LINE(\'\',#33,#60);#73=LINE(\'\',#30,#61);',
      '#74=LINE(\'\',#34,#60);#75=LINE(\'\',#35,#61);#76=LINE(\'\',#37,#60);#77=LINE(\'\',#34,#61);',
      '#78=LINE(\'\',#30,#62);#79=LINE(\'\',#31,#62);#80=LINE(\'\',#32,#62);#81=LINE(\'\',#33,#62);',
      '#90=EDGE_CURVE(\'\',#40,#41,#70,.T.);#91=EDGE_CURVE(\'\',#41,#42,#71,.T.);#92=EDGE_CURVE(\'\',#43,#42,#72,.T.);#93=EDGE_CURVE(\'\',#40,#43,#73,.T.);',
      '#94=EDGE_CURVE(\'\',#44,#45,#74,.T.);#95=EDGE_CURVE(\'\',#45,#46,#75,.T.);#96=EDGE_CURVE(\'\',#47,#46,#76,.T.);#97=EDGE_CURVE(\'\',#44,#47,#77,.T.);',
      '#98=EDGE_CURVE(\'\',#40,#44,#78,.T.);#99=EDGE_CURVE(\'\',#41,#45,#79,.T.);#100=EDGE_CURVE(\'\',#42,#46,#80,.T.);#101=EDGE_CURVE(\'\',#43,#47,#81,.T.);',
      '#110=PLANE(\'\',#120);#120=AXIS2_PLACEMENT_3D(\'\',#30,#55,#50);',
      '#111=PLANE(\'\',#121);#121=AXIS2_PLACEMENT_3D(\'\',#34,#52,#50);',
      '#112=PLANE(\'\',#122);#122=AXIS2_PLACEMENT_3D(\'\',#30,#54,#50);',
      '#113=PLANE(\'\',#123);#123=AXIS2_PLACEMENT_3D(\'\',#32,#51,#50);',
      '#114=PLANE(\'\',#124);#124=AXIS2_PLACEMENT_3D(\'\',#30,#53,#51);',
      '#115=PLANE(\'\',#125);#125=AXIS2_PLACEMENT_3D(\'\',#31,#50,#51);',
      '#20=ADVANCED_FACE(\'\',(#200),#110,.T.);#200=FACE_OUTER_BOUND(\'\',#210,.T.);#210=EDGE_LOOP(\'\',(#220,#221,#222,#223));',
      '#220=ORIENTED_EDGE(\'\',*,*,#93,.T.);#221=ORIENTED_EDGE(\'\',*,*,#92,.T.);#222=ORIENTED_EDGE(\'\',*,*,#91,.F.);#223=ORIENTED_EDGE(\'\',*,*,#90,.F.);',
      '#21=ADVANCED_FACE(\'\',(#201),#111,.T.);#201=FACE_OUTER_BOUND(\'\',#211,.T.);#211=EDGE_LOOP(\'\',(#224,#225,#226,#227));',
      '#224=ORIENTED_EDGE(\'\',*,*,#94,.T.);#225=ORIENTED_EDGE(\'\',*,*,#95,.T.);#226=ORIENTED_EDGE(\'\',*,*,#96,.F.);#227=ORIENTED_EDGE(\'\',*,*,#97,.F.);',
      '#22=ADVANCED_FACE(\'\',(#202),#112,.T.);#202=FACE_OUTER_BOUND(\'\',#212,.T.);#212=EDGE_LOOP(\'\',(#228,#229,#230,#231));',
      '#228=ORIENTED_EDGE(\'\',*,*,#90,.T.);#229=ORIENTED_EDGE(\'\',*,*,#99,.T.);#230=ORIENTED_EDGE(\'\',*,*,#94,.F.);#231=ORIENTED_EDGE(\'\',*,*,#98,.F.);',
      '#23=ADVANCED_FACE(\'\',(#203),#113,.T.);#203=FACE_OUTER_BOUND(\'\',#213,.T.);#213=EDGE_LOOP(\'\',(#232,#233,#234,#235));',
      '#232=ORIENTED_EDGE(\'\',*,*,#92,.F.);#233=ORIENTED_EDGE(\'\',*,*,#101,.T.);#234=ORIENTED_EDGE(\'\',*,*,#96,.T.);#235=ORIENTED_EDGE(\'\',*,*,#100,.F.);',
      '#24=ADVANCED_FACE(\'\',(#204),#114,.T.);#204=FACE_OUTER_BOUND(\'\',#214,.T.);#214=EDGE_LOOP(\'\',(#236,#237,#238,#239));',
      '#236=ORIENTED_EDGE(\'\',*,*,#98,.T.);#237=ORIENTED_EDGE(\'\',*,*,#97,.T.);#238=ORIENTED_EDGE(\'\',*,*,#101,.F.);#239=ORIENTED_EDGE(\'\',*,*,#93,.F.);',
      '#25=ADVANCED_FACE(\'\',(#205),#115,.T.);#205=FACE_OUTER_BOUND(\'\',#215,.T.);#215=EDGE_LOOP(\'\',(#240,#241,#242,#243));',
      '#240=ORIENTED_EDGE(\'\',*,*,#91,.T.);#241=ORIENTED_EDGE(\'\',*,*,#100,.T.);#242=ORIENTED_EDGE(\'\',*,*,#95,.F.);#243=ORIENTED_EDGE(\'\',*,*,#99,.F.);',
      'ENDSEC;',
      'END-ISO-10303-21;',
    ].join('\n');

    const sch = path.join(dir, 'C5119613.SchLib');
    const pcb = path.join(dir, 'C5119613.PcbLib');
    const fpName = 'IND-TH_TEST';
    const modelId = '{11111111-2222-3333-4444-555555555555}';
    writeSyntheticSchLib(sch, { libRef: 'INDTEST', lcscCode: 'C5119613', modelName: fpName });

    // Build synthetic PcbLib with recType=12 ComponentBody (ROTZ=90, MODEL.2D.X=0mil, Y=0mil) + embedded STEP
    const cfb = CFB.utils.cfb_new();
    const libData = Buffer.concat([textFrame('|FILENAME=test.PcbLib'), uint(1), pascal(fpName)]);
    const meta = textFrame(`EMBED=TRUE|ID=${modelId}|ROTX=0.000|ROTY=0.000|ROTZ=90.000|DZ=0|NAME=box.step`);
    const bodyStr = Buffer.from(
      `|V7_LAYER=MECHANICAL1|NAME=__LCEDA_BODY__|IDENTIFIER=|MODELID=${modelId}|MODEL.EMBED=TRUE|MODEL.NAME=box.step|MODEL.2D.X=0mil|MODEL.2D.Y=0mil|MODEL.2D.ROTATION=0.000|MODEL.3D.ROTX=0.000|MODEL.3D.ROTY=0.000|MODEL.3D.ROTZ=90.000|MODEL.3D.DZ=0mil|MODEL.MODELTYPE=1|MODEL.MODELSOURCE=Undefined\0`,
      'latin1'
    );
    const bodyRec = Buffer.concat([Buffer.alloc(18), uint(bodyStr.length), bodyStr, uint(0)]);
    const fpData = Buffer.concat([pascal(fpName), Buffer.from([12]), uint(bodyRec.length), bodyRec]);
    CFB.utils.cfb_add(cfb, 'Library/Header', uint(1), { unsafe: true });
    CFB.utils.cfb_add(cfb, 'Library/Data', libData, { unsafe: true });
    CFB.utils.cfb_add(cfb, 'Library/Models/Header', uint(1), { unsafe: true });
    CFB.utils.cfb_add(cfb, 'Library/Models/Data', meta, { unsafe: true });
    CFB.utils.cfb_add(cfb, 'Library/Models/0', Buffer.from(stepText, 'utf8'), { unsafe: true });
    CFB.utils.cfb_add(cfb, `${fpName}/Data`, fpData, { unsafe: true });
    CFB.writeFile(cfb, pcb);

    cp.execFileSync(process.execPath, [normalizer, 'C5119613', sch, pcb], { encoding: 'utf8' });
    const after1 = fs.readFileSync(pcb);
    const txt1 = Buffer.from(CFB.find(CFB.read(after1, { type: 'buffer' }), `/${fpName}/Data`).content).toString('latin1');
    // Box center (-9, 0) rotated +90 deg CCW around Z lands at (0, -9) -> compensated by MODEL.2D.Y = +9mm (+354.3307mil)
    assert.ok(txt1.includes('|MODEL.2D.X=0mil|'), `Expected X=0mil, got: ${txt1}`);
    assert.match(txt1, /\|MODEL\.2D\.Y=354\.33\d*mil\|/);
    assert.ok(txt1.includes('|IDENTIFIER=LCSC_STEP_ALIGNED|'));

    // Second run must be strictly idempotent (zero double-shift)
    cp.execFileSync(process.execPath, [normalizer, 'C5119613', sch, pcb], { encoding: 'utf8' });
    assert.deepEqual(fs.readFileSync(pcb), after1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
