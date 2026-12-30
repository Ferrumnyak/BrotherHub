#requires -Version 7.0
# Проверочная сборка Windows x64. Запускать через pwsh -File.
[CmdletBinding()]
param(
    [switch]$SkipInstall,
    [switch]$UseLocalTools
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Для сборки с другой ОС запусти Windows x64 в GitHub Actions.' }
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

function Invoke-BuildStep([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $Arguments завершился с кодом $LASTEXITCODE" }
}

# Не зависеть от глобальных переопределений каталога Cargo или архитектуры.
$env:CARGO_TARGET_DIR = Join-Path $root 'target'
Remove-Item Env:CARGO_BUILD_TARGET -ErrorAction SilentlyContinue
if ($UseLocalTools) {
    # Необязательный, уже распакованный комплект MSVC и SDK на машине разработчика.
    $base = Join-Path $root 'target/local-win-tools'
    $vc = (Get-ChildItem "$base/tools/VC/Tools/MSVC" -Directory |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
    $sdk = (Get-ChildItem "$base/tools/c/Include" -Directory |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
    $env:RC = "$base/rc-x64/rc.exe"
    foreach ($file in @($env:RC, "$vc/bin/Hostx64/x64/link.exe", "$vc/bin/Hostx64/x64/cl.exe",
            "$vc/lib/x64/msvcrt.lib", "$base/tools/c/um/x64/kernel32.lib", "$sdk/um/windows.h")) {
        if (-not (Test-Path -LiteralPath $file)) { throw "Неполный комплект, нет $file" }
    }
    $env:PATH = "$base\rc-x64;$vc\bin\Hostx64\x64;$env:PATH"
    $env:LIB = "$vc\lib\x64;$base\tools\c\um\x64;$base\tools\c\ucrt\x64"
    $env:INCLUDE = "$vc\include;$sdk\ucrt;$sdk\shared;$sdk\um;$sdk\winrt"
}

if ((rustc -vV) -notcontains 'host: x86_64-pc-windows-msvc') {
    throw 'Нужен Rust x64 MSVC. См. AGENTS.md.'
}
if (-not $SkipInstall) {
    Invoke-BuildStep npm.cmd @('--prefix', 'app', 'ci', '--no-audit', '--no-fund')
}
Invoke-BuildStep npm.cmd @('--prefix', 'app', 'test')
Invoke-BuildStep cargo @('test', '--locked', '-p', 'brotherwatch', '--lib')
Invoke-BuildStep npm.cmd @('--prefix', 'app', 'run', 'tauri', '--', 'build', '--ci', '--no-bundle', '--', '--locked')

$exe = Join-Path $root 'target/release/brotherwatch.exe'
# Проверяем тип процессора в PE, чтобы ошибочная сборка не ушла в артефакт.
$reader = [IO.BinaryReader]::new([IO.File]::OpenRead($exe))
try {
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
        throw 'Ожидался файл EXE для Windows x64.'
    }
} finally {
    $reader.Dispose()
}

$version = (Get-Content 'app/src-tauri/tauri.conf.json' -Raw | ConvertFrom-Json).version
$out = "release/checks/BrotherHub-$version-windows-x64-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory -Path $out | Out-Null
Copy-Item -LiteralPath $exe -Destination "$out/BrotherHub.exe"
Copy-Item -LiteralPath 'docs/THIRD-PARTY.md', 'docs/CINEMA.md' -Destination $out
$hash = (Get-FileHash -LiteralPath "$out/BrotherHub.exe" -Algorithm SHA256).Hash
"$hash  BrotherHub.exe" | Set-Content -LiteralPath "$out/SHA256.txt" -Encoding ascii
Write-Host "Готово: $root/$out/BrotherHub.exe"
if ($env:GITHUB_OUTPUT) { "folder=$out" | Add-Content -LiteralPath $env:GITHUB_OUTPUT }
