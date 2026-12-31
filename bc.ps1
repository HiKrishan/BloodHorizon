# BloodHorizon toolchain wrapper: wires the local xwin SDK + LLVM into the environment,
# then forwards arguments to the Blood compiler (default verb: run).
# Paths can be overridden with BC_SPLAT (xwin SDK root), BC_BLOOD (blood.exe) and BC_LLVM_BIN.
param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $Rest)
$ErrorActionPreference = 'Continue'
$root = if ($env:BC_SPLAT) { $env:BC_SPLAT } else { 'D:\Unity\Temp\opencode\xwin\splat' }
$llvm = if ($env:BC_LLVM_BIN) { $env:BC_LLVM_BIN } else { 'C:\Program Files\LLVM\bin' }
$env:LIB = "$root\crt\lib\x86_64;$root\sdk\lib\um\x86_64;$root\sdk\lib\ucrt\x86_64"
$env:INCLUDE = "$root\crt\include;$root\sdk\include\um;$root\sdk\include\ucrt;$root\sdk\include\shared"
$env:PATH = "$llvm;$env:PATH"
$blood = if ($env:BC_BLOOD) { $env:BC_BLOOD } else { 'C:\Users\dell\AppData\Local\Programs\Blood\bin\blood.exe' }
Push-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
try {
    if ($Rest.Count -eq 0) { $Rest = @('run') }
    if ($Rest[0] -eq 'build-exe') {
        $out = if ($Rest.Count -gt 1) { $Rest[1] } else { 'bin\bloodhorizon.exe' }
        $mode = if ($Rest.Count -gt 2) { $Rest[2] } else { '--release' }
        & $blood build bloodhorizon.main -o $out --emit exe $mode 2>&1
    } elseif ($Rest[0] -eq 'build-launcher') {
        $mode = if ($Rest.Count -gt 1) { $Rest[1] } else { '--release' }
        & $blood build bloodhorizon.launcher.main -o 'bin\bloodhorizon-launcher.exe' --emit exe $mode 2>&1
    } elseif ($Rest[0] -eq 'runargs') {
        $mode = if ($env:BC_RELEASE -eq '1') { '--release' } else { '--dev' }
        $progArgs = @()
        if ($Rest.Count -gt 1) { $progArgs = $Rest[1..($Rest.Count - 1)] }
        & $blood run $mode bloodhorizon.main -- @progArgs 2>&1
    } else {
        & $blood @Rest 2>&1
    }
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $code
