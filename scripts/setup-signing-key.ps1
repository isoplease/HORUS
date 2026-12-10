$ErrorActionPreference = "Stop"

# Creates a new Tauri updater signing key for HORUS and wires it into the build:
# - private key:  %USERPROFILE%\.tauri\horus-updater-v2.key (+ .pub)
# - password:     %USERPROFILE%\.tauri\horus-updater-v2.password (DPAPI, current Windows user only)
# - public key:   written to src-tauri\tauri.conf.json (plugins.updater.pubkey)
# Installs signed with a previous key will not accept updates signed with this one.

$projectRoot = Split-Path -Parent $PSScriptRoot
$keyDirectory = Join-Path $env:USERPROFILE ".tauri"
$keyPath = Join-Path $keyDirectory "horus-updater-v2.key"
$publicKeyPath = "$keyPath.pub"
$passwordPath = Join-Path $keyDirectory "horus-updater-v2.password"
$configPath = Join-Path $projectRoot "src-tauri\tauri.conf.json"

if ((Test-Path -LiteralPath $keyPath) -or (Test-Path -LiteralPath $passwordPath)) {
    throw "A signing key already exists in $keyDirectory. Move it away first if you really want to replace it."
}
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    throw "pnpm was not found on PATH. Run 'corepack enable' once in this terminal, then retry."
}

function ConvertTo-PlainText([Security.SecureString] $secure) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$password = ConvertTo-PlainText (Read-Host "New signing key password" -AsSecureString)
$confirmation = ConvertTo-PlainText (Read-Host "Repeat the password" -AsSecureString)
if ($password -ne $confirmation) {
    throw "The passwords do not match."
}
if ($password.Contains('"')) {
    # Windows PowerShell 5.1 does not pass embedded double quotes to native programs reliably.
    throw "Please choose a password without double quote characters."
}
if ($password.Length -lt 8) {
    throw "Use a password with at least 8 characters."
}
$confirmation = $null

New-Item -ItemType Directory -Path $keyDirectory -Force | Out-Null

Push-Location $projectRoot
try {
    & pnpm exec tauri signer generate --ci --write-keys $keyPath --password $password
    if ($LASTEXITCODE -ne 0) {
        throw "Key generation failed with exit code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}
if (-not (Test-Path -LiteralPath $publicKeyPath)) {
    throw "The public key file was not created at $publicKeyPath."
}

# Store the password the same way scripts/package-windows.ps1 reads it.
Add-Type -AssemblyName System.Security
$protectedBytes = [Security.Cryptography.ProtectedData]::Protect(
    [Text.Encoding]::Unicode.GetBytes($password),
    $null,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
)
$password = $null
[IO.File]::WriteAllText($passwordPath, (($protectedBytes | ForEach-Object { $_.ToString("x2") }) -join ""))

$publicKey = (Get-Content -LiteralPath $publicKeyPath -Raw).Trim()
$config = [IO.File]::ReadAllText($configPath)
$pattern = '"pubkey":\s*"[^"]*"'
if ($config -notmatch $pattern) {
    throw "Could not find the updater pubkey entry in $configPath."
}
$evaluator = [Text.RegularExpressions.MatchEvaluator] { param($match) '"pubkey": "' + $publicKey + '"' }
$config = [regex]::Replace($config, $pattern, $evaluator)
[IO.File]::WriteAllText($configPath, $config, [Text.UTF8Encoding]::new($false))

Write-Host ""
Write-Host "New updater signing key created:"
Write-Host "  $keyPath"
Write-Host "  $publicKeyPath"
Write-Host "Password stored for this Windows user at:"
Write-Host "  $passwordPath"
Write-Host "Public key written to src-tauri\tauri.conf.json."
Write-Host ""
Write-Host "IMPORTANT: back up the .key file and your password outside this PC (e.g. a password manager)."
Write-Host "The .password file only works for this Windows user on this PC."
Write-Host "Without the key and password, future updates cannot be signed."
