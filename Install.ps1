[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [string]$AltiumExe,
    [string]$ExtensionsDir,
    [string]$PythonExe,
    [string]$NpnpPath,
    [string]$FootprintsPath,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'LCSCWorkbench\Beta')
)
$ErrorActionPreference = 'Stop'
$extensionId = 'LCSCWorkbenchPanel'
$extensionGuid = '7AFCA08D-1C4C-4369-9DAF-79519D5C47C6'
$payload = Join-Path $PSScriptRoot 'extension'

function Resolve-File([string]$File) {
    $item = Get-Item -LiteralPath $File
    if ($item.PSIsContainer) { throw "Expected a file: $File" }
    return $item.FullName
}

if ($Install -and $Uninstall) { throw 'Use either -Install or -Uninstall.' }
if (!$AltiumExe) {
    $AltiumExe = Join-Path $env:ProgramFiles 'Altium\AD26\X2.exe'
}
$AltiumExe = Resolve-File $AltiumExe
$version = (Get-Item -LiteralPath $AltiumExe).VersionInfo.ProductVersion
if ($version -notmatch '^26\.2(\.|$)') { throw "This beta targets Altium Designer 26.2. Found $version." }
if (!$ExtensionsDir) {
    $profiles = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Altium') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Altium Designer \{[A-Fa-f0-9-]+\}$' } |
        ForEach-Object { Join-Path $env:ProgramData "Altium\$($_.Name)\Extensions" } |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ 'ExtensionsRegistry.xml') })
    if ($profiles.Count -ne 1) {
        throw 'Could not choose an Altium profile. Supply -ExtensionsDir with the correct ProgramData extensions folder.'
    }
    $ExtensionsDir = $profiles[0]
}
$ExtensionsDir = (Resolve-Path -LiteralPath $ExtensionsDir).Path
$registryPath = Resolve-File (Join-Path $ExtensionsDir 'ExtensionsRegistry.xml')
$target = Join-Path $ExtensionsDir $extensionId
$profileName = Split-Path -Leaf (Split-Path -Parent $ExtensionsDir)
$profileResources = Join-Path $env:APPDATA "Altium\$profileName"
$userResources = $null
if ($profileName -match '^Altium Designer \{[A-Fa-f0-9-]+\}$' -and (Test-Path -LiteralPath $profileResources -PathType Container)) {
    $userResources = Join-Path $profileResources 'DXP.RCS'
}
$registry = [System.Xml.XmlDocument]::new()
$registry.PreserveWhitespace = $true
$registry.Load($registryPath)
if ($registry.DocumentElement.Name -ne 'Extensions') { throw "Unexpected registry format: $registryPath" }
$entry = $registry.SelectSingleNode("/Extensions/Item[@HRID='$extensionId']")
if ($entry -and $entry.GetAttribute('Guid') -ne $extensionGuid) {
    throw 'This extension ID belongs to another installation.'
}
if ($Install -or $Uninstall) {
    if (Get-Process -Name X2 -ErrorAction SilentlyContinue) {
        throw 'Save your work and close all Altium Designer windows before changing its extension registry.'
    }
}

function Save-Registry {
    $temporary = "$registryPath.workbench-pending-$PID"
    $backup = "$registryPath.workbench-backup-$(Get-Date -Format yyyyMMdd-HHmmssfff)"
    $writerSettings = [Xml.XmlWriterSettings]::new()
    $writerSettings.Encoding = [Text.UTF8Encoding]::new($false)
    $writerSettings.NewLineHandling = [Xml.NewLineHandling]::None
    $writer = [Xml.XmlWriter]::Create($temporary, $writerSettings)
    try { $registry.Save($writer) }
    finally { $writer.Dispose() }
    try { [IO.File]::Replace($temporary, $registryPath, $backup) }
    finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
    Write-Host "Registry backup: $backup"
}


function Update-Launcher([bool]$Enable) {
    if (!$userResources) { return }
    $encoding = [Text.Encoding]::GetEncoding(28591)
    $existed = Test-Path -LiteralPath $userResources
    $original = ''
    if ($existed) {
        $bytes = [IO.File]::ReadAllBytes($userResources)
        if ($bytes.Length -ge 2 -and (($bytes[0] -eq 255 -and $bytes[1] -eq 254) -or ($bytes[0] -eq 254 -and $bytes[1] -eq 255))) {
            throw "Unsupported encoding for the Altium user menu: $userResources"
        }
        $original = $encoding.GetString($bytes)
    }
    $definition = '(?m)^PL LCSCWorkbenchBetaLauncher [^\r\n]*(?:\r?\n|$)'
    $insertion = '(?m)^Insertion _LCSCWorkbenchBetaLauncher(?:NoDocument|Sch|PCB)\b[^\r\n]*\r?\n[ \t]+Link _LCSCWorkbenchBetaLink(?:NoDocument|Sch|PCB)\b[^\r\n]*\r?\nEnd[ \t]*(?:\r?\n|$)'
    $updated = $original -replace $definition,'' -replace $insertion,''
    if ($Enable) {
        $launcher = [IO.File]::ReadAllLines((Join-Path $PSScriptRoot 'WorkbenchLauncher.rcs'))
        $newline = [Environment]::NewLine
        if ($updated -and !$updated.EndsWith([string][char]10)) { $updated += $newline }
        $updated += [string]::Join($newline, $launcher) + $newline
    }
    if ($updated -ceq $original) { return }
    $stagedMenu = "$userResources.workbench-pending-$PID"
    $menuBackup = "$userResources.workbench-backup-$(Get-Date -Format yyyyMMdd-HHmmssfff)"
    [IO.File]::WriteAllBytes($stagedMenu, $encoding.GetBytes($updated))
    try {
        if ($existed) { [IO.File]::Replace($stagedMenu, $userResources, $menuBackup) }
        else { [IO.File]::Move($stagedMenu, $userResources) }
    } finally {
        if (Test-Path -LiteralPath $stagedMenu) { Remove-Item -LiteralPath $stagedMenu }
    }
}

if ($Uninstall) {
    if (!$entry) { throw 'Workbench was not found in the selected Altium profile.' }
    if ($entry.Path -ne $target) { throw 'The registered extension path differs from the expected package path.' }
    $registry.DocumentElement.RemoveChild($entry) | Out-Null
    Update-Launcher $false
    Save-Registry
    if (Test-Path -LiteralPath $target) {
        $retired = Join-Path $ExtensionsDir "$extensionId.removed-$(Get-Date -Format yyyyMMdd-HHmmssfff)"
        Move-Item -LiteralPath $target -Destination $retired
        Write-Host "Extension files moved to: $retired"
    }
    Write-Host "The catalog and user libraries in $DataRoot were kept."
    return
}

foreach ($file in 'LCSCWorkbenchPanel.dll','LCSCWorkbenchPanel.ins','ui\index.html','ui\panel.js','ui\panel.css') {
    Resolve-File (Join-Path $payload $file) | Out-Null
}
Resolve-File (Join-Path $PSScriptRoot 'backend\panel_backend.py') | Out-Null
Resolve-File (Join-Path $PSScriptRoot 'WorkbenchLauncher.rcs') | Out-Null
$sampleCatalog = Resolve-File (Join-Path $PSScriptRoot 'sample-catalog.sqlite')
if (!$PythonExe) {
    $python = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$python) { throw 'Python 3.13 or later is required. Install Python or supply -PythonExe.' }
    $PythonExe = $python.Source
}
$PythonExe = Resolve-File $PythonExe
@'
import sqlite3
import sys
assert sys.version_info >= (3, 13)
db = sqlite3.connect(":memory:")
db.execute("create virtual table t using fts5(text, tokenize=trigram)")
assert db.execute("select concat_ws(char(32), 1, 2)").fetchone()[0] == "1 2"
'@ | & $PythonExe -
if ($LASTEXITCODE -ne 0) { throw 'Python needs SQLite FTS5, the trigram tokenizer and concat_ws. Use an official Python 3.13+ build.' }

$DataRoot = [IO.Path]::GetFullPath($DataRoot)
$bridgeRoot = Join-Path $DataRoot 'integration'
$backend = Join-Path $DataRoot 'backend'
$settings = [ordered]@{
    python = $PythonExe
    script = Join-Path $backend 'panel_backend.py'
    bridgeRoot = $bridgeRoot
}
if ($NpnpPath) {
    $NpnpPath = Resolve-File $NpnpPath
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$npm -or !(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        throw 'Node.js and npm are required when installing the library integration.'
    }
    $nodeVersion = & node.exe --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 20) {
        throw 'The library integration needs Node.js 20 or later.'
    }
}
if ($FootprintsPath) {
    $footprints = Get-Item -LiteralPath $FootprintsPath
    if (!$footprints.PSIsContainer) { throw '-FootprintsPath must point to the shared footprints directory.' }
    $settings.footprintsRoot = $footprints.FullName
} else {
    foreach ($family in 'Resistor - Chip','Capacitor - MLCC') {
        $bundled = Join-Path $payload "footprints\$family"
        $assets = @(Get-ChildItem -LiteralPath $bundled -File -Filter '*.PcbLib')
        if ($assets.Count -ne 8) { throw "The beta package is missing bundled footprints in $family." }
    }
    $settings.footprintsRoot = Join-Path $target 'footprints'
}

Write-Host "Altium: $version ($AltiumExe)"
Write-Host "Extension: $target"
Write-Host "Catalog and library workspace: $DataRoot"
Write-Host "Library integration requested: $([bool]$NpnpPath)"
if ($entry -or (Test-Path -LiteralPath $target)) {
    if ($Install) { throw 'A Workbench installation already exists. Back up or uninstall that extension before installing this beta in the same profile.' }
    Write-Host 'An existing Workbench registration or extension directory is present.'
}
if (!$Install) {
    Write-Host 'Preflight complete. No changes made. Rerun with -Install to install.'
    return
}

$utf8 = [Text.UTF8Encoding]::new($false)
New-Item -ItemType Directory -Path $backend -Force | Out-Null
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'backend') -File -Filter '*.py' |
    Copy-Item -Destination $backend -Force
$catalog = Join-Path $backend 'data\catalog.sqlite'
if (!(Test-Path -LiteralPath $catalog)) {
    New-Item -ItemType Directory -Path (Split-Path $catalog) -Force | Out-Null
    Copy-Item -LiteralPath $sampleCatalog -Destination $catalog
}
if ($NpnpPath) {
    $tools = Join-Path $bridgeRoot 'Library\StandardPassives'
    $ipc = Join-Path $bridgeRoot 'ipc'
    $imports = Join-Path $bridgeRoot 'Library\Imports'
    New-Item -ItemType Directory -Path $tools,"$ipc\intlib-queue","$imports\SchLib","$imports\PcbLib" -Force | Out-Null
    $hostSource = Join-Path $PSScriptRoot 'integration\altium-bridge'
    $hostTarget = Join-Path $bridgeRoot 'altium-bridge'
    New-Item -ItemType Directory -Path $hostTarget -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $hostSource 'WorkbenchHost.PrjScr') -Destination $hostTarget -Force
    $hostScript = [IO.File]::ReadAllText((Join-Path $hostSource 'WorkbenchHost.pas'))
    $pascalRoot = ($bridgeRoot + [IO.Path]::DirectorySeparatorChar).Replace("'", "''")
    $hostScript = $hostScript.Replace('@@WORKBENCH_ROOT@@', $pascalRoot)
    [IO.File]::WriteAllText((Join-Path $hostTarget 'WorkbenchHost.pas'), $hostScript, [Text.UTF8Encoding]::new($true))
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'integration\Library\StandardPassives') -File |
        Copy-Item -Destination $tools -Force
    & $npm.Source ci --prefix "$tools" --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Could not install the library integration dependencies.' }
    $bridgeSettings = @{ AltiumExecutablePath = $AltiumExe; NpnpExecutablePath = $NpnpPath; LibraryRootDirectory = $imports }
    [IO.File]::WriteAllText((Join-Path $ipc 'appsettings.json'), ($bridgeSettings | ConvertTo-Json), $utf8)
}
$node = $registry.ImportNode(([xml](Get-Content -LiteralPath (Join-Path $PSScriptRoot 'registration.xml') -Raw)).DocumentElement, $true)
$node.SelectSingleNode('Path').InnerText = $target
$registry.DocumentElement.AppendChild($node) | Out-Null
$staged = Join-Path $ExtensionsDir "$extensionId.staged-$PID"
Copy-Item -LiteralPath $payload -Destination $staged -Recurse
[IO.File]::WriteAllText((Join-Path $staged 'backend.json'), ($settings | ConvertTo-Json), $utf8)
Move-Item -LiteralPath $staged -Destination $target
try {
    Update-Launcher $true
    Save-Registry
}
catch {
    Update-Launcher $false
    Move-Item -LiteralPath $target -Destination $staged
    throw
}
Write-Host 'Installed. Start Altium and select LCSC Workbench next to Help.'
