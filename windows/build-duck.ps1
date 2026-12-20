# Build the tiny Core Audio ducking helper next to this script (Windows only).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $root 'VoiceDuck.cs'
$output = Join-Path $root 'VoiceDuck.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc)) {
  throw 'The .NET Framework 4.x C# compiler (csc.exe) was not found.'
}

# Console subsystem is required: the host communicates with the helper through
# stdin/stdout. The process is own-console-free because the host spawns it with
# stdio pipes and windowsHide.
& $csc /nologo /target:exe /optimize+ /platform:anycpu /debug- "/out:$output" $source
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output "built: $output"
