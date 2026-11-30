const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const zlib = require('node:zlib');
const CFB = require('cfb');
const { schematicLibrary, pcbLibrary, removeSchematicComponent } = require('./merge-libraries.cjs');

const root = path.resolve(__dirname, '..', '..');
const library = path.join(root, 'Library');
const queue = path.join(root, 'ipc', 'intlib-queue');
const projectFile = path.join(library, 'LCSC.LibPkg');
const consolidatedSources = ['LCSC.SchLib', 'LCSC.PcbLib'].map(name => path.join(library, name));
const initialIntLib = path.join(library, 'Project Outputs for LCSC', 'LCSC.IntLib');
const preferencesPath = path.join(root, '..', 'library-settings.ini');
const savedPaths = fs.existsSync(preferencesPath) ? fs.readFileSync(preferencesPath, 'utf8') : '';
const publications = /^publications=([^\r\n]+)$/m.exec(savedPaths)?.[1] || path.join(library, 'PublishedIntLib');
const currentDirectory = path.join(publications, 'Current');
const currentIntLib = path.join(currentDirectory, 'LCSC.IntLib');
const activeFile = path.join(queue, 'active-intlib.json');
const controlFile = path.join(queue, 'compile.control');
const lockFile = path.join(queue, 'worker.lock');
const updatesLog = path.join(queue, 'updates.log');
const jobNames = () => fs.readdirSync(queue).filter(name => /^[\da-f-]{36}\.ini$/i.test(name));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
  try {
    fs.appendFileSync(updatesLog, `${new Date().toISOString()} ${message}\r\n`);
  } catch {
    // Ignore logging errors when invoked outside a full queue workspace (e.g. unit tests).
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function acquireLock(target) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(target, 'wx');
      fs.writeFileSync(fd, String(process.pid) + '\n');
      return fd;
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt > 0) throw error;
      let stale = false;
      try {
        const raw = fs.readFileSync(target, 'utf8').trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 0) {
          stale = !isProcessAlive(pid);
        } else {
          const ageMs = Date.now() - fs.statSync(target).mtimeMs;
          stale = ageMs > 10_000;
        }
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
      }
      if (!stale) throw error;
      try {
        fs.unlinkSync(target);
        log(`RECOVERED stale lock ${path.basename(target)}`);
      } catch (unlinkError) {
        if (unlinkError.code !== 'ENOENT') throw error;
      }
    }
  }
}

function releaseLock(fd, target) {
  try { fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(target); } catch {}
}

function pruneRevisions(keep = 5) {
  let activeDir = '';
  try { activeDir = path.resolve(path.dirname(activeLibrary())).toLowerCase(); } catch {}
  for (const parent of [path.join(library, '.intlib-builds'), publications]) {
    if (!fs.existsSync(parent)) continue;
    let entries;
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.toLowerCase() !== 'current')
        .map(entry => {
          const full = path.join(parent, entry.name);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
    } catch {
      continue;
    }
    let kept = 0;
    for (const { full } of entries) {
      if (path.resolve(full).toLowerCase() === activeDir) continue;
      if (++kept <= keep) continue;
      try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
    }
  }
}

function atomicWrite(target, data) {
  const temp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temp, data, { flag: 'wx' });
  try {
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function readSettings() {
  return JSON.parse(fs.readFileSync(path.join(root, 'ipc', 'appsettings.json'), 'utf8').replace(/^\uFEFF/, ''));
}

function deployRequest(procedure) {
  const settings = readSettings();
  const bridgeProject = path.join(root, 'altium-bridge', 'WorkbenchHost.PrjScr');
  const args = `-RScriptingSystem:RunScript(ProjectName="${bridgeProject}"|ProcName="WorkbenchHost.pas>${procedure}")`;
  const psLiteral = value => `'${value.replaceAll("'", "''")}'`;
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$launch = New-Object System.Diagnostics.ProcessStartInfo',
    `$launch.FileName = ${psLiteral(settings.AltiumExecutablePath)}`,
    `$launch.Arguments = ${psLiteral(args)}`,
    '$launch.UseShellExecute = $false',
    '[Diagnostics.Process]::Start($launch) | Out-Null',
  ].join('\r\n');
  const child = cp.spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64'),
  ], {
    windowsHide: true, stdio: 'ignore',
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Altium launcher exited with status ${code}`)));
  });
}

function readJob(file, sourceRoot = path.resolve(readSettings().LibraryRootDirectory)) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const values = Object.fromEntries(text.split(/\r?\n/).filter(line => line.includes('=')).map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  if (!/^C[1-9]\d+$/i.test(values.Code) || !values.Symbol || !values.SchLib || !values.PcbLib) {
    throw new Error('Missing imported component or source library paths');
  }
  for (const [key, extension] of [['SchLib', '.schlib'], ['PcbLib', '.pcblib']]) {
    const source = path.resolve(values[key]);
    const expectedFolder = path.join(sourceRoot, key);
    const shared = key === 'PcbLib' && values.StandardModel;
    if (path.extname(source).toLowerCase() !== extension ||
        (!shared && (path.dirname(source).toLowerCase() !== expectedFolder.toLowerCase() ||
        !path.basename(source).toUpperCase().startsWith(`${values.Code.toUpperCase()}_`))) ||
        !fs.statSync(source).isFile()) {
      throw new Error(`Unexpected ${key} path for ${values.Code}`);
    }
  }
  return values;
}

function crossReferences(file) {
  const container = CFB.read(file, { type: Buffer.isBuffer(file) ? 'buffer' : 'file' });
  const stream = CFB.find(container, '/LibCrossRef.Txt')?.content;
  if (!stream || stream.length < 5 || ![0, 2].includes(stream[0])) {
    throw new Error('Integrated library cross-reference is missing or unsupported');
  }
  const contents = stream[0] === 2 ? zlib.inflateSync(stream.subarray(1)) : stream.subarray(1);
  let cursor = 0;
  const number = () => {
    const result = contents.readUInt32LE(cursor);
    cursor += 4;
    return result;
  };
  const string = () => {
    const length = number();
    const end = cursor + length;
    if (length < 1 || end > contents.length) throw new Error('Invalid integrated library cross-reference');
    const result = contents.subarray(cursor + 1, end).toString('latin1');
    cursor = end;
    return result;
  };
  const result = new Map();
  const count = number();
  for (let index = 0; index < count; index++) {
    const name = string();
    const symbolStream = string().slice(1).replaceAll('\\', '/');
    number(); // Number of parts per schematic symbol.
    string(); // Description.
    const source = string();
    const models = [];
    const modelSources = new Map();
    const modelCount = number();
    for (let model = 0; model < modelCount; model++) {
      const modelName = string();
      const type = string();
      const files = number();
      for (let entry = 0; entry < files; entry++) {
        const stream = string().slice(1).replaceAll('\\', '/');
        const filename = string();
        if (type === 'PCBLIB' && CFB.find(container, stream)) {
          models.push(modelName);
          modelSources.set(modelName, filename);
        }
      }
    }
    const key = name.toUpperCase();
    if (result.has(key) || !CFB.find(container, symbolStream)) throw new Error(`Ambiguous or missing symbol ${name}`);
    result.set(key, { name, source, models, modelSources, symbolStream });
  }
  return { components: result, container };
}

function schematicPins(source, symbol) {
  const container = CFB.read(source, { type: Buffer.isBuffer(source) ? 'buffer' : 'file' });
  const data = container.FileIndex.find(entry => {
    if (entry.name !== 'Data' || !entry.content?.length) return false;
    if (!symbol) return true;
    const first = entry.content.subarray(4, 4 + (entry.content.readUInt32LE(0) & 0xffffff));
    return first.toString('latin1').match(/\|LIBREFERENCE=([^|\x00]+)/i)?.[1]?.toUpperCase() === symbol;
  })?.content;
  if (!data) throw new Error('Missing schematic data');
  const pins = [];
  const graphics = [];
  for (let at = 0; at < data.length;) {
    const size = data.readUInt32LE(at);
    const end = at + 4 + (size & 0xffffff);
    const record = data.subarray(at + 4, end);
    if (end > data.length || end <= at + 4) throw new Error('Bad schematic record');
    if ((size >>> 24) === 1) {
      const flagOffset = 15 + record[12];
      const nameOffset = flagOffset + 11;
      const pinName = record.subarray(nameOffset + 1, nameOffset + 1 + record[nameOffset]).toString('latin1');
      const idStart = nameOffset + 1 + record[nameOffset];
      const id = record.subarray(idStart + 1, idStart + 1 + record[idStart]).toString('latin1');
      pins.push({ pinName, id });
    } else {
      graphics.push(record.toString('latin1'));
    }
    at = end;
  }
  return { pins, graphics };
}

function standardSource(job, folder = path.join(__dirname, 'Generated')) {
  const category = job.Category;
  if (!['Resistors', 'Capacitors', 'Inductors'].includes(category)) return job.SchLib;
  if (job.PartCount !== '1' || /\b(array|network)\b/i.test(job.Description)) {
    if (job.StandardModel) throw new Error('The standard two-pad model cannot be used for this symbol');
    return job.SchLib;
  }
  const { pins, graphics } = schematicPins(job.SchLib);
  if (pins.length !== 2) {
    if (job.StandardModel) throw new Error('The standard model requires exactly two pins');
    return job.SchLib;
  }
  let profile = category === 'Resistors' ? 'resistor' : category === 'Inductors' ? 'inductor' : 'capacitor';
  const positive = pins.filter(pin => /^(\+|\+ve|pos|positive|anode)$/i.test(pin.pinName.trim()));
  const capacitorData = `${job.Description}\n${graphics.filter(record => /\|NAME=(Type|Category)\|/i.test(record)).join('\n')}`;
  const nonPolar = /\b(non[- ]?polar(?:ized)?|bipolar|bi[- ]polar)\b/i.test(capacitorData);
  const typicalPolar = /electrolytic|tantalum|supercapacitor|electric double layer|(?:^|\W)polarized(?:\W|$)/i.test(capacitorData);
  if (category === 'Capacitors' && (positive.length > 0 || (typicalPolar && !nonPolar))) {
    if (positive.length !== 1 || !['1', '2'].includes(positive[0].id)) {
      throw new Error('Polarized capacitor positive pad could not be verified from the source symbol');
    }
    profile = 'polarized';
  }

  if (job.StandardModel) folder = path.join(folder, 'SharedFootprints');
  fs.mkdirSync(folder, { recursive: true });
  const output = path.join(folder, path.basename(job.SchLib));
  if (!fs.existsSync(output)) {
    const args = [path.join(__dirname, 'standardize-passive.cjs'), profile, job.SchLib, job.PcbLib, output];
    if (profile === 'polarized') args.push(positive[0].id);
    try {
      cp.execFileSync(process.execPath, args, {
        stdio: 'pipe', windowsHide: true, timeout: 10000,
        env: { ...process.env, LCSC_STANDARD_MODEL: job.StandardModel || '' },
      });
    } catch (error) {
      const stderr = error.stderr?.toString() || '';
      throw new Error(stderr.match(/^Error: (.+)$/m)?.[1] || error.message);
    }
  }
  return output;
}

function projectSources(content) {
  return [...content.matchAll(/^DocumentPath=(.+)\r?$/gim)].map(match => path.resolve(library, match[1].trim()));
}

function replaceSources(content, sources) {
  const withoutSources = content.replace(/^\[Document\d+\][^\r\n]*(?:\r?\n(?!\[)[^\r\n]*)*(?:\r?\n)?/gim, '');
  const ending = content.includes('\r\n') ? '\r\n' : '\n';
  const sections = sources.map((file, index) => `[Document${index + 1}]${ending}DocumentPath=${path.relative(library, file)}${ending}${ending}`).join('');
  return withoutSources.replace(/^\[OutputGroup1\]/mi, match => sections + match);
}

function stageProject(sources, filename) {
  const records = sources.map((file, index) => `[Document${index + 1}]\r\nDocumentPath=${file}\r\n\r\n`).join('');
  fs.writeFileSync(filename, `[Design]\r\nVersion=1.0\r\nOpenOutputs=0\r\nOutputPath=\r\n\r\n${records}`);
}

async function requestAltium(procedure, statusFile, timeout = 60) {
  try {
    await deployRequest(procedure);
    for (let tick = 0; tick < timeout * 4; tick++) {
      await pause(250);
      if (!fs.existsSync(statusFile)) continue;
      const result = fs.readFileSync(statusFile, 'utf8').replace(/^\uFEFF/, '').trim();
      if (result !== 'OK') throw new Error(result || 'Altium returned an empty result for ' + procedure);
      return;
    }
    throw new Error('Timed out waiting for Altium to run ' + procedure);
  } finally {
    fs.rmSync(controlFile, { force: true });
  }
}

function registeredLibrary() {
  if (!fs.existsSync(activeFile)) return initialIntLib;
  const { generation, stable } = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  if (stable === true) return currentIntLib;
  if (!/^C[1-9]\d+-[a-z0-9]+$/i.test(generation)) {
    throw new Error('Invalid active library revision');
  }
  return path.join(publications, generation, 'LCSC.IntLib');
}

function activeLibrary() {
  const installed = registeredLibrary();
  if (installed !== currentIntLib) return installed;
  const target = fs.realpathSync(currentDirectory);
  if (path.dirname(target).toLowerCase() !== publications.toLowerCase() ||
      !/^C[1-9]\d+-[a-z0-9]+$/i.test(path.basename(target))) {
    throw new Error('Invalid target for the installed LCSC library');
  }
  return path.join(target, 'LCSC.IntLib');
}

function retarget(folder) {
  if (path.dirname(folder).toLowerCase() !== publications.toLowerCase() ||
      !/^C[1-9]\d+-[a-z0-9]+$/i.test(path.basename(folder))) throw new Error('Invalid LCSC publication target');
  cp.execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'retarget-junction.ps1'),
    '-Junction', currentDirectory, '-Target', folder,
  ], { windowsHide: true, timeout: 15000 });
}

async function applyRegistration(status, file, { retire = '', count = -1, symbol = '', reload = false } = {}) {
  fs.rmSync(status, { force: true });
  atomicWrite(controlFile, '\uFEFF[Publish]\r\nStatus=' + status + '\r\nLibrary=' + file +
    '\r\nRetire=' + retire + '\r\nCount=' + count + '\r\nSymbol=' + symbol +
    '\r\nReload=' + Number(reload) + '\r\n');
  await requestAltium('ApplyWorkbenchLibrary', status, 20);
}

function refreshStable(statusFile, count, symbol = '', reload = false) {
  return applyRegistration(statusFile + '.stable', currentIntLib, { count, symbol, reload });
}

async function migrateRegistration(statusFile) {
  const old = registeredLibrary();
  if (old === currentIntLib) return;
  const originalDirectory = path.dirname(old);
  if (path.dirname(originalDirectory).toLowerCase() !== publications.toLowerCase()) {
    throw new Error('A published LCSC revision is needed to create the stable library link');
  }
  if (!fs.existsSync(currentDirectory)) fs.symlinkSync(originalDirectory, currentDirectory, 'junction');
  if (fs.realpathSync(currentDirectory).toLowerCase() !== originalDirectory.toLowerCase()) {
    throw new Error('The stable LCSC link already points at another revision');
  }
  try {
    await applyRegistration(statusFile + '.published', currentIntLib, { retire: old });
    atomicWrite(activeFile, JSON.stringify({ stable: true }) + '\n');
  } catch (error) {
    await applyRegistration(statusFile + '.restored', old, { retire: currentIntLib });
    throw error;
  }
  log('MIGRATED LCSC.IntLib to a fixed installed path');
}

async function update(jobPath, jobName, { verificationRoot, rebuildExisting = false } = {}) {
  const job = jobPath ? readJob(jobPath, verificationRoot) : null;
  const firstBuild = !fs.existsSync(activeFile) && !fs.existsSync(initialIntLib) && !fs.existsSync(projectFile);
  const intLib = firstBuild ? null : activeLibrary();
  const priorProject = firstBuild ? Buffer.from("[Design]\r\nVersion=1.0\r\nOpenOutputs=0\r\n\r\n[OutputGroup1]\r\n") : fs.readFileSync(projectFile);
  const prior = firstBuild ? null : fs.readFileSync(intLib);
  const previous = firstBuild ? new Map() : crossReferences(prior).components;
  const expected = job?.Symbol.toUpperCase();
  const alreadyPresent = previous.has(expected);
  const reimport = job?.Reimport === '1' && alreadyPresent;
  if (alreadyPresent && !rebuildExisting && !reimport) {
    log(`SKIP ${job.Code} is already in LCSC.IntLib`);
    return;
  }

  const originalText = priorProject.toString('latin1');
  const existing = projectSources(originalText);
  if (!firstBuild && existing.length === 0) throw new Error('Canonical project has no existing library sources');
  const consolidated = existing.length === 2 && consolidatedSources.every(file => existing.includes(file));
  if (!job && (firstBuild || consolidated)) return;
  if (reimport) {
    for (const dir of [path.join(__dirname, 'Generated'), path.join(__dirname, 'Generated', 'SharedFootprints')]) {
      fs.rmSync(path.join(dir, path.basename(job.SchLib)), { force: true });
    }
  }
  const source = job && (!alreadyPresent || reimport)
    ? standardSource(job, verificationRoot && path.join(verificationRoot, 'StandardPassives'))
    : null;
  const sources = [...existing];
  if (source) {
    sources.push(source);
    if (!existing.some(file => file.toLowerCase() === job.PcbLib.toLowerCase())) sources.push(job.PcbLib);
  }
  const nextProject = consolidated ? originalText : replaceSources(originalText, consolidatedSources);
  if (projectSources(nextProject).length !== 2) throw new Error('Could not set the two LCSC source libraries');
  const modified = file => fs.statSync(file, { bigint: true }).mtimeNs;
  const sourceTimes = sources.map(modified);

  const builds = path.join(library, '.intlib-builds');
  fs.mkdirSync(builds, { recursive: true });
  const code = job?.Code || [...previous.keys()][0]?.match(/__(C[1-9]\d+)$/i)?.[1];
  if (!code) throw new Error('Could not identify a component in the library being consolidated');
  const work = fs.mkdtempSync(path.join(builds, `${code}-`));
  const stagedProject = path.join(work, 'LCSC.LibPkg');
  const statusFile = path.join(work, 'compile.status');
  const [stagedSch, stagedPcb] = consolidatedSources.map(file => path.join(work, path.basename(file)));
  let schSources = sources.filter(file => /\.schlib$/i.test(file));
  if (reimport) {
    if (previous.size === 1) {
      schSources = [source];
    } else {
      const stripped = path.join(work, 'stripped.SchLib');
      removeSchematicComponent(consolidatedSources[0], stripped, job.Symbol);
      schSources = [stripped, source];
    }
  }
  const reuseFootprint = source && (job.StandardModel || (reimport ? previous.get(expected)?.models?.[0] : ''));
  schematicLibrary(schSources, stagedSch);
  pcbLibrary(sources.filter(file => /\.pcblib$/i.test(file)), stagedPcb, reuseFootprint);
  stageProject([stagedSch, stagedPcb], stagedProject);
  atomicWrite(controlFile, '\uFEFF[Compile]\r\nProject=' + stagedProject + '\r\nStatus=' + statusFile +
    (consolidated && !verificationRoot ? '\r\nCheckSourceEditors=1' : '') + '\r\n');
  log(`${reimport ? 'REIMPORT' : 'BUILD'} ${code} from LCSC.SchLib and LCSC.PcbLib`);
  await requestAltium('CompileWorkbenchLibrary', statusFile);

  const candidate = fs.readFileSync(path.join(work, 'Project Outputs for LCSC', 'LCSC.IntLib'));
  const { components, container } = crossReferences(candidate);
  const added = components.get(expected);
  if (job && (!added || added.models.length === 0)) throw new Error('Compiled result does not contain the requested symbol and PCB model');
  if (components.size !== previous.size + Number(Boolean(source) && !reimport)) throw new Error('Compiled result has an unexpected component count');
  if (job?.StandardModel && !added.models.includes(job.StandardModel)) {
    throw new Error(`Compiled footprint does not match ${job.StandardModel}`);
  }
  for (const [name, previousPart] of previous) {
    const current = components.get(name);
    if (!current || previousPart.models.some(model => !current.models.includes(model))) {
      throw new Error(`Compiled result would lose ${name} or one of its models`);
    }
  }
  if (source && source !== job.SchLib) {
    const compiledSymbol = CFB.find(container, added.symbolStream).content;
    const result = schematicPins(zlib.inflateSync(compiledSymbol.subarray(1)), expected);
    const sourceSymbol = schematicPins(source);
    const graphicTypes = info => info.graphics.map(record => Number(record.match(/^\|RECORD=(\d+)\|/i)?.[1]))
      .filter(type => [12, 13, 14].includes(type)).sort().join(',');
    if (result.pins.length !== 2 || result.pins.map(pin => pin.id).sort().join(',') !== '1,2' ||
        graphicTypes(result) !== graphicTypes(sourceSymbol)) {
      throw new Error('Compiled symbol does not match the standardized source');
    }
  }
  if (verificationRoot) {
    log(`VERIFIED ${job.Code}: ${components.size} components, ${source === job.SchLib ? 'original symbol' : 'standard symbol'}; installed library unchanged`);
    return;
  }
  if (sources.some((file, index) => modified(file) !== sourceTimes[index]) ||
      (!firstBuild && (activeLibrary() !== intLib || !fs.readFileSync(projectFile).equals(priorProject) || !fs.readFileSync(intLib).equals(prior)))) {
    throw new Error('LCSC library changed during compilation; existing files have been kept');
  }
  fs.writeFileSync(path.join(work, 'previous.LibPkg'), priorProject);
  const generation = path.basename(work);
  const nextDirectory = path.join(publications, generation);
  fs.mkdirSync(publications, { recursive: true });
  fs.mkdirSync(nextDirectory);
  const nextLib = path.join(nextDirectory, 'LCSC.IntLib');
  fs.writeFileSync(nextLib, candidate, { flag: 'wx' });
  const backups = consolidatedSources.map((file, index) => {
    if (!fs.existsSync(file)) return null;
    if (!consolidated) throw new Error('A consolidated library file already exists outside the library project');
    const copy = path.join(work, 'previous-' + index + path.extname(file));
    fs.copyFileSync(file, copy);
    return copy;
  });
  const changed = [];
  const writeSources = () => {
    for (const [index, staged] of [stagedSch, stagedPcb].entries()) {
      const file = consolidatedSources[index];
      const next = fs.readFileSync(staged);
      if (backups[index] && fs.readFileSync(backups[index]).equals(next)) continue;
      atomicWrite(file, next);
      changed.push(index);
    }
    if (!consolidated) atomicWrite(projectFile, Buffer.from(nextProject, 'latin1'));
  };
  const restoreSources = () => {
    for (const index of changed) {
      const file = consolidatedSources[index];
      if (backups[index]) atomicWrite(file, fs.readFileSync(backups[index]));
      else fs.unlinkSync(file);
    }
    if (!consolidated) {
      if (firstBuild) fs.rmSync(projectFile, { force: true });
      else atomicWrite(projectFile, priorProject);
    }
  };
  if (firstBuild) {
    fs.symlinkSync(nextDirectory, currentDirectory, 'junction');
    try {
      writeSources();
      atomicWrite(activeFile, JSON.stringify({ stable: true }) + '\n');
    } catch (error) {
      restoreSources();
      fs.rmdirSync(currentDirectory);
      throw error;
    }
    await refreshStable(statusFile, components.size, added.name);
    log(`PUBLISHED ${job.Code} as the first component [${jobName}]`);
    return;
  }
  await migrateRegistration(statusFile);
  let switched = false;
  try {
    writeSources();
    retarget(nextDirectory);
    switched = true;
    await refreshStable(statusFile, components.size, added?.name, reimport);
  } catch (error) {
    restoreSources();
    if (switched) {
      retarget(path.dirname(intLib));
      await refreshStable(statusFile, previous.size);
    }
    throw error;
  }
  log(`PUBLISHED ${code} (${components.size} components in two source libraries) [${jobName}]`);
  pruneRevisions();
}

function activeIndex() {
  if (!fs.existsSync(activeFile) && !fs.existsSync(initialIntLib) && !fs.existsSync(projectFile)) {
    return { file: currentIntLib, entries: {} };
  }
  const file = activeLibrary();
  const { components } = crossReferences(file);
  const entries = {};
  for (const { name, source, models } of components.values()) {
    const code = name.match(/__(C[1-9]\d+)$/i)?.[1] ||
      path.win32.basename(source).match(/^(C[1-9]\d+)_/i)?.[1];
    if (!code) continue;
    const key = code.toUpperCase();
    if (entries[key]) throw new Error(`Multiple installed symbols for ${key}`);
    entries[key] = { name, models };
  }
  return { file: registeredLibrary(), entries };
}

const MAX_MODEL_BYTES = 8_000_000;

function stepModels(pcbLibrary, footprintName) {
  const pcb = CFB.read(pcbLibrary, { type: 'file' });
  const aliases = CFB.find(pcb, '/SectionKeys')?.content;
  let section = footprintName;
  if (aliases?.length >= 4) {
    let offset = 4;
    const readName = () => {
      if (offset + 5 > aliases.length) throw new Error('Invalid PCB library section key.');
      const size = aliases.readUInt32LE(offset);
      const end = offset + 4 + size;
      if (!size || end > aliases.length) throw new Error('Invalid PCB library section key.');
      const name = aliases.toString('latin1', offset + 5, Math.min(end, offset + 5 + aliases[offset + 4]));
      offset = end;
      return name;
    };
    for (let index = 0; index < aliases.readUInt32LE(0); index++) {
      const name = readName(), alias = readName();
      if (name.toUpperCase() === footprintName.toUpperCase()) section = alias;
    }
  }
  const footprint = CFB.find(pcb, '/' + section + '/Data')?.content;
  if (!footprint) throw new Error('The named footprint is missing from its source PCB library.');
  const metadata = CFB.find(pcb, '/Library/Models/Data')?.content;
  if (!metadata?.length) return [];
  const bodies = footprint.toString('latin1').split('\0').filter(text => /\|MODELID=\{[\da-f-]+\}/i.test(text));
  const parameter = (text, key) => text.split('|').find(item => item.startsWith(key + '='))?.slice(key.length + 1) || '';
  const toMm = raw => (Number.parseFloat(raw) || 0) * 0.0254;
  let remaining = MAX_MODEL_BYTES;
  const models = [];
  for (let offset = 0, index = 0; offset + 4 <= metadata.length; index++) {
    const length = metadata.readUInt32LE(offset);
    offset += 4;
    if (!length || offset + length > metadata.length) throw new Error('Invalid PCB library model metadata.');
    const info = metadata.toString('latin1', offset, offset + length).replace(/\0+$/, '');
    offset += length;
    const related = bodies.filter(body => parameter(body, 'MODELID').toUpperCase() === parameter(info, 'ID').toUpperCase());
    if (!related.length) continue;
    const blob = CFB.find(pcb, '/Library/Models/' + index)?.content;
    let step;
    if (blob?.length) {
      step = blob.subarray(0, 13).toString('ascii') === 'ISO-10303-21;' ? blob :
        zlib.inflateSync(blob, { maxOutputLength: Math.max(1, remaining) });
    } else {
      const filename = parameter(info, 'NAME');
      if (!/\.st(?:e)?p$/i.test(filename)) continue;
      const linked = path.resolve(path.dirname(pcbLibrary), filename);
      if (!/^[A-Z]:\\/i.test(linked) || !fs.existsSync(linked) || fs.statSync(linked).size > remaining) continue;
      step = fs.readFileSync(linked);
    }
    if (!/^ISO-10303-21;/i.test(step.subarray(0, 25).toString('ascii').trimStart())) continue;
    for (const body of related) {
      remaining -= step.length;
      if (remaining < 0 || models.length >= 12) throw new Error('The 3D models exceed the preview size limit.');
      const rotation = ['X', 'Y', 'Z'].map(axis => Number(parameter(body, 'MODEL.3D.ROT' + axis)) || 0);
      const translation = ['MODEL.2D.X', 'MODEL.2D.Y', 'MODEL.3D.DZ'].map(key => toMm(parameter(body, key)));
      models.push({ format: 'step', data: step.toString('base64'), rotation, translation });
    }
  }
  return models;
}

function previewModel(code) {
  const { entries } = activeIndex();
  const part = entries[code];
  if (!part) throw new Error('The component is not in the Workbench library.');
  const { components } = crossReferences(activeLibrary());
  const record = components.get(part.name.toUpperCase());
  const sources = new Set(projectSources(fs.readFileSync(projectFile, 'latin1')).map(file => file.toLowerCase()));
  const models = [];
  for (const [name, filename] of record.modelSources) {
    const source = path.basename(filename).toLowerCase() === 'lcsc.pcblib' && sources.has(consolidatedSources[1].toLowerCase())
      ? consolidatedSources[1] : path.resolve(library, filename);
    if (!sources.has(source.toLowerCase()) || !fs.existsSync(source)) continue;
    models.push(...stepModels(source, name));
    if (models.length > 12 || models.reduce((total, model) => total + model.data.length, 0) > MAX_MODEL_BYTES * 1.34) {
      throw new Error('The 3D models exceed the preview size limit.');
    }
  }
  return models.length ? { source: 'Workbench PcbLib', models } : null;
}

async function syncSavedLibrary({ force = false } = {}) {
  if (!fs.existsSync(activeFile)) return false;
  const lock = acquireLock(lockFile);
  try {
    const previousFile = activeLibrary();
    const modifiedAt = filename => fs.statSync(filename, { bigint: true }).mtimeNs;
    const publishedAt = modifiedAt(previousFile);
    const projectTime = modifiedAt(projectFile);
    const project = fs.readFileSync(projectFile, 'latin1');
    const sources = projectSources(project);
    if (!sources.length || sources.some(file => !fs.existsSync(file))) {
      throw new Error('One or more Workbench library sources are missing.');
    }
    const sourceTimes = sources.map(modifiedAt);
    const newestSave = [projectTime, ...sourceTimes].reduce((latest, time) => time > latest ? time : latest);
    const outputTime = fs.existsSync(initialIntLib) ? modifiedAt(initialIntLib) : 0n;
    const manual = !force && outputTime > publishedAt && outputTime >= newestSave;
    if (!force && !manual && newestSave <= publishedAt) return false;

    const builds = path.join(library, '.intlib-builds');
    fs.mkdirSync(builds, { recursive: true });
    const code = path.basename(path.dirname(previousFile)).split('-', 1)[0];
    const work = fs.mkdtempSync(path.join(builds, code + '-'));
    const nextDirectory = path.join(publications, path.basename(work));
    const status = path.join(work, 'compile.status');
    const checkSources = () => {
      if (project !== fs.readFileSync(projectFile, 'latin1') || projectTime !== modifiedAt(projectFile) ||
          sources.some((file, index) => modifiedAt(file) !== sourceTimes[index]) || previousFile !== activeLibrary()) {
        throw new Error('Library sources changed during the build. Try Place again after saving.');
      }
    };
    let compiled = initialIntLib;
    if (!manual) {
      const snapshot = sources.map(source => path.join(work, path.basename(source)));
      for (const [index, copy] of snapshot.entries()) fs.copyFileSync(sources[index], copy, fs.constants.COPYFILE_EXCL);
      checkSources();
      const stage = path.join(work, 'LCSC.LibPkg');
      stageProject(snapshot, stage);
      atomicWrite(controlFile, '\uFEFF[Compile]\r\nProject=' + stage + '\r\nStatus=' + status + '\r\n');
      log('BUILD saved LCSC source libraries in the background');
      await requestAltium('CompileWorkbenchLibrary', status);
      compiled = path.join(work, 'Project Outputs for LCSC', 'LCSC.IntLib');
    }
    const prepared = fs.readFileSync(compiled);
    const prior = crossReferences(previousFile).components;
    const next = crossReferences(prepared).components;
    if (next.size !== prior.size || [...prior].some(([name, part]) => {
      const successor = next.get(name);
      return !successor || part.models.length !== successor.models.length ||
        part.models.some(model => !successor.models.includes(model));
    })) {
      throw new Error('The build does not match the installed part list and footprint links.');
    }
    checkSources();
    if (manual && outputTime !== modifiedAt(initialIntLib)) throw new Error('Altium is still writing the compiled library.');

    fs.mkdirSync(nextDirectory);
    const nextFile = path.join(nextDirectory, 'LCSC.IntLib');
    fs.writeFileSync(nextFile, prepared, { flag: 'wx' });
    checkSources();
    await migrateRegistration(status);
    let activated = false;
    try {
      retarget(nextDirectory);
      activated = true;
      await refreshStable(status, next.size, '', true);
    } catch (error) {
      if (activated) {
        retarget(path.dirname(previousFile));
        await refreshStable(status, prior.size, '', true);
      }
      throw error;
    }
    log('PUBLISHED ' + (manual ? 'Altium manual build' : 'saved library build') + ' with ' + next.size + ' components');
    pruneRevisions();
    return true;
  } finally {
    releaseLock(lock, lockFile);
  }
}

async function removePart(rawCode) {
  const code = String(rawCode || '').toUpperCase();
  if (!/^C[1-9]\d{2,10}$/.test(code)) throw new Error('Invalid LCSC code.');
  const lock = acquireLock(lockFile);
  try {
    const intLib = activeLibrary();
    const prior = fs.readFileSync(intLib);
    const previous = crossReferences(prior).components;
    const { entries } = activeIndex();
    const part = entries[code];
    if (!part) throw new Error(`${code} is not in LCSC.IntLib.`);
    const expected = part.name.toUpperCase();
    const existing = projectSources(fs.readFileSync(projectFile, 'latin1'));
    const consolidated = existing.length === 2 && consolidatedSources.every(file => existing.includes(file));
    if (!consolidated) throw new Error('LCSC.LibPkg must use consolidated source libraries before removing a part.');

    const builds = path.join(library, '.intlib-builds');
    fs.mkdirSync(builds, { recursive: true });
    const work = fs.mkdtempSync(path.join(builds, `${code}-`));
    const stagedProject = path.join(work, 'LCSC.LibPkg');
    const statusFile = path.join(work, 'compile.status');
    const [stagedSch, stagedPcb] = consolidatedSources.map(file => path.join(work, path.basename(file)));
    removeSchematicComponent(consolidatedSources[0], stagedSch, part.name);
    fs.copyFileSync(consolidatedSources[1], stagedPcb);
    stageProject([stagedSch, stagedPcb], stagedProject);

    atomicWrite(controlFile, '\uFEFF[Compile]\r\nProject=' + stagedProject + '\r\nStatus=' + statusFile + '\r\nCheckSourceEditors=1\r\n');
    log(`REMOVE ${code} (${part.name}) from LCSC.SchLib`);
    await requestAltium('CompileWorkbenchLibrary', statusFile);

    const candidate = fs.readFileSync(path.join(work, 'Project Outputs for LCSC', 'LCSC.IntLib'));
    const { components } = crossReferences(candidate);
    if (components.has(expected) || components.size !== previous.size - 1) {
      throw new Error('Compiled result does not match the expected remaining components.');
    }
    for (const [name, previousPart] of previous) {
      if (name === expected) continue;
      const current = components.get(name);
      if (!current || previousPart.models.some(model => !current.models.includes(model))) {
        throw new Error(`Compiled result would lose ${name} or one of its models`);
      }
    }

    const generation = path.basename(work);
    const nextDirectory = path.join(publications, generation);
    fs.mkdirSync(publications, { recursive: true });
    fs.mkdirSync(nextDirectory);
    fs.writeFileSync(path.join(nextDirectory, 'LCSC.IntLib'), candidate, { flag: 'wx' });

    const backupSch = path.join(work, 'previous-0.SchLib');
    fs.copyFileSync(consolidatedSources[0], backupSch);
    await migrateRegistration(statusFile);
    let switched = false;
    try {
      atomicWrite(consolidatedSources[0], fs.readFileSync(stagedSch));
      retarget(nextDirectory);
      switched = true;
      await refreshStable(statusFile, components.size, '', true);
    } catch (error) {
      atomicWrite(consolidatedSources[0], fs.readFileSync(backupSch));
      if (switched) {
        retarget(path.dirname(intLib));
        await refreshStable(statusFile, previous.size, '', true);
      }
      throw error;
    }
    log(`REMOVED ${code} (${components.size} components remaining)`);
    pruneRevisions();
  } finally {
    releaseLock(lock, lockFile);
  }
}

async function place(code) {
  await syncSavedLibrary();
  const { file, entries } = activeIndex();
  const part = entries[code];
  if (!part) throw new Error(`${code} is not in the current LCSC.IntLib`);
  const control = path.join(queue, 'place.control');
  const lockPath = path.join(queue, 'place.lock');
  const lock = acquireLock(lockPath);
  const status = path.join(queue, `place-${process.pid}.status`);
  try {
    atomicWrite(control, `\uFEFF[Place]\r\nLibrary=${file}\r\nSymbol=${part.name}\r\nStatus=${status}\r\n`);
    await deployRequest('PlaceWorkbenchPart');
    let interactive = 0;
    for (let tick = 0; tick < 48; tick++) {
      await pause(250);
      if (fs.existsSync(status)) {
        const result = fs.readFileSync(status, 'utf8').replace(/^\uFEFF/, '').trim();
        if (result === 'OK') return;
        throw new Error(result || 'Altium returned an empty placement result');
      }
      if (fs.existsSync(status + '.active') && ++interactive >= 4) return;
    }
    throw new Error('Altium did not respond to the placement request');
  } finally {
    fs.rmSync(control, { force: true });
    fs.rmSync(status, { force: true });
    fs.rmSync(status + '.active', { force: true });
    releaseLock(lock, lockPath);
  }
}

async function main() {
  if (process.argv[2] === '--consolidate') {
    const lock = acquireLock(lockFile);
    try {
      await update(null, 'consolidated library');
    } finally {
      releaseLock(lock, lockFile);
    }
    return;
  }
  if (process.argv[2] === '--migrate-registration') {
    const lock = acquireLock(lockFile);
    try {
      const work = fs.mkdtempSync(path.join(library, '.intlib-builds', 'registration-'));
      await migrateRegistration(path.join(work, 'compile.status'));
      await refreshStable(path.join(work, 'compile.status'), crossReferences(activeLibrary()).components.size);
    } finally {
      releaseLock(lock, lockFile);
    }
    if (!jobNames().length) return;
  }
  if (process.argv[2] === '--list-active') {
    console.log(JSON.stringify(activeIndex()));
    return;
  }
  if (process.argv[2] === '--preview-model') {
    console.log(JSON.stringify(previewModel(process.argv[3])));
    return;
  }
  if (['--sync-saved-library', '--publish-manual-build'].includes(process.argv[2])) {
    console.log(JSON.stringify({ published: await syncSavedLibrary({ force: process.argv[3] === '--force' }) }));
    return;
  }
  if (process.argv[2] === '--place') {
    await place(process.argv[3]);
    return;
  }
  if (process.argv[2] === '--remove') {
    await removePart(process.argv[3]);
    return;
  }
  if (process.argv[2] === '--rebuild-existing') {
    const name = process.argv[3];
    if (!/^[\da-f-]{36}\.ini\.done$/i.test(name)) throw new Error('A completed request is required');
    const lock = acquireLock(lockFile);
    try {
      await update(path.join(queue, name), 'rebuild-existing', { rebuildExisting: true });
    } finally {
      releaseLock(lock, lockFile);
    }
    if (!jobNames().length) return;
  }
  if (process.argv[2] === '--verify') {
    const verificationRoot = path.resolve(process.argv[3]);
    const buildRoot = path.join(library, '.intlib-builds') + path.sep;
    if (!verificationRoot.startsWith(buildRoot)) throw new Error('Verification input must be in the library build folder');
    const lock = acquireLock(lockFile);
    try {
      await update(path.join(verificationRoot, 'verification.ini'), 'verification', { verificationRoot });
    } finally {
      releaseLock(lock, lockFile);
    }
    if (!jobNames().length) return;
  }
  for (;;) {
    let lock;
    try {
      lock = acquireLock(lockFile);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // The active worker drains all queued requests before releasing the lock.
      return;
    }
    try {
      for (let names = jobNames(); names.length; names = jobNames()) {
        for (const name of names) {
          const file = path.join(queue, name);
          try {
            await update(file, name);
            fs.renameSync(file, `${file}.done`);
          } catch (error) {
            log(`FAILED ${name}: ${error.message}`);
            fs.renameSync(file, `${file}.failed`);
          }
        }
      }
    } finally {
      releaseLock(lock, lockFile);
    }
    if (!jobNames().length) return;
  }
}

if (require.main === module) {
  main().catch(error => {
    log(`WORKER FAILED: ${error.message}`);
    console.error(error.message);
    process.exitCode = 1;
  });
} else {
  module.exports = { acquireLock, releaseLock, isProcessAlive };
}
