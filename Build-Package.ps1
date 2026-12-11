[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$OutputDirectory,
    [string]$Dotnet,
    [string]$Python,
    [string]$AltiumSystemDir
)
$ErrorActionPreference = 'Stop'
if (!$Dotnet) {
    $userDotnet = Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet\dotnet.exe'
    $Dotnet = if (Test-Path -LiteralPath $userDotnet -PathType Leaf) { $userDotnet } else { 'dotnet.exe' }
}
if (!$Python) {
    $userPy = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\python.exe'
    $Python = if (Test-Path -LiteralPath $userPy -PathType Leaf) { $userPy } else { 'python.exe' }
}
if (!$AltiumSystemDir) {
    $AltiumSystemDir = @('Altium\AD26\System', 'Altium\ADAgile\System') |
        ForEach-Object { Join-Path $env:ProgramFiles $_ } |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ 'Altium.SDK.dll') -PathType Leaf } |
        Select-Object -First 1
    if (!$AltiumSystemDir) { $AltiumSystemDir = Join-Path $env:ProgramFiles 'Altium\AD26\System' }
}
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$version = '0.1.19-beta'
$package = Join-Path $OutputDirectory "LCSC-Workbench-v$version"
$archive = "$package.zip"
$setupExe = "$package-Setup.exe"
if ((Test-Path -LiteralPath $package) -or (Test-Path -LiteralPath $archive) -or (Test-Path -LiteralPath $setupExe)) {
    throw 'Choose an output directory that does not already contain this version.'
}
foreach ($dll in 'Altium.SDK.dll','Altium.SDK.Interfaces.dll','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll') {
    if (!(Test-Path -LiteralPath (Join-Path $AltiumSystemDir $dll) -PathType Leaf)) {
        throw "Missing build reference: $dll"
    }
}
$build = Join-Path $OutputDirectory '.build'
$intermediate = Join-Path $build 'obj'
$compiled = Join-Path $build 'bin'
$project = Join-Path $PSScriptRoot 'panel\WorkbenchPanel.csproj'
New-Item -ItemType Directory -Path $build -Force | Out-Null
& $Dotnet build $project -c Release -o $compiled "-p:AltiumSystemDir=$AltiumSystemDir" "-p:BaseIntermediateOutputPath=$intermediate/" -p:DebugType=None -p:DebugSymbols=false -nologo
if ($LASTEXITCODE -ne 0) { throw 'Extension build failed.' }

$extension = Join-Path $package 'extension'
New-Item -ItemType Directory -Path $extension,"$package\backend","$package\integration\altium-bridge","$package\integration\Library\StandardPassives" | Out-Null
foreach ($file in 'LCSCWorkbenchPanel.dll','LCSCWorkbenchPanel.deps.json','LCSCWorkbenchPanel.ins','ui') {
    Copy-Item -LiteralPath (Join-Path $compiled $file) -Destination $extension -Recurse
}
$preview = Join-Path $PSScriptRoot 'panel\preview3d'
$previewOut = Join-Path $extension 'ui\preview3d'
& npm.cmd ci --prefix $preview --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Could not install preview build dependencies.' }
New-Item -ItemType Directory -Path $previewOut | Out-Null
& npm.cmd exec --prefix $preview -- esbuild (Join-Path $preview 'viewer.mjs') --bundle --minify --format=esm "--outfile=$previewOut\viewer.js"
if ($LASTEXITCODE -ne 0) { throw '3D preview build failed.' }
Copy-Item -LiteralPath (Join-Path $preview 'step-worker.js') -Destination $previewOut
$occt = Join-Path $preview 'node_modules\occt-import-js\dist'
foreach ($file in 'occt-import-js.js','occt-import-js.wasm','license.occt-import-js.txt','license.occt.txt') {
    Copy-Item -LiteralPath (Join-Path $occt $file) -Destination $previewOut
}
Copy-Item -LiteralPath (Join-Path $preview 'node_modules\three\LICENSE') -Destination (Join-Path $previewOut 'license.three.txt')
foreach ($family in 'Resistor - Chip','Capacitor - MLCC') {
    $source = Join-Path $PSScriptRoot "footprints\$family"
    $assets = @(Get-ChildItem -LiteralPath $source -File -Filter '*.PcbLib')
    if ($assets.Count -ne 8) { throw "Expected eight Workbench footprint files in $source." }
    $destination = Join-Path $extension "footprints\$family"
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    $assets | Copy-Item -Destination $destination
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'footprints\README.md') -Destination (Join-Path $extension 'footprints')
foreach ($file in 'README.md','CHANGELOG.md','USAGE.txt','THIRD-PARTY.md','LICENSE','Install.cmd','Uninstall.cmd','Install.ps1','registration.xml','WorkbenchLauncher.rcs') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $package
}
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'backend') -File |
    Where-Object { $_.Extension -in '.py', '.json' } |
    Copy-Item -Destination "$package\backend"
foreach ($file in 'CHANGES.md','altium-bridge\WorkbenchHost.pas','altium-bridge\WorkbenchHost.PrjScr',
    'Library\StandardPassives\package.json','Library\StandardPassives\package-lock.json',
    'Library\StandardPassives\update-intlib.cjs','Library\StandardPassives\standardize-passive.cjs','Library\StandardPassives\merge-libraries.cjs',
    'Library\StandardPassives\normalize-export.cjs','Library\StandardPassives\retarget-junction.ps1','Library\StandardPassives\retarget-junction.py') {
    Copy-Item -LiteralPath (Join-Path "$PSScriptRoot\integration" $file) -Destination (Join-Path "$package\integration" $file)
}
$forbidden = @(Get-ChildItem -LiteralPath $package -Recurse -File | Where-Object {
    ($_.Extension -ieq '.dll' -and $_.Name -ine 'LCSCWorkbenchPanel.dll') -or
    $_.Extension -in '.pdb','.log','.alf','.lic','.bak' -or
    $_.Name -in 'appsettings.json','backend.json','library-settings.ini'
})
if ($forbidden.Count -gt 0) {
    throw ('Refusing to package forbidden files: ' + (($forbidden | ForEach-Object { $_.FullName }) -join ', '))
}
Compress-Archive -LiteralPath $package -DestinationPath $archive
(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + [IO.Path]::GetFileName($archive) |
    Set-Content -LiteralPath "$archive.sha256" -Encoding ascii
Write-Host "Built $archive"

$setupProject = Join-Path $PSScriptRoot 'installer\WorkbenchSetup.csproj'
if (Test-Path -LiteralPath $setupProject -PathType Leaf) {
    $setupIntermediate = Join-Path $build 'setup-obj'
    $setupBuildOut = Join-Path $build 'setup-build'
    $setupOut = Join-Path $build 'setup-bin'
    & $Dotnet publish $setupProject -c Release -r win-x64 --no-self-contained -o $setupOut `
        "-p:BaseIntermediateOutputPath=$setupIntermediate/" `
        "-p:BaseOutputPath=$setupBuildOut/" `
        "-p:PayloadZipPath=$archive" `
        "-p:SetupVersion=$version" `
        -nologo
    if ($LASTEXITCODE -ne 0) { throw 'GUI Setup installer build failed.' }
    $publishedExe = Join-Path $setupOut 'LCSCWorkbenchSetup.exe'
    if (!(Test-Path -LiteralPath $publishedExe -PathType Leaf)) {
        throw "Expected setup executable at $publishedExe."
    }
    Copy-Item -LiteralPath $publishedExe -Destination $setupExe -Force
    (Get-FileHash -LiteralPath $setupExe -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + [IO.Path]::GetFileName($setupExe) |
        Set-Content -LiteralPath "$setupExe.sha256" -Encoding ascii
    Write-Host "Built $setupExe"
}

Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue
