[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Upgrade,
    [switch]$Uninstall,
    [switch]$Preflight,
    [switch]$Doctor,
    [switch]$Interactive,
    [switch]$Bootstrap,
    [switch]$AllowUntestedAltium,
    [switch]$CatalogOnly,
    [string]$AltiumExe,
    [string]$ExtensionsDir,
    [string]$PythonExe,
    [string]$NodeExe,
    [string]$NpnpPath,
    [string]$LibraryDir,
    [string]$FootprintsPath,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'LCSCWorkbench\Beta')
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$extensionId = 'LCSCWorkbenchPanel'
$extensionGuid = '7AFCA08D-1C4C-4369-9DAF-79519D5C47C6'
$payload = Join-Path $PSScriptRoot 'extension'
$toolsRoot = Join-Path $env:LOCALAPPDATA 'LCSCWorkbench\tools'

function Resolve-File([string]$File) {
    $item = Get-Item -LiteralPath $File
    if ($item.PSIsContainer) { throw "Expected a file: $File" }
    return $item.FullName
}

function Ask-YesNo([string]$Prompt, [bool]$Default = $true) {
    $suffix = if ($Default) { '[Y/n]' } else { '[y/N]' }
    while ($true) {
        $answer = (Read-Host "$Prompt $suffix").Trim()
        if ($answer -eq '') { return $Default }
        if ($answer -match '^(y|yes)$') { return $true }
        if ($answer -match '^(n|no)$') { return $false }
    }
}

function Choose-Item([string]$Heading, [string[]]$Items) {
    Write-Host ""
    Write-Host $Heading -ForegroundColor Cyan
    for ($i = 0; $i -lt $Items.Count; $i++) {
        Write-Host ("  [{0}] {1}" -f ($i + 1), $Items[$i])
    }
    while ($true) {
        $pick = (Read-Host "Choose 1-$($Items.Count)").Trim()
        $index = 0
        if ([int]::TryParse($pick, [ref]$index) -and $index -ge 1 -and $index -le $Items.Count) {
            return $Items[$index - 1]
        }
    }
}

function Test-PythonCandidate([string]$Candidate) {
    if (!$Candidate -or !(Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
    try {
        @'
import sqlite3
import sys
assert sys.version_info >= (3, 13)
db = sqlite3.connect(":memory:")
db.execute("create virtual table t using fts5(text, tokenize=trigram)")
assert db.execute("select concat_ws(char(32), 1, 2)").fetchone()[0] == "1 2"
'@ | & $Candidate - 2>$null
        return $LASTEXITCODE -eq 0
    } catch {
        return $false
    }
}

function Find-Python313 {
    $candidates = [System.Collections.Generic.List[string]]::new()
    if ($PythonExe) { $candidates.Add($PythonExe) }
    foreach ($root in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python'),
        (Join-Path $env:ProgramFiles 'Python'),
        'C:\'
    )) {
        if (Test-Path -LiteralPath $root -PathType Container) {
            Get-ChildItem -LiteralPath $root -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending |
                ForEach-Object {
                    $exe = Join-Path $_.FullName 'python.exe'
                    if (Test-Path -LiteralPath $exe -PathType Leaf) { $candidates.Add($exe) }
                }
        }
    }
    $pyLauncher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pyLauncher) {
        foreach ($ver in '3.14','3.13') {
            try {
                $resolved = (& $pyLauncher.Source "-$ver" -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1)
                if ($resolved -and (Test-Path -LiteralPath $resolved.Trim() -PathType Leaf)) { $candidates.Add($resolved.Trim()) }
            } catch {}
        }
    }
    foreach ($cmd in (Get-Command python.exe -CommandType Application -All -ErrorAction SilentlyContinue)) {
        $candidates.Add($cmd.Source)
    }
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($candidate in $candidates) {
        if ($seen.Add($candidate) -and (Test-PythonCandidate $candidate)) {
            return (Resolve-File $candidate)
        }
    }
    return $null
}

function Test-NodeCandidate([string]$Candidate) {
    if (!$Candidate -or !(Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
    $npm = Join-Path (Split-Path -Parent $Candidate) 'npm.cmd'
    if (!(Test-Path -LiteralPath $npm -PathType Leaf)) { return $false }
    try {
        $ver = & $Candidate --version 2>$null
        return ($LASTEXITCODE -eq 0 -and $ver -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20)
    } catch {
        return $false
    }
}

function Find-Node20 {
    $candidates = [System.Collections.Generic.List[string]]::new()
    if ($NodeExe) { $candidates.Add($NodeExe) }
    foreach ($path in @(
        (Join-Path $toolsRoot 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        (Join-Path $env:ProgramFiles 'nodejs\node.exe')
    )) {
        if (Test-Path -LiteralPath $path -PathType Leaf) { $candidates.Add($path) }
    }
    foreach ($cmd in (Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue)) {
        $candidates.Add($cmd.Source)
    }
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($candidate in $candidates) {
        if ($seen.Add($candidate) -and (Test-NodeCandidate $candidate)) {
            return (Resolve-File $candidate)
        }
    }
    return $null
}

function Find-Npnp {
    if ($NpnpPath) { return (Resolve-File $NpnpPath) }
    foreach ($path in @(
        (Join-Path $toolsRoot 'npnp.exe'),
        (Join-Path $toolsRoot 'npnp\npnp.exe'),
        'C:\Tools\npnp.exe',
        (Join-Path $PSScriptRoot 'npnp.exe')
    )) {
        if (Test-Path -LiteralPath $path -PathType Leaf) { return (Resolve-File $path) }
    }
    $cmd = Get-Command npnp.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}

function Add-ToUserPath([string[]]$Dirs) {
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = [System.Collections.Generic.List[string]]::new()
    foreach ($entry in ($current -split ';' | Where-Object { $_ })) { $entries.Add($entry) }
    $changed = $false
    foreach ($dir in $Dirs) {
        if (!($entries | Where-Object { $_.Equals($dir, [StringComparison]::OrdinalIgnoreCase) })) {
            $entries.Add($dir)
            $changed = $true
        }
    }
    if ($changed) {
        [Environment]::SetEnvironmentVariable('Path', ($entries -join ';'), 'User')
    }
}

function Install-UserPython {
    $pyDir = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313'
    if (Test-PythonCandidate (Join-Path $pyDir 'python.exe')) { return (Join-Path $pyDir 'python.exe') }
    Write-Host 'Downloading Python 3.13 from python.org (user scope, no admin required)...' -ForegroundColor Cyan
    $tmp = Join-Path $env:TEMP "lcsc-wb-py-$PID"
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        $installer = Join-Path $tmp 'python-3.13-amd64.exe'
        & curl.exe -fSL 'https://www.python.org/ftp/python/3.13.17/python-3.13.17-amd64.exe' -o $installer
        if ($LASTEXITCODE -ne 0) { throw 'Could not download Python 3.13 from python.org.' }
        Write-Host 'Installing Python 3.13...'
        $proc = Start-Process -FilePath $installer -ArgumentList '/quiet','InstallAllUsers=0','InstallLauncherAllUsers=0','Include_launcher=0','Include_test=0','PrependPath=1',"TargetDir=$pyDir" -Wait -PassThru
        if ($proc.ExitCode -ne 0) { throw "Python 3.13 installer exited with code $($proc.ExitCode)." }
        $exe = Join-Path $pyDir 'python.exe'
        if (!(Test-PythonCandidate $exe)) { throw 'Installed Python did not pass SQLite FTS5 verification.' }
        Add-ToUserPath @($pyDir, (Join-Path $pyDir 'Scripts'))
        return $exe
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Install-UserNode {
    $nodeDir = Join-Path $toolsRoot 'nodejs'
    if (Test-NodeCandidate (Join-Path $nodeDir 'node.exe')) { return (Join-Path $nodeDir 'node.exe') }
    Write-Host 'Downloading Node.js 22 LTS from nodejs.org (user scope)...' -ForegroundColor Cyan
    $tmp = Join-Path $env:TEMP "lcsc-wb-node-$PID"
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        $sums = (& curl.exe -fsSL 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt') -split "`n"
        if ($LASTEXITCODE -ne 0) { throw 'Could not query Node.js 22 LTS release list.' }
        $line = $sums | Where-Object { $_ -match 'node-v22\.\d+\.\d+-win-x64\.zip$' } | Select-Object -First 1
        if (!$line) { throw 'Could not locate Windows x64 Node.js 22 LTS archive.' }
        $expectedHash, $zipName = ($line.Trim() -split '\s+', 2)
        $zipPath = Join-Path $tmp $zipName
        & curl.exe -fSL "https://nodejs.org/dist/latest-v22.x/$zipName" -o $zipPath
        if ($LASTEXITCODE -ne 0) { throw 'Could not download Node.js 22 LTS.' }
        $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $expectedHash.ToLowerInvariant()) { throw 'Node.js archive checksum mismatch.' }
        $extract = Join-Path $tmp 'extract'
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
        $inner = Get-ChildItem -LiteralPath $extract -Directory | Select-Object -First 1
        New-Item -ItemType Directory -Path $toolsRoot -Force | Out-Null
        if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
        Move-Item -LiteralPath $inner.FullName -Destination $nodeDir
        $exe = Join-Path $nodeDir 'node.exe'
        if (!(Test-NodeCandidate $exe)) { throw 'Downloaded Node.js failed verification.' }
        Add-ToUserPath @($nodeDir)
        return $exe
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Install-UserNpnp {
    $npnpVersion = 'v3.1.0'
    $npnpUrl = "https://github.com/ref42/npnp/releases/download/$npnpVersion/npnp-$npnpVersion-windows-x86_64.zip"
    $npnpSha256 = '217b3bbffe0bccd60649562c3901322f21eb7f74d0925fceadc73656ba6cbd25'
    New-Item -ItemType Directory -Path $toolsRoot -Force | Out-Null
    $targetExe = Join-Path $toolsRoot 'npnp.exe'
    Write-Host "Downloading ref42/npnp $npnpVersion (Windows x64) from GitHub..." -ForegroundColor Cyan
    $tmp = Join-Path $env:TEMP "lcsc-wb-npnp-$PID"
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        $zipPath = Join-Path $tmp "npnp-$npnpVersion-windows-x86_64.zip"
        & curl.exe -fSL $npnpUrl -o $zipPath
        if ($LASTEXITCODE -ne 0) { throw "Could not download ref42/npnp $npnpVersion." }
        $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $npnpSha256) { throw "ref42/npnp $npnpVersion archive checksum mismatch." }
        $extract = Join-Path $tmp 'extract'
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
        $found = Get-ChildItem -LiteralPath $extract -Filter 'npnp.exe' -Recurse | Select-Object -First 1
        if (!$found) { throw 'npnp.exe was not found in the downloaded archive.' }
        Copy-Item -LiteralPath $found.FullName -Destination $targetExe -Force
        Add-ToUserPath @($toolsRoot)
        Write-Host "Installed npnp $npnpVersion to $targetExe"
        return $targetExe
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if (($Install -or $Upgrade) -and $Uninstall) { throw 'Use either -Install/-Upgrade or -Uninstall.' }
if ($Doctor) {
    Write-Host '### LCSC Workbench Diagnostics'
    Write-Host '```text'
    Write-Host "OS: $([System.Environment]::OSVersion.VersionString)"
    $altiumList = @(Get-ChildItem -LiteralPath (Join-Path $env:ProgramFiles 'Altium') -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'X2.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($AltiumExe -and (Test-Path -LiteralPath $AltiumExe -PathType Leaf)) { $altiumList = @($AltiumExe) }
    foreach ($exe in $altiumList) {
        $ver = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
        $sys = Join-Path (Split-Path -Parent $exe) 'System'
        $sdkOk = (Test-Path (Join-Path $sys 'Altium.SDK.dll')) -and (Test-Path (Join-Path $sys 'Microsoft.Web.WebView2.WinForms.dll'))
        Write-Host "Altium: $ver ($exe) [SDK+WebView2=$sdkOk]"
    }
    if ($altiumList.Count -eq 0) { Write-Host 'Altium: NOT FOUND' }
    $foundProfiles = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Altium') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Altium Designer(?: .+)? \{[A-Fa-f0-9-]+\}$' } |
        ForEach-Object { Join-Path $env:ProgramData "Altium\$($_.Name)\Extensions" } |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ 'ExtensionsRegistry.xml') })
    foreach ($prof in $foundProfiles) {
        $installedDir = Join-Path $prof $extensionId
        Write-Host "Profile: $prof [Installed=$(Test-Path $installedDir)]"
    }
    $pyFound = Find-Python313
    $nodeFound = Find-Node20
    $npnpFound = Find-Npnp
    Write-Host ("Python 3.13+: {0}" -f ($(if ($pyFound) { "$((& $pyFound --version 2>&1)) ($pyFound)" } else { 'NOT FOUND' })))
    Write-Host ("Node.js 20+:  {0}" -f ($(if ($nodeFound) { "$((& $nodeFound --version 2>&1)) ($nodeFound)" } else { 'NOT FOUND' })))
    Write-Host ("npnp CLI:     {0}" -f ($(if ($npnpFound) { "$((& $npnpFound --version 2>&1)) ($npnpFound)" } else { 'NOT FOUND' })))
    Write-Host "DataRoot: $DataRoot [Exists=$(Test-Path $DataRoot)]"
    foreach ($logRel in 'backend.log','integration\ipc\intlib-queue\updates.log') {
        $logPath = Join-Path $DataRoot $logRel
        if (Test-Path -LiteralPath $logPath -PathType Leaf) {
            Write-Host "--- $logRel (last 15 lines) ---"
            Get-Content -LiteralPath $logPath -Tail 15 | ForEach-Object { Write-Host $_ }
        }
    }
    Write-Host '```'
    return
}
if ($Preflight) { $Interactive = $false; $Install = $false; $Upgrade = $false }
if ($Upgrade) { $Install = $true }
if ($Interactive -and !$Uninstall) {
    Write-Host '==========================================' -ForegroundColor Cyan
    Write-Host '  LCSC Workbench for Altium Designer' -ForegroundColor Cyan
    Write-Host '==========================================' -ForegroundColor Cyan
}

if (!$AltiumExe) {
    $altiumInstalls = @(Get-ChildItem -LiteralPath (Join-Path $env:ProgramFiles 'Altium') -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'X2.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Sort-Object { if ($_ -match '\\AD26\\') { 0 } elseif ($_ -match '\\ADAgile\\') { 1 } else { 2 } }, { $_ })
    if ($altiumInstalls.Count -eq 0) {
        $AltiumExe = Join-Path $env:ProgramFiles 'Altium\AD26\X2.exe'
    } elseif ($altiumInstalls.Count -eq 1) {
        $AltiumExe = $altiumInstalls[0]
    } elseif ($Interactive) {
        $AltiumExe = Choose-Item 'Multiple Altium installations found. Select one:' $altiumInstalls
    } else {
        throw ("Multiple Altium installations found. Supply -AltiumExe with one of:`n  " + ($altiumInstalls -join "`n  "))
    }
}
$AltiumExe = Resolve-File $AltiumExe
$version = (Get-Item -LiteralPath $AltiumExe).VersionInfo.ProductVersion
$altiumSystem = Join-Path (Split-Path -Parent $AltiumExe) 'System'
foreach ($runtimeDll in 'Altium.SDK.dll','Altium.SDK.Interfaces.dll','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll') {
    if (!(Test-Path -LiteralPath (Join-Path $altiumSystem $runtimeDll) -PathType Leaf)) {
        throw "This Altium installation ($version) is missing $runtimeDll in $altiumSystem. LCSC Workbench requires Altium Designer 26+ (.NET 8 + WebView2)."
    }
}
if ($version -notmatch '^26\.\d+(\.|$)') {
    if ($AllowUntestedAltium) {
        Write-Warning "Altium Designer $version is outside the tested 26.x range. Continuing because -AllowUntestedAltium was specified."
    } elseif ($Interactive) {
        Write-Warning "This release was tested with Altium Designer 26.x (found $version)."
        if (!(Ask-YesNo 'Continue anyway?' $false)) { return }
    } else {
        throw "This release targets Altium Designer 26.x (found $version). Re-run with -AllowUntestedAltium to try anyway."
    }
}

if (!$ExtensionsDir) {
    $profiles = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Altium') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Altium Designer(?: .+)? \{[A-Fa-f0-9-]+\}$' } |
        ForEach-Object { Join-Path $env:ProgramData "Altium\$($_.Name)\Extensions" } |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ 'ExtensionsRegistry.xml') })
    if ($profiles.Count -eq 1) {
        $ExtensionsDir = $profiles[0]
    } elseif ($profiles.Count -gt 1 -and $Interactive) {
        $ExtensionsDir = Choose-Item 'Multiple Altium profiles found. Select the profile to install into:' $profiles
    } else {
        throw 'Could not choose an Altium profile. Supply -ExtensionsDir with the correct ProgramData extensions folder.'
    }
}
$ExtensionsDir = (Resolve-Path -LiteralPath $ExtensionsDir).Path
$registryPath = Resolve-File (Join-Path $ExtensionsDir 'ExtensionsRegistry.xml')
$target = Join-Path $ExtensionsDir $extensionId
$profileName = Split-Path -Leaf (Split-Path -Parent $ExtensionsDir)
$profileResources = Join-Path $env:APPDATA "Altium\$profileName"
$userResources = $null
if ($profileName -match '^Altium Designer(?: .+)? \{[A-Fa-f0-9-]+\}$' -and (Test-Path -LiteralPath $profileResources -PathType Container)) {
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

function Ensure-AltiumClosed {
    while (Get-Process -Name X2 -ErrorAction SilentlyContinue) {
        if ($Interactive) {
            Write-Warning 'Altium Designer (X2.exe) is currently running.'
            Read-Host 'Save your work, close Altium Designer, and press Enter to continue'
        } else {
            throw 'Save your work and close all Altium Designer windows before changing its extension registry.'
        }
    }
}

if ($Uninstall) {
    Ensure-AltiumClosed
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

if (!(Test-Path -LiteralPath (Join-Path $payload 'LCSCWorkbenchPanel.dll') -PathType Leaf)) {
    throw "Compiled extension files are missing from '$payload'. If you downloaded GitHub's 'Source code (zip)', download the compiled LCSC-Workbench-v*-Setup.exe (or LCSC-Workbench-v*.zip) from GitHub Releases instead."
}
foreach ($file in 'LCSCWorkbenchPanel.dll','LCSCWorkbenchPanel.ins','ui\index.html','ui\panel.js','ui\panel.css') {
    Resolve-File (Join-Path $payload $file) | Out-Null
}
Resolve-File (Join-Path $PSScriptRoot 'backend\panel_backend.py') | Out-Null
Resolve-File (Join-Path $PSScriptRoot 'backend\categories.json') | Out-Null
Resolve-File (Join-Path $PSScriptRoot 'WorkbenchLauncher.rcs') | Out-Null

$detectedPython = Find-Python313
$detectedNode = Find-Node20
$detectedNpnp = Find-Npnp

if ($Interactive) {
    $Install = $true
    $alreadyInstalled = [bool]($entry -or (Test-Path -LiteralPath $target))
    Write-Host ""
    Write-Host "Altium:    $version ($AltiumExe)"
    Write-Host "Profile:   $profileName"
    Write-Host "Data root: $DataRoot"
    Write-Host ("Python:    {0}" -f ($(if ($detectedPython) { $detectedPython } else { 'Missing (Python 3.13+ required)' })))
    Write-Host ("Node.js:   {0}" -f ($(if ($detectedNode) { $detectedNode } else { 'Missing (Node.js 20+ needed for library import)' })))
    Write-Host ("npnp CLI:  {0}" -f ($(if ($detectedNpnp) { $detectedNpnp } else { 'Missing (ref42/npnp needed for library import)' })))
    Write-Host ""

    if ($alreadyInstalled) {
        $Upgrade = Ask-YesNo 'An existing LCSC Workbench installation was found. Upgrade it in place (keeps catalog & libraries)?' $true
        if (!$Upgrade) { Write-Host 'Cancelled.'; return }
    }

    $settingsIni = Join-Path ([IO.Path]::GetFullPath($DataRoot)) 'library-settings.ini'
    $existingLibPkg = Join-Path ([IO.Path]::GetFullPath($DataRoot)) 'integration\Library\LCSC.LibPkg'
    if (!$LibraryDir -and !(Test-Path -LiteralPath $settingsIni) -and !(Test-Path -LiteralPath $existingLibPkg)) {
        $defaultLibDir = Join-Path $env:USERPROFILE 'LCSC-Workbench-Library'
        $chosen = (Read-Host "Library output folder [$defaultLibDir] (Enter to accept, or type a folder path)").Trim()
        $LibraryDir = if ($chosen) { $chosen } else { $defaultLibDir }
    }

    if (!$detectedPython) {
        if (Ask-YesNo 'Install Python 3.13 automatically for the current user (no admin required)?' $true) {
            $detectedPython = Install-UserPython
        } else {
            throw 'Python 3.13 or later with SQLite FTS5 is required.'
        }
    }

    $wantLibrary = !$CatalogOnly
    if ($wantLibrary -and (!$detectedNode -or !$detectedNpnp)) {
        Write-Host 'Library import and placement ("Add to Library & Place") uses Node.js 20+ and the separate ref42/npnp CLI (MIT/third-party).'
        if (Ask-YesNo 'Set up full library import & placement (downloads missing Node.js / npnp into user folder)?' $true) {
            if (!$detectedNode) { $detectedNode = Install-UserNode }
            if (!$detectedNpnp) { $detectedNpnp = Install-UserNpnp }
        } else {
            $wantLibrary = $false
            $detectedNpnp = $null
            Write-Host 'Continuing with Catalog & Previews only.'
        }
    }
    if (!(Ask-YesNo 'Proceed with installation?' $true)) { Write-Host 'Cancelled.'; return }
} else {
    if ($Bootstrap) {
        if (!$detectedPython) { $detectedPython = Install-UserPython }
        if (!$CatalogOnly) {
            if (!$detectedNode) { $detectedNode = Install-UserNode }
            if (!$detectedNpnp) { $detectedNpnp = Install-UserNpnp }
        }
    }
}

if (!$detectedPython) {
    throw 'Python 3.13 or later with SQLite FTS5 trigram is required. Install Python 3.13+, supply -PythonExe, or run with -Bootstrap / Install.cmd.'
}
$PythonExe = $detectedPython

$useLibrary = !$CatalogOnly -and [bool]$detectedNpnp
if ($useLibrary) {
    if (!$detectedNode) {
        throw 'Node.js 20 or later with npm is required for library integration. Install Node.js, supply -NodeExe, or run with -Bootstrap / Install.cmd.'
    }
    $NodeExe = $detectedNode
    $NpmCmd = Join-Path (Split-Path -Parent $NodeExe) 'npm.cmd'
    $NpnpPath = $detectedNpnp
}

$DataRoot = [IO.Path]::GetFullPath($DataRoot)
$bridgeRoot = Join-Path $DataRoot 'integration'
$backend = Join-Path $DataRoot 'backend'
$settings = [ordered]@{
    python = $PythonExe
    script = Join-Path $backend 'panel_backend.py'
    bridgeRoot = $bridgeRoot
}
if ($FootprintsPath) {
    $footprints = Get-Item -LiteralPath $FootprintsPath
    if (!$footprints.PSIsContainer) { throw '-FootprintsPath must point to the shared footprints directory.' }
    $settings.footprintsRoot = $footprints.FullName
} else {
    foreach ($family in 'Resistor - Chip','Capacitor - MLCC') {
        $bundled = Join-Path $payload "footprints\$family"
        $assets = @(Get-ChildItem -LiteralPath $bundled -File -Filter '*.PcbLib')
        if ($assets.Count -ne 8) { throw "The release package is missing bundled footprints in $family." }
    }
    $settings.footprintsRoot = Join-Path $target 'footprints'
}

Write-Host "Altium: $version ($AltiumExe)"
Write-Host "Extension: $target"
Write-Host "Catalog and library workspace: $DataRoot"
Write-Host "Python: $PythonExe"
Write-Host "Library integration enabled: $useLibrary"
if ($useLibrary) {
    Write-Host "Node.js: $NodeExe"
    Write-Host "npnp CLI: $NpnpPath"
}
if ($entry -or (Test-Path -LiteralPath $target)) {
    if ($Install -and !$Upgrade) {
        throw 'A Workbench installation already exists. Re-run with -Upgrade to update in place, or -Uninstall first.'
    }
    if (!$Install) {
        Write-Host 'An existing Workbench registration or extension directory is present (use -Upgrade to update in place).'
    }
}
if (!$Install) {
    Write-Host 'Preflight complete. No changes made. Rerun with -Install (or -Upgrade) to install.'
    return
}

Ensure-AltiumClosed

$utf8 = [Text.UTF8Encoding]::new($false)
New-Item -ItemType Directory -Path $backend,(Join-Path $backend 'data') -Force | Out-Null
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'backend') -File |
    Where-Object { $_.Extension -in '.py', '.json' } |
    Copy-Item -Destination $backend -Force
if ($useLibrary) {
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
    $prevPath = $env:PATH
    $env:PATH = "$(Split-Path -Parent $NodeExe);$env:PATH"
    try {
        & $NpmCmd ci --prefix "$tools" --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Could not install the library integration dependencies.' }
    } finally {
        $env:PATH = $prevPath
    }
    $bridgeSettings = [ordered]@{
        AltiumExecutablePath = $AltiumExe
        NodeExecutablePath = $NodeExe
        NpnpExecutablePath = $NpnpPath
        LibraryRootDirectory = $imports
    }
    [IO.File]::WriteAllText((Join-Path $ipc 'appsettings.json'), ($bridgeSettings | ConvertTo-Json), $utf8)
    $settingsIniPath = Join-Path $DataRoot 'library-settings.ini'
    $existingLibPkgPath = Join-Path $bridgeRoot 'Library\LCSC.LibPkg'
    if ($LibraryDir -and !(Test-Path -LiteralPath $settingsIniPath) -and !(Test-Path -LiteralPath $existingLibPkgPath)) {
        $resolvedLibDir = [IO.Path]::GetFullPath($LibraryDir)
        if (!(Test-Path -LiteralPath $resolvedLibDir)) {
            New-Item -ItemType Directory -Path $resolvedLibDir -Force | Out-Null
        }
        $drive = [IO.Path]::GetPathRoot($resolvedLibDir)
        $driveInfo = [IO.DriveInfo]::new($drive)
        if ($driveInfo.DriveFormat -ieq 'NTFS' -and @(Get-ChildItem -LiteralPath $resolvedLibDir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
            [IO.File]::WriteAllText($settingsIniPath, "[Library]`r`npublications=$resolvedLibDir`r`n", [Text.UTF8Encoding]::new($true))
            Write-Host "Library output folder set to: $resolvedLibDir"
        } else {
            Write-Warning "Skipped custom library folder '$resolvedLibDir' (must be an empty folder on a local NTFS drive). You can change it in Settings before the first import."
        }
    }
}

$retired = $null
if ($Upgrade) {
    if ($entry) { $registry.DocumentElement.RemoveChild($entry) | Out-Null }
    if (Test-Path -LiteralPath $target) {
        $retired = Join-Path $ExtensionsDir "$extensionId.previous-$PID"
        Move-Item -LiteralPath $target -Destination $retired
    }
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
    if ($retired -and (Test-Path -LiteralPath $retired)) {
        Remove-Item -LiteralPath $retired -Recurse -Force -ErrorAction SilentlyContinue
    }
}
catch {
    Update-Launcher $false
    if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $staged }
    if ($retired -and (Test-Path -LiteralPath $retired)) { Move-Item -LiteralPath $retired -Destination $target }
    throw
}
Write-Host ""
Write-Host 'Installed! Start Altium Designer and select "LCSC Workbench" next to Help.' -ForegroundColor Green
