# Build the plugin's native helpers without the DSH host.
#
# Use this when endpoint protection blocks the plugin's first-run compile, or
# when you want to verify a change to a C# helper by hand. The plugin prefers a
# prebuilt binary next to the source (native/<name>.exe) over compiling, so a
# successful build here means the host never invokes csc.exe at runtime.
#
# Usage:
#   pwsh -File native/build.ps1                 # every helper
#   pwsh -File native/build.ps1 -Target atvv    # just the ATVV capture helper
#   pwsh -File native/build.ps1 -Target textin  # just the text injection helper
#   pwsh -File native/build.ps1 -Target globalkey
#
# Requirements: .NET Framework 4.x (csc.exe ships with Windows). The ATVV helper
# additionally needs the Windows SDK's merged WinRT metadata
# (Windows Kits\10\UnionMetadata\<ver>\Windows.winmd).
param(
    [ValidateSet('all', 'atvv', 'textin', 'globalkey')]
    [string]$Target = 'all'
)

$ErrorActionPreference = 'Stop'

function Find-Csc {
    $candidates = @(
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { return $candidate }
    }
    throw 'csc.exe not found: install .NET Framework 4.x (it ships with Windows).'
}

function Find-Winmd {
    $roots = @()
    if ($env:WindowsSdkDir) { $roots += Join-Path $env:WindowsSdkDir 'UnionMetadata' }
    if (${env:ProgramFiles(x86)}) { $roots += Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\UnionMetadata' }
    if ($env:ProgramFiles) { $roots += Join-Path $env:ProgramFiles 'Windows Kits\10\UnionMetadata' }
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        $merged = Join-Path $root 'Windows.winmd'
        if (Test-Path $merged) { return $merged }
        # Newest SDK version first. Skip "Facade": its Windows.winmd carries only
        # type forwarders and compiles to CS1070 "type not found" errors.
        $versions = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
            Sort-Object Name -Descending
        foreach ($version in $versions) {
            $candidate = Join-Path $version.FullName 'Windows.winmd'
            if (Test-Path $candidate) { return $candidate }
        }
    }
    throw 'Windows.winmd not found: install the Windows SDK (Windows Kits\10\UnionMetadata).'
}

$csc = Find-Csc
$framework = Split-Path $csc -Parent

function Build-Helper {
    param(
        [string]$Name,
        [string]$Source,
        [string[]]$References = @()
    )
    if (-not (Test-Path $Source)) { throw "source not found: $Source" }
    $output = Join-Path $PSScriptRoot "$Name.exe"
    Write-Host "building $Name -> $output"
    & $csc /nologo /target:exe /codepage:65001 "/out:$output" $References $Source
    if ($LASTEXITCODE -ne 0) { throw "csc failed for $Name with exit code $LASTEXITCODE" }
    Write-Host "built:   $((Get-Item $output).Length) bytes"
}

Write-Host "csc:    $csc"

# The ATVV helper is the only one that needs WinRT metadata.
if ($Target -eq 'all' -or $Target -eq 'atvv') {
    $winmd = Find-Winmd
    Write-Host "winmd:  $winmd"
    Build-Helper -Name 'atvv-capture' -Source (Join-Path $PSScriptRoot 'atvv-capture.cs') -References @(
        "/r:$winmd",
        "/r:$(Join-Path $framework 'System.Runtime.dll')",
        "/r:$(Join-Path $framework 'System.Runtime.InteropServices.WindowsRuntime.dll')",
        "/r:$(Join-Path $framework 'System.Runtime.WindowsRuntime.dll')"
    )
}

# These two only call user32/kernel32, so the reference set is empty.
if ($Target -eq 'all' -or $Target -eq 'textin') {
    Build-Helper -Name 'textin' -Source (Join-Path $PSScriptRoot 'textin.cs')
}
if ($Target -eq 'all' -or $Target -eq 'globalkey') {
    Build-Helper -Name 'global-key' -Source (Join-Path $PSScriptRoot 'global-key.cs')
}
