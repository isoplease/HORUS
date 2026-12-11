$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $projectRoot "src-tauri\tauri.conf.json"
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$version = $config.version
$releaseNotesPath = Join-Path $projectRoot "docs\release-notes\v$version.md"
$signingKeyPath = Join-Path $env:USERPROFILE ".tauri\horus-updater-v2.key"
$signingPasswordPath = Join-Path $env:USERPROFILE ".tauri\horus-updater-v2.password"

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    throw "pnpm was not found on PATH. Run 'corepack enable' once in this terminal, then retry."
}

if (-not (Test-Path -LiteralPath $signingKeyPath)) {
    throw "Updater signing key was not found at $signingKeyPath. Copy it from your backup, or run scripts/setup-signing-key.ps1 only if the key is lost."
}

# The .password file is DPAPI-protected for the Windows user that created it. On another
# PC (or if it is missing) ask for the password instead of failing.
$signingPassword = $null
if (Test-Path -LiteralPath $signingPasswordPath) {
    try {
        $encryptedPasswordHex = (Get-Content -LiteralPath $signingPasswordPath -Raw).Trim()
        $encryptedPasswordBytes = [byte[]]::new($encryptedPasswordHex.Length / 2)
        for ($index = 0; $index -lt $encryptedPasswordHex.Length; $index += 2) {
            $encryptedPasswordBytes[$index / 2] = [Convert]::ToByte($encryptedPasswordHex.Substring($index, 2), 16)
        }
        Add-Type -AssemblyName System.Security
        $passwordBytes = [Security.Cryptography.ProtectedData]::Unprotect(
            $encryptedPasswordBytes,
            $null,
            [Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $signingPassword = [Text.Encoding]::Unicode.GetString($passwordBytes)
        $passwordBytes = $null
    }
    catch {
        Write-Host "The stored signing password cannot be opened by this Windows user."
    }
}
if (-not $signingPassword) {
    $securePassword = Read-Host "Updater signing key password" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
    try { $signingPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
$env:TAURI_SIGNING_PRIVATE_KEY = $signingKeyPath
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $signingPassword
$signingPassword = $null

Push-Location $projectRoot
try {
    & pnpm exec tauri build --bundles nsis
    if ($LASTEXITCODE -ne 0) {
        throw "Tauri build failed with exit code $LASTEXITCODE."
    }

    $bundleDirectory = Join-Path $projectRoot "src-tauri\target\release\bundle\nsis"
    $sourceInstaller = Get-ChildItem -LiteralPath $bundleDirectory -Filter "*_${version}_x64-setup.exe" |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1

    if (-not $sourceInstaller) {
        throw "No NSIS installer was produced for version $version."
    }

    $sourceSignature = Get-Item -LiteralPath "$($sourceInstaller.FullName).sig" -ErrorAction Stop

    $installerDirectory = Join-Path $projectRoot "installer"
    New-Item -ItemType Directory -Path $installerDirectory -Force | Out-Null
    $destination = Join-Path $installerDirectory $sourceInstaller.Name
    $signatureDestination = "$destination.sig"
    Copy-Item -LiteralPath $sourceInstaller.FullName -Destination $destination -Force
    Copy-Item -LiteralPath $sourceSignature.FullName -Destination $signatureDestination -Force

    $signature = (Get-Content -LiteralPath $signatureDestination -Raw).Trim()
    $releaseUrl = "https://github.com/isoplease/HORUS/releases/download/v$version/$($sourceInstaller.Name)"
    $notes = "HORUS v$version"
    if (Test-Path -LiteralPath $releaseNotesPath) {
        $notes = (Get-Content -LiteralPath $releaseNotesPath -Raw -Encoding UTF8).Trim()
    }
    $manifest = [ordered]@{
        version = $version
        notes = $notes
        pub_date = (Get-Date).ToUniversalTime().ToString("o")
        platforms = [ordered]@{
            "windows-x86_64" = [ordered]@{
                signature = $signature
                url = $releaseUrl
            }
        }
    } | ConvertTo-Json -Depth 5
    $manifestPath = Join-Path $installerDirectory "latest.json"
    [IO.File]::WriteAllText($manifestPath, $manifest, [Text.UTF8Encoding]::new($false))

    Get-ChildItem -LiteralPath $installerDirectory -File |
        Where-Object {
            ($_.Extension -eq ".exe" -and $_.FullName -ne $destination) -or
            ($_.Name -like "*.exe.sig" -and $_.FullName -ne $signatureDestination)
        } |
        Remove-Item -Force

    Write-Host "Installer copied to: $destination"
    Write-Host "Updater signature copied to: $signatureDestination"
    Write-Host "Updater manifest created at: $manifestPath"
    Write-Host ""
    Write-Host "Upload these three files to the GitHub Release tagged v${version}:"
    Write-Host "  $destination"
    Write-Host "  $signatureDestination"
    Write-Host "  $manifestPath"
}
finally {
    Pop-Location
}
