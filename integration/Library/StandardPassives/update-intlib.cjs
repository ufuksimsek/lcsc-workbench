const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const zlib = require('node:zlib');
const CFB = require('cfb');
const { schematicLibrary, pcbLibrary, removeSchematicComponent, extractSingleFootprint } = require('./merge-libraries.cjs');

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

function touchPublished(file, sourceFiles = []) {
  let latestMs = Date.now();
  for (const src of sourceFiles) {
    try {
      const ms = fs.statSync(src).mtimeMs;
      if (ms > latestMs) latestMs = ms;
    } catch {
      // Ignore missing optional source files.
    }
  }
  const stamp = new Date(latestMs + 10);
  fs.utimesSync(file, stamp, stamp);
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
    'if (-not (Get-Process -Name X2 -ErrorAction SilentlyContinue)) { throw "Altium Designer is not running." }',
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
    const modelStreams = new Map();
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
          modelStreams.set(modelName, stream);
        }
      }
    }
    const key = name.toUpperCase();
    if (result.has(key) || !CFB.find(container, symbolStream)) throw new Error(`Ambiguous or missing symbol ${name}`);
    result.set(key, { name, source, models, modelSources, modelStreams, symbolStream });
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
      const flag = record[flagOffset];
      const pinLen = record.readInt16LE(flagOffset + 1);
      const x = record.readInt16LE(flagOffset + 3);
      const y = record.readInt16LE(flagOffset + 5);
      const dir = flag & 3;
      const hotX = dir === 0 ? x + pinLen : dir === 2 ? x - pinLen : x;
      const hotY = dir === 1 ? y + pinLen : dir === 3 ? y - pinLen : y;
      const nameOffset = flagOffset + 11;
      const pinName = record.subarray(nameOffset + 1, nameOffset + 1 + record[nameOffset]).toString('latin1');
      const idStart = nameOffset + 1 + record[nameOffset];
      const id = record.subarray(idStart + 1, idStart + 1 + record[idStart]).toString('latin1');
      pins.push({ pinName, id, x, y, hotX, hotY, pinLen, dir });
    } else {
      graphics.push(record.toString('latin1'));
    }
    at = end;
  }
  return { pins, graphics };
}

function detectPolarizedPositivePin(pins, graphics) {
  if (pins.length !== 2) return null;
  const [pA, pB] = pins;
  if (!['1', '2'].includes(pA.id) || !['1', '2'].includes(pB.id) || pA.id === pB.id) return null;

  const posRe = /^(\+|\+ve|pos|positive|anode)$/i;
  const negRe = /^(-|-ve|neg|negative|cathode)$/i;
  const posNamed = pins.filter(pin => posRe.test(pin.pinName.trim()));
  if (posNamed.length === 1) return posNamed[0].id;
  const negNamed = pins.filter(pin => negRe.test(pin.pinName.trim()));
  if (negNamed.length === 1) return negNamed[0].id === pA.id ? pB.id : pA.id;

  const dx = pA.hotX - pB.hotX, dy = pA.hotY - pB.hotY;
  const span = Math.hypot(dx, dy);
  if (span < 1) return null;
  const ux = dx / span, uy = dy / span;
  const mx = (pA.hotX + pB.hotX) / 2, my = (pA.hotY + pB.hotY) / 2;
  const sidePin = (px, py) => {
    const proj = (px - mx) * ux + (py - my) * uy;
    if (Math.abs(proj) < 0.5) return null;
    return proj > 0 ? pA.id : pB.id;
  };

  const numField = (fields, key) => {
    const val = fields.get(key.toUpperCase());
    const frac = fields.get((key + '_FRAC').toUpperCase());
    if (val === undefined && frac === undefined) return 0;
    return (Number(val) || 0) + (Number(frac) || 0) / 100000;
  };

  const shortSegs = [];
  const negVotes = new Set();

  for (const raw of graphics) {
    const fields = new Map();
    for (const part of raw.replace(/\0+$/, '').split('|')) {
      const eq = part.indexOf('=');
      if (eq > 0) fields.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1));
    }
    const rec = Number(fields.get('RECORD'));
    if (rec === 12) {
      const ax = numField(fields, 'LOCATION.X'), ay = numField(fields, 'LOCATION.Y');
      const side = sidePin(ax, ay);
      if (side) negVotes.add(side);
    } else if (rec === 6) {
      const count = Number(fields.get('LOCATIONCOUNT')) || 0;
      if (count >= 3) {
        let sx = 0, sy = 0;
        for (let i = 1; i <= count; i++) {
          sx += numField(fields, `X${i}`);
          sy += numField(fields, `Y${i}`);
        }
        const side = sidePin(sx / count, sy / count);
        if (side) negVotes.add(side);
      } else if (count === 2) {
        const x1 = numField(fields, 'X1'), y1 = numField(fields, 'Y1');
        const x2 = numField(fields, 'X2'), y2 = numField(fields, 'Y2');
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len >= 1.5 && len <= 7) {
          shortSegs.push({ cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, horiz: Math.abs(y2 - y1) < 0.6, vert: Math.abs(x2 - x1) < 0.6 });
        }
      }
    } else if (rec === 13) {
      const x1 = numField(fields, 'LOCATION.X'), y1 = numField(fields, 'LOCATION.Y');
      const x2 = numField(fields, 'CORNER.X'), y2 = numField(fields, 'CORNER.Y');
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len >= 1.5 && len <= 7) {
        shortSegs.push({ cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, horiz: Math.abs(y2 - y1) < 0.6, vert: Math.abs(x2 - x1) < 0.6 });
      }
    } else if (rec === 14) {
      const x1 = numField(fields, 'LOCATION.X'), y1 = numField(fields, 'LOCATION.Y');
      const x2 = numField(fields, 'CORNER.X'), y2 = numField(fields, 'CORNER.Y');
      const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
      if (Math.max(w, h) >= 1.5 && Math.max(w, h) <= 7 && Math.min(w, h) <= 1.2) {
        shortSegs.push({ cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, horiz: w > h, vert: h > w });
      }
    }
  }

  const plusVotes = new Set();
  for (let i = 0; i < shortSegs.length; i++) {
    for (let j = i + 1; j < shortSegs.length; j++) {
      const a = shortSegs[i], b = shortSegs[j];
      if (!((a.horiz && b.vert) || (a.vert && b.horiz))) continue;
      if (Math.hypot(a.cx - b.cx, a.cy - b.cy) <= 1.2) {
        const side = sidePin((a.cx + b.cx) / 2, (a.cy + b.cy) / 2);
        if (side) plusVotes.add(side);
      }
    }
  }

  const plusPin = plusVotes.size === 1 ? [...plusVotes][0] : null;
  const oppOfNeg = negVotes.size === 1 ? ([...negVotes][0] === pA.id ? pB.id : pA.id) : null;
  if (plusPin && oppOfNeg && plusPin !== oppOfNeg) return null;
  return plusPin || oppOfNeg;
}

function standardSource(job, folder = path.join(__dirname, 'Generated')) {
  const category = job.Category;
  if (!['Resistors', 'Capacitors', 'Inductors', 'FerriteBeads'].includes(category)) return job.SchLib;
  if (job.PartCount !== '1' || /\b(array|network|potentiometer|trimmer|choke|transformer|coupled)\b/i.test(job.Description)) {
    if (job.StandardModel) throw new Error('The standard two-pad model cannot be used for this symbol');
    return job.SchLib;
  }
  const { pins, graphics } = schematicPins(job.SchLib);
  if (pins.length !== 2) {
    if (job.StandardModel) throw new Error('The standard model requires exactly two pins');
    return job.SchLib;
  }
  let profile = category === 'Resistors' ? 'resistor'
    : category === 'Inductors' ? 'inductor'
    : category === 'FerriteBeads' ? 'ferrite'
    : 'capacitor';
  let positivePin = null;
  const capacitorData = `${job.Description}\n${graphics.filter(record => /\|NAME=(Type|Category)\|/i.test(record)).join('\n')}`;
  const nonPolar = /\b(non[- ]?polar(?:ized)?|bipolar|bi[- ]polar)\b/i.test(capacitorData);
  const typicalPolar = /electrolytic|tantalum|supercapacitor|electric double layer|(?:^|\W)polarized(?:\W|$)/i.test(capacitorData);
  if (category === 'Capacitors') {
    const detectedPos = detectPolarizedPositivePin(pins, graphics);
    if ((typicalPolar && !nonPolar) || (detectedPos && !nonPolar && /^(\+|\+ve|pos|positive|anode)$/i.test(pins.find(p => p.id === detectedPos)?.pinName?.trim() || ''))) {
      if (!detectedPos) {
        // Polarity could not be unambiguously verified from source symbol: preserve original safely.
        return job.SchLib;
      }
      profile = 'polarized';
      positivePin = detectedPos;
    }
  }

  const rawStyle = (job.ResistorStyle || 'iec').toLowerCase();
  const resistorStyle = ['iec', 'ieee', 'lcsc'].includes(rawStyle) ? rawStyle : 'iec';
  if (resistorStyle === 'lcsc' && !job.StandardModel) return job.SchLib;
  const passiveSpan = String(job.PassiveSpan || '300') === '400' ? '400' : '300';
  const passiveValue = (job.DisplayValue || '').trim();
  const customDesignator = (job.Designator || '').trim();
  const styleTag = resistorStyle === 'lcsc' ? 'lcsc' : (profile === 'resistor' ? `${resistorStyle}-${passiveSpan}` : `${passiveSpan}`);

  if (job.StandardModel) folder = path.join(folder, 'SharedFootprints');
  fs.mkdirSync(folder, { recursive: true });
  const base = path.basename(job.SchLib, '.SchLib');
  const output = path.join(folder, `${base}__${styleTag}.SchLib`);
  if (fs.existsSync(output)) fs.rmSync(output, { force: true });
  const args = [path.join(__dirname, 'standardize-passive.cjs'), profile, job.SchLib, job.PcbLib, output];
  if (profile === 'polarized') args.push(positivePin);
  try {
    cp.execFileSync(process.execPath, args, {
      stdio: 'pipe', windowsHide: true, timeout: 10000,
      env: {
        ...process.env,
        LCSC_STANDARD_MODEL: job.StandardModel || '',
        LCSC_RESISTOR_STYLE: resistorStyle,
        LCSC_PASSIVE_SPAN: passiveSpan,
        LCSC_PASSIVE_VALUE: passiveValue,
        LCSC_CUSTOM_DESIGNATOR: customDesignator,
      },
    });
  } catch (error) {
    const stderr = error.stderr?.toString() || '';
    if (!job.StandardModel) {
      // Non-standard footprint passive (e.g. unusual pin naming): fall back cleanly instead of failing import.
      log(`WARN standardizing ${job.Code}: ${stderr.match(/^Error: (.+)$/m)?.[1] || error.message}; keeping source symbol`);
      return job.SchLib;
    }
    throw new Error(stderr.match(/^Error: (.+)$/m)?.[1] || error.message);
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
    const deadline = Date.now() + timeout * 1000;
    while (Date.now() < deadline) {
      await pause(50);
      if (!fs.existsSync(statusFile)) continue;
      const result = fs.readFileSync(statusFile, 'utf8').replace(/^\uFEFF/, '').trim();
      if (result === 'OK' || result.startsWith('OK|')) return result;
      throw new Error(result || 'Altium returned an empty result for ' + procedure);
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
  const pyHelper = path.join(__dirname, 'retarget-junction.py');
  const python = process.env.LCSC_WORKBENCH_PYTHON || 'python.exe';
  if (fs.existsSync(pyHelper)) {
    try {
      cp.execFileSync(python, [pyHelper, currentDirectory, folder], { windowsHide: true, timeout: 5000 });
      return;
    } catch {
      // Fall back to PowerShell helper if Python is unavailable on PATH.
    }
  }
  cp.execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'retarget-junction.ps1'),
    '-Junction', currentDirectory, '-Target', folder,
  ], { windowsHide: true, timeout: 15000 });
}

function readDesignatorFromSchLib(schSource, symbolName) {
  const sch = CFB.read(schSource, { type: Buffer.isBuffer(schSource) ? 'buffer' : 'file' });
  const target = String(symbolName || '').toUpperCase();
  const data = sch.FileIndex.find(item => {
    if (item.name !== 'Data' || !item.content?.length) return false;
    if (!target) return true;
    const buf = Buffer.from(item.content);
    const firstLen = buf.readUInt32LE(0) & 0xffffff;
    const first = buf.subarray(4, 4 + firstLen).toString('latin1');
    return first.match(/\|LIBREFERENCE=([^|\x00]+)/i)?.[1]?.toUpperCase() === target;
  })?.content;
  if (!data) return '';
  const buf = Buffer.from(data);
  for (let at = 0; at + 4 <= buf.length;) {
    const sz = buf.readUInt32LE(at);
    const len = sz & 0xffffff;
    const end = at + 4 + len;
    if (end > buf.length || len === 0) break;
    if ((sz >>> 24) === 0) {
      const rec = buf.subarray(at + 4, end).toString('latin1');
      if (/\|RECORD=34\|/i.test(rec)) {
        const text = rec.match(/\|TEXT=([^|\x00]+)/i)?.[1]?.trim();
        if (text) return text;
      }
    }
    at = end;
  }
  return '';
}

function readSymbolDesignator(intLibContainer, symbolStream, symbolName) {
  try {
    const schLibPath = consolidatedSources[0];
    if (fs.existsSync(schLibPath)) {
      const found = readDesignatorFromSchLib(schLibPath, symbolName);
      if (found) return found;
    }
  } catch {}
  try {
    const entry = symbolStream ? CFB.find(intLibContainer, symbolStream) : null;
    if (!entry?.content?.length) return '';
    let raw = Buffer.from(entry.content);
    if (raw.length > 2 && raw[0] === 0x02 && raw[1] === 0x78) {
      raw = require('zlib').inflateSync(raw.subarray(1));
    }
    return readDesignatorFromSchLib(raw, symbolName);
  } catch {}
  return '';
}

function prepareFastFootprintLib(symbolName, libraryFile = null) {
  try {
    const intLibPath = libraryFile || activeLibrary();
    const pcbLibPath = consolidatedSources[1];
    if (!fs.existsSync(intLibPath) || !fs.existsSync(pcbLibPath)) return { footprint: '', fastPcbLib: '', designator: '' };
    const { components, container } = crossReferences(intLibPath);
    const rec = components.get(String(symbolName || '').toUpperCase());
    const footprint = rec?.models?.[0] || '';
    const designator = rec ? readSymbolDesignator(container, rec.symbolStream, rec.name) : '';
    if (!footprint) return { footprint: '', fastPcbLib: '', designator };
    const outPath = path.join(queue, 'last-place.PcbLib');
    extractSingleFootprint(pcbLibPath, footprint, outPath);
    return { footprint, fastPcbLib: outPath, designator };
  } catch {
    return { footprint: '', fastPcbLib: '', designator: '' };
  }
}

async function applyRegistration(status, file, { retire = '', count = -1, symbol = '', reload = false, place = false } = {}) {
  fs.rmSync(status, { force: true });
  const fast = place && symbol ? prepareFastFootprintLib(symbol, file) : { footprint: '', fastPcbLib: '', designator: '' };
  atomicWrite(controlFile, '\uFEFF[Publish]\r\nStatus=' + status + '\r\nLibrary=' + file +
    '\r\nRetire=' + retire + '\r\nCount=' + count + '\r\nSymbol=' + symbol +
    '\r\nFootprint=' + fast.footprint + '\r\nFastPcbLib=' + fast.fastPcbLib +
    '\r\nDesignator=' + fast.designator +
    '\r\nReload=' + Number(reload) + '\r\nPlace=' + Number(place) + '\r\n');
  return await requestAltium('ApplyWorkbenchLibrary', status, 20);
}

function refreshStable(statusFile, count, symbol = '', reload = false, place = false) {
  return applyRegistration(statusFile + '.stable', currentIntLib, { count, symbol, reload, place });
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
  if (reimport && !consolidated) {
    log('AUTO-CONSOLIDATE legacy LCSC.LibPkg before re-importing ' + job.Code);
    await update(null, 'consolidated library');
    return update(requestFile, label, options);
  }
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
  if (reimport && !consolidated) {
    log('AUTO-CONSOLIDATE legacy LCSC.LibPkg before re-importing ' + job.Code);
    await update(null, 'consolidated library');
    return update(requestFile, label, options);
  }
  if (reimport) {
    if (previous.size === 1) {
      schSources = [source];
    } else {
      const stripped = path.join(work, 'stripped.SchLib');
      removeSchematicComponent(consolidatedSources[0], stripped, job.Symbol);
      schSources = [stripped, source];
    }
  }
  const reuseFootprint = source && (job.StandardModel || '');
  schematicLibrary(schSources, stagedSch);
  pcbLibrary(
    sources.filter(file => /\.pcblib$/i.test(file)),
    stagedPcb,
    reuseFootprint,
    { replaceExisting: Boolean(reimport && !job?.StandardModel) }
  );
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
  const placeAfter = job?.PlaceAfterAdd === '1';
  if (firstBuild) {
    fs.symlinkSync(nextDirectory, currentDirectory, 'junction');
    try {
      writeSources();
      touchPublished(path.join(nextDirectory, 'LCSC.IntLib'), [projectFile, ...consolidatedSources]);
      atomicWrite(activeFile, JSON.stringify({ stable: true }) + '\n');
    } catch (error) {
      restoreSources();
      fs.rmdirSync(currentDirectory);
      throw error;
    }
    const applyResult = await refreshStable(statusFile, components.size, added.name, false, placeAfter);
    log(`PUBLISHED ${job.Code} as the first component [${jobName}]`);
    return placementOutcome(applyResult);
  }
  await migrateRegistration(statusFile);
  let switched = false;
  let applyResult = 'OK';
  try {
    writeSources();
    touchPublished(path.join(nextDirectory, 'LCSC.IntLib'), [projectFile, ...consolidatedSources]);
    retarget(nextDirectory);
    switched = true;
    applyResult = await refreshStable(statusFile, components.size, added?.name, reimport, placeAfter);
  } catch (error) {
    restoreSources();
    if (intLib && fs.existsSync(intLib)) {
      touchPublished(intLib, [projectFile, ...consolidatedSources]);
    }
    if (switched) {
      retarget(path.dirname(intLib));
      await refreshStable(statusFile, previous.size);
    }
    throw error;
  }
  log(`PUBLISHED ${code} (${components.size} components in two source libraries) [${jobName}]`);
  pruneRevisions();
  return placementOutcome(applyResult);
}

function placementOutcome(applyResult) {
  if (typeof applyResult !== 'string' || !applyResult.startsWith('OK|')) return null;
  const tag = applyResult.slice(3);
  if (tag === 'PLACED') return { placementStatus: 'PLACED' };
  if (tag.startsWith('PLACE_ERR:')) return { placementStatus: tag };
  return null;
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

const ALTIUM_UNIT_MM = 0.0254 / 10000;

function resolveFootprintBuffer(pcb, footprintName) {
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
  return Buffer.isBuffer(footprint) ? footprint : Buffer.from(footprint);
}

function parseAltiumFootprint(buf) {
  const round = value => Math.round(value * 10000) / 10000;
  const pads = [], holes = [], tracks = [], arcs = [];
  if (!buf || buf.length < 6) return null;
  let off = 0;
  const nameLen = buf.readUInt32LE(off);
  off += 4 + nameLen;
  if (off > buf.length) return null;

  const padLayer = id => (id === 1 ? 'top' : id === 32 ? 'bottom' : id === 74 ? 'multi' : null);
  const lineLayer = id => (id === 33 ? 'topSilk' : id === 34 ? 'bottomSilk' : id === 57 ? 'fab' : null);

  while (off < buf.length) {
    const recType = buf[off++];
    if (recType === 2) {
      const subs = [];
      for (let s = 0; s < 6; s++) {
        if (off + 4 > buf.length) return null;
        const len = buf.readUInt32LE(off);
        off += 4;
        if (off + len > buf.length) return null;
        subs.push(buf.subarray(off, off + len));
        off += len;
      }
      const sub4 = subs[4], sub5 = subs[5];
      if (sub4.length < 61) continue;
      const layer = padLayer(sub4[0]);
      if (!layer) continue;
      const x = sub4.readInt32LE(13) * ALTIUM_UNIT_MM;
      const y = sub4.readInt32LE(17) * ALTIUM_UNIT_MM;
      const w = Math.abs(sub4.readInt32LE(21)) * ALTIUM_UNIT_MM;
      const h = Math.abs(sub4.readInt32LE(25)) * ALTIUM_UNIT_MM;
      const hole = Math.abs(sub4.readInt32LE(45)) * ALTIUM_UNIT_MM;
      const rawShape = sub4[49];
      const rot = sub4.readDoubleLE(52);
      const plated = sub4[60] !== 0;
      if (hole > 0.05 && !plated && w <= hole + 0.02 && h <= hole + 0.02) {
        holes.push({ x: round(x), y: round(y), d: round(hole) });
        continue;
      }
      let shape = rawShape === 2 ? 'rect' : rawShape === 9 ? 'roundrect' : 'oval';
      let radius = 0;
      if (sub5.length >= 596 && sub5[532] === 9) {
        shape = 'roundrect';
        const pct = Math.max(0, Math.min(100, sub5[564]));
        radius = Math.min(w, h) * 0.5 * (pct / 100);
      } else if (shape === 'oval' && Math.abs(w - h) < 0.005) {
        shape = 'ellipse';
      }
      const rawNum = subs[0].length >= 2 ? subs[0].subarray(1, 1 + subs[0][0]).toString('latin1').trim() : '';
      const pad = {
        shape,
        x: round(x),
        y: round(y),
        w: round(w),
        h: round(h),
        rot: Number.isFinite(rot) ? Math.round(rot * 100) / 100 : 0,
        layer,
        hole: round(hole),
        plated,
        num: rawNum,
      };
      if (radius > 0.005) pad.radius = round(radius);
      if (sub4.length >= 105 && sub4[100] === 2) {
        const slot = Math.abs(sub4.readInt32LE(101)) * ALTIUM_UNIT_MM;
        if (slot > hole + 0.01) pad.slot = round(slot);
      }
      if (w > 0 && h > 0) pads.push(pad);
    } else if (recType === 4) {
      if (off + 4 > buf.length) return null;
      const len = buf.readUInt32LE(off);
      off += 4;
      if (off + len > buf.length) return null;
      const b = buf.subarray(off, off + len);
      off += len;
      if (b.length < 33) continue;
      const layer = lineLayer(b[0]);
      if (!layer) continue;
      const x1 = b.readInt32LE(13) * ALTIUM_UNIT_MM;
      const y1 = b.readInt32LE(17) * ALTIUM_UNIT_MM;
      const x2 = b.readInt32LE(21) * ALTIUM_UNIT_MM;
      const y2 = b.readInt32LE(25) * ALTIUM_UNIT_MM;
      const w = Math.max(0.08, Math.abs(b.readInt32LE(29)) * ALTIUM_UNIT_MM);
      tracks.push({ layer, w: round(w), points: [[round(x1), round(y1)], [round(x2), round(y2)]] });
    } else if (recType === 1) {
      if (off + 4 > buf.length) return null;
      const len = buf.readUInt32LE(off);
      off += 4;
      if (off + len > buf.length) return null;
      const b = buf.subarray(off, off + len);
      off += len;
      if (b.length < 45) continue;
      const layer = lineLayer(b[0]);
      if (!layer) continue;
      const x = b.readInt32LE(13) * ALTIUM_UNIT_MM;
      const y = b.readInt32LE(17) * ALTIUM_UNIT_MM;
      const r = Math.abs(b.readInt32LE(21)) * ALTIUM_UNIT_MM;
      const start = b.readDoubleLE(25);
      const end = b.readDoubleLE(33);
      const w = Math.max(0.08, Math.abs(b.readInt32LE(41)) * ALTIUM_UNIT_MM);
      if (r > 0.01 && Number.isFinite(start) && Number.isFinite(end)) {
        arcs.push({ layer, w: round(w), x: round(x), y: round(y), r: round(r), start: round(start), end: round(end) });
      }
    } else if (recType === 5) {
      for (let s = 0; s < 2; s++) {
        if (off + 4 > buf.length) return null;
        const len = buf.readUInt32LE(off);
        off += 4 + len;
      }
    } else if (recType === 6) {
      if (off + 4 > buf.length) return null;
      const len = buf.readUInt32LE(off);
      off += 4;
      if (off + len > buf.length) return null;
      const b = buf.subarray(off, off + len);
      off += len;
      if (b.length >= 37) {
        const layer = padLayer(b[0]);
        if (layer) {
          const x1 = b.readInt32LE(13) * ALTIUM_UNIT_MM;
          const y1 = b.readInt32LE(17) * ALTIUM_UNIT_MM;
          const x2 = b.readInt32LE(21) * ALTIUM_UNIT_MM;
          const y2 = b.readInt32LE(25) * ALTIUM_UNIT_MM;
          const rot = b.readDoubleLE(29);
          const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
          if (w > 0 && h > 0) {
            pads.push({
              shape: 'rect',
              x: round((x1 + x2) / 2),
              y: round((y1 + y2) / 2),
              w: round(w),
              h: round(h),
              rot: Number.isFinite(rot) ? Math.round(rot * 100) / 100 : 0,
              layer,
              hole: 0,
              plated: true,
            });
          }
        }
      }
    } else {
      if (off + 4 > buf.length) return null;
      const len = buf.readUInt32LE(off);
      off += 4 + len;
    }
  }

  const hasSilk = tracks.some(t => t.layer === 'topSilk') || arcs.some(a => a.layer === 'topSilk');
  const finalTracks = hasSilk ? tracks.filter(t => t.layer !== 'fab') : tracks;
  const finalArcs = hasSilk ? arcs.filter(a => a.layer !== 'fab') : arcs;
  if (!pads.length && !holes.length && !finalTracks.length && !finalArcs.length) return null;
  return { pads, holes, tracks: finalTracks, arcs: finalArcs };
}

function stepModels(pcbLibrary, footprintName, linkedDir = null) {
  const pcb = CFB.read(pcbLibrary, { type: Buffer.isBuffer(pcbLibrary) ? 'buffer' : 'file' });
  const footprint = resolveFootprintBuffer(pcb, footprintName);
  const metadata = CFB.find(pcb, '/Library/Models/Data')?.content;
  if (!metadata?.length) return { models: [], footprint: null };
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
      const baseDir = linkedDir || (typeof pcbLibrary === 'string' ? path.dirname(pcbLibrary) : null);
      if (!baseDir || !/\.st(?:e)?p$/i.test(filename)) continue;
      const linked = path.resolve(baseDir, filename);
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
  let geometry = null;
  try {
    geometry = parseAltiumFootprint(footprint);
  } catch {
    geometry = null;
  }
  return { models, footprint: geometry };
}

function previewModel(code) {
  const { entries } = activeIndex();
  const part = entries[code];
  if (!part) throw new Error('The component is not in the Workbench library.');
  const { components, container } = crossReferences(activeLibrary());
  const record = components.get(part.name.toUpperCase());
  if (!record) return null;
  const projectList = fs.existsSync(projectFile) ? projectSources(fs.readFileSync(projectFile, 'latin1')) : [];
  const sources = new Set(projectList.map(file => file.toLowerCase()));
  const sourcesByBase = new Map(projectList.map(file => [path.basename(file).toLowerCase(), file]));
  const models = [];
  let footprint = null;
  for (const [name, filename] of record.modelSources) {
    let source = null;
    const base = path.basename(filename).toLowerCase();
    if (base === 'lcsc.pcblib' && sources.has(consolidatedSources[1].toLowerCase())) {
      source = consolidatedSources[1];
    } else {
      const candidate = path.resolve(library, filename);
      if (sources.has(candidate.toLowerCase()) && fs.existsSync(candidate)) source = candidate;
      else if (sourcesByBase.has(base) && fs.existsSync(sourcesByBase.get(base))) source = sourcesByBase.get(base);
    }

    let extracted = null;
    const streamPath = record.modelStreams?.get(name);
    const embedded = streamPath ? CFB.find(container, streamPath)?.content : null;
    if (embedded?.length >= 2 && (embedded[0] === 0 || embedded[0] === 2)) {
      const rawBuf = Buffer.isBuffer(embedded) ? embedded : Buffer.from(embedded);
      const pcbBuf = rawBuf[0] === 2 ? zlib.inflateSync(rawBuf.subarray(1)) : rawBuf.subarray(1);
      extracted = stepModels(pcbBuf, name, source ? path.dirname(source) : null);
    } else if (source) {
      extracted = stepModels(source, name);
    }
    if (!extracted) continue;
    models.push(...extracted.models);
    if (!footprint && extracted.footprint) footprint = extracted.footprint;
    if (models.length > 12 || models.reduce((total, model) => total + model.data.length, 0) > MAX_MODEL_BYTES * 1.34) {
      throw new Error('The 3D models exceed the preview size limit.');
    }
  }
  if (!models.length) return null;
  return footprint ? { source: 'Workbench PcbLib', models, footprint } : { source: 'Workbench PcbLib', models };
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
    let intLib = activeLibrary();
    let prior = fs.readFileSync(intLib);
    let previous = crossReferences(prior).components;
    const { entries } = activeIndex();
    const part = entries[code];
    if (!part) throw new Error(`${code} is not in LCSC.IntLib.`);
    const expected = part.name.toUpperCase();
    let existing = projectSources(fs.readFileSync(projectFile, 'latin1'));
    let consolidated = existing.length === 2 && consolidatedSources.every(file => existing.includes(file));
    if (!consolidated) {
      log(`AUTO-CONSOLIDATE legacy LCSC.LibPkg before removing ${code}`);
      await update(null, 'consolidated library');
      intLib = activeLibrary();
      prior = fs.readFileSync(intLib);
      previous = crossReferences(prior).components;
      existing = projectSources(fs.readFileSync(projectFile, 'latin1'));
      consolidated = existing.length === 2 && consolidatedSources.every(file => existing.includes(file));
      if (!consolidated) throw new Error('Could not consolidate LCSC.LibPkg before removing the part.');
    }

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
      touchPublished(path.join(nextDirectory, 'LCSC.IntLib'), [projectFile, ...consolidatedSources]);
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
  const fast = prepareFastFootprintLib(part.name, file);
  try {
    atomicWrite(control, `\uFEFF[Place]\r\nLibrary=${file}\r\nSymbol=${part.name}\r\nFootprint=${fast.footprint}\r\nFastPcbLib=${fast.fastPcbLib}\r\nDesignator=${fast.designator}\r\nStatus=${status}\r\n`);
    await deployRequest('PlaceWorkbenchPart');
    let interactive = 0;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await pause(50);
      if (fs.existsSync(status)) {
        const result = fs.readFileSync(status, 'utf8').replace(/^\uFEFF/, '').trim();
        if (result === 'OK') return;
        throw new Error(result || 'Altium returned an empty placement result');
      }
      if (fs.existsSync(status + '.active') && ++interactive >= 3) return;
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
            const outcome = await update(file, name);
            if (outcome?.placementStatus) {
              fs.appendFileSync(file, `\nPlacementStatus=${outcome.placementStatus}\n`);
            }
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
