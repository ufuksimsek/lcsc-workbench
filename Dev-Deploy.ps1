<#
.SYNOPSIS
Fast developer sync script: copies local backend, bridge, and UI edits into the installed Altium workspace.
.EXAMPLE
.\Dev-Deploy.ps1
.\Dev-Deploy.ps1 -RebuildPanel
#>
[CmdletBinding()]
param(
    [switch]$RebuildPanel,
    [string]$ExtensionsDir,
    [string]$AltiumSystemDir,
    [string]$Dotnet,
    [string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$extensionId = 'LCSCWorkbenchPanel'

if (!$ExtensionsDir) {
    $profiles = @(Get-ChildItem -LiteralPath (Join-Path $env:APPDATA 'Altium') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Altium Designer(?: .+)? \{[A-Fa-f0-9-]+\}$' } |
        ForEach-Object { Join-Path $env:ProgramData "Altium\$($_.Name)\Extensions" } |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ $extensionId) -PathType Container })
    if ($profiles.Count -ne 1) {
        throw 'Could not locate an installed LCSCWorkbenchPanel profile. Supply -ExtensionsDir.'
    }
    $ExtensionsDir = $profiles[0]
}
$extTarget = Join-Path $ExtensionsDir $extensionId
if (!(Test-Path -LiteralPath $extTarget -PathType Container)) {
    throw "Extension is not installed at $extTarget. Run Install.cmd or Install.ps1 -Install first."
}

if (!$DataRoot) {
    $backendJson = Join-Path $extTarget 'backend.json'
    if (Test-Path -LiteralPath $backendJson -PathType Leaf) {
        $cfg = Get-Content -LiteralPath $backendJson -Raw | ConvertFrom-Json
        if ($cfg.script) {
            $DataRoot = Split-Path -Parent (Split-Path -Parent $cfg.script)
        }
    }
    if (!$DataRoot) {
        $DataRoot = Join-Path $env:LOCALAPPDATA 'LCSCWorkbench\Beta'
    }
}

$backendTarget = Join-Path $DataRoot 'backend'
$bridgeRoot = Join-Path $DataRoot 'integration'

Write-Host "Syncing backend -> $backendTarget"
New-Item -ItemType Directory -Path $backendTarget -Force | Out-Null
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'backend') -File |
    Where-Object { $_.Extension -in '.py', '.json' } |
    Copy-Item -Destination $backendTarget -Force
foreach ($obsolete in 'jlcparts.py', 'sample_catalog.py', 'category_filters.py', 'numeric_filters.py') {
    Remove-Item -LiteralPath (Join-Path $backendTarget $obsolete) -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $bridgeRoot -PathType Container) {
    $toolsTarget = Join-Path $bridgeRoot 'Library\StandardPassives'
    Write-Host "Syncing integration/Library/StandardPassives -> $toolsTarget"
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'integration\Library\StandardPassives') -File |
        Copy-Item -Destination $toolsTarget -Force

    $hostSource = Join-Path $PSScriptRoot 'integration\altium-bridge'
    $hostTarget = Join-Path $bridgeRoot 'altium-bridge'
    Write-Host "Syncing integration/altium-bridge -> $hostTarget"
    Copy-Item -LiteralPath (Join-Path $hostSource 'WorkbenchHost.PrjScr') -Destination $hostTarget -Force
    $pascalRoot = ($bridgeRoot + [IO.Path]::DirectorySeparatorChar).Replace("'", "''")
    $hostScript = [IO.File]::ReadAllText((Join-Path $hostSource 'WorkbenchHost.pas')).Replace('@@WORKBENCH_ROOT@@', $pascalRoot)
    [IO.File]::WriteAllText((Join-Path $hostTarget 'WorkbenchHost.pas'), $hostScript, [Text.UTF8Encoding]::new($true))
}

$uiTarget = Join-Path $extTarget 'ui'
Write-Host "Syncing panel/ui -> $uiTarget"
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'panel\ui') -File |
    Copy-Item -Destination $uiTarget -Force

$previewSrc = Join-Path $PSScriptRoot 'panel\preview3d'
$previewOut = Join-Path $uiTarget 'preview3d'
if (Test-Path -LiteralPath (Join-Path $previewSrc 'node_modules\.bin\esbuild.cmd') -PathType Leaf) {
    Write-Host "Building 3D viewer -> $previewOut\viewer.js"
    New-Item -ItemType Directory -Path $previewOut -Force | Out-Null
    & npm.cmd exec --prefix $previewSrc -- esbuild (Join-Path $previewSrc 'viewer.mjs') --bundle --minify --format=esm "--outfile=$previewOut\viewer.js"
    if ($LASTEXITCODE -ne 0) { throw '3D viewer build failed.' }
    Copy-Item -LiteralPath (Join-Path $previewSrc 'step-worker.js') -Destination $previewOut -Force
}

if ($RebuildPanel) {
    if (Get-Process -Name X2 -ErrorAction SilentlyContinue) {
        throw 'Close Altium Designer before rebuilding LCSCWorkbenchPanel.dll.'
    }
    if (!$Dotnet) {
        $userDotnet = Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet\dotnet.exe'
        $Dotnet = if (Test-Path -LiteralPath $userDotnet -PathType Leaf) { $userDotnet } else { 'dotnet.exe' }
    }
    if (!$AltiumSystemDir) {
        $AltiumSystemDir = @('Altium\AD26\System', 'Altium\ADAgile\System') |
            ForEach-Object { Join-Path $env:ProgramFiles $_ } |
            Where-Object { Test-Path -LiteralPath (Join-Path $_ 'Altium.SDK.dll') -PathType Leaf } |
            Select-Object -First 1
    }
    $out = Join-Path $env:TEMP "lcsc-dev-build-$PID"
    try {
        & $Dotnet build (Join-Path $PSScriptRoot 'panel\WorkbenchPanel.csproj') -c Release -o $out "-p:AltiumSystemDir=$AltiumSystemDir" "-p:BaseIntermediateOutputPath=$out\obj/" -nologo
        if ($LASTEXITCODE -ne 0) { throw 'C# panel build failed.' }
        foreach ($file in 'LCSCWorkbenchPanel.dll','LCSCWorkbenchPanel.deps.json','LCSCWorkbenchPanel.ins') {
            Copy-Item -LiteralPath (Join-Path $out $file) -Destination $extTarget -Force
        }
    } finally {
        Remove-Item -LiteralPath $out -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host 'Rebuilt and copied LCSCWorkbenchPanel.dll.' -ForegroundColor Green
}

$running = Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'panel_backend\.py' }
foreach ($proc in $running) {
    Stop-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
    Write-Host "Restarted running panel_backend.py (PID $($proc.ProcessId)) — next panel action will load updated Python."
}
Write-Host 'Dev sync complete.' -ForegroundColor Green
