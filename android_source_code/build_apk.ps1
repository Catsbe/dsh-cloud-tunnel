$ErrorActionPreference = "Stop"

# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less scripts with the ANSI code page.

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$OrigSrcDir = Join-Path $RootDir "app\src\main"
$StageDir = Join-Path $env:TEMP ("dsh-cloud-apk-stage-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$SrcDir = Join-Path $StageDir "main"
$BuildDir = Join-Path $StageDir "build"
$OutDir = Join-Path $RootDir "build-out"

function Resolve-AndroidSdk {
    $candidates = @(
        $env:ANDROID_HOME,
        $env:ANDROID_SDK_ROOT,
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Android\Sdk" }),
        "C:\Android\Sdk"
    ) | Where-Object { $_ -and (Test-Path $_) }
    $picked = $candidates | Select-Object -First 1
    if (-not $picked) {
        throw "Android SDK not found. Please set ANDROID_HOME or ANDROID_SDK_ROOT."
    }
    return $picked
}

function Resolve-JavaBin {
    if ($env:JAVA_HOME -and (Test-Path (Join-Path $env:JAVA_HOME "bin\javac.exe"))) {
        return (Join-Path $env:JAVA_HOME "bin")
    }
    $javacCmd = Get-Command javac -ErrorAction SilentlyContinue
    if ($javacCmd) {
        return (Split-Path -Parent $javacCmd.Source)
    }
    $fallback = @("C:\Program Files\Eclipse Adoptium\jdk-17*\bin", "C:\Program Files\Java\jdk-17*\bin")
    foreach ($pattern in $fallback) {
        $hit = Get-Item $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($hit -and (Test-Path (Join-Path $hit.FullName "javac.exe"))) {
            return $hit.FullName
        }
    }
    throw "JDK 17+ javac not found. Please set JAVA_HOME or add JDK bin to PATH."
}

# Minimal key=value reader for version.properties / signing.properties ('#' starts a comment line).
function Read-PropertiesFile {
    param([string]$Path)
    $props = @{}
    if (-not (Test-Path $Path)) { return $props }
    foreach ($line in (Get-Content $Path -Encoding UTF8)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $idx = $trimmed.IndexOf("=")
        if ($idx -gt 0) {
            $k = $trimmed.Substring(0, $idx).Trim()
            $v = $trimmed.Substring($idx + 1).Trim()
            $props[$k] = $v
        }
    }
    return $props
}

# Single source of truth for the app version.
$VersionFile = Join-Path $RootDir "version.properties"
if (-not (Test-Path $VersionFile)) {
    throw "version.properties not found: $VersionFile"
}
$VersionProps = Read-PropertiesFile $VersionFile
$VersionCode = [string]$VersionProps["versionCode"]
$VersionName = [string]$VersionProps["versionName"]
if ($VersionCode -notmatch '^[1-9][0-9]*$') {
    throw "version.properties: versionCode must be a positive integer (got '$VersionCode')"
}
if ($VersionName -notmatch '^[0-9A-Za-z._-]+$') {
    throw "version.properties: versionName is missing or contains unsupported characters (got '$VersionName')"
}
$ApkName = "DSH-Cloud-V$VersionName.apk"
$OutApk = Join-Path $OutDir $ApkName
$StageOutApk = Join-Path $StageDir $ApkName

# Prefer platforms/android-34/android.jar; otherwise pick the highest NUMERIC API level (not string order).
function Resolve-PlatformJar {
    param([string]$SdkDir)
    $platformsDir = Join-Path $SdkDir "platforms"
    $preferred = Join-Path $platformsDir "android-34\android.jar"
    if (Test-Path $preferred) { return $preferred }
    $best = $null
    $bestLevel = -1
    foreach ($dir in (Get-ChildItem $platformsDir -Directory -ErrorAction SilentlyContinue)) {
        if ($dir.Name -match '^android-(\d+)') {
            $level = [int]$Matches[1]
            $jar = Join-Path $dir.FullName "android.jar"
            if ($level -gt $bestLevel -and (Test-Path $jar)) {
                $best = $jar
                $bestLevel = $level
            }
        }
    }
    if ($best) {
        Write-Host "WARNING: platforms/android-34 not found, using API $bestLevel android.jar instead."
        if ($bestLevel -lt 31) {
            throw "android.jar API $bestLevel is too old (need 31+ for android:dataExtractionRules; install platforms;android-34)."
        }
    }
    return $best
}

# Pick the newest build-tools by numeric version (e.g. 34.0.0 > 9.0.0), ignoring non-numeric folder names.
function Resolve-BuildTools {
    param([string]$SdkDir)
    $best = $null
    $bestVersion = $null
    foreach ($dir in (Get-ChildItem (Join-Path $SdkDir "build-tools") -Directory -ErrorAction SilentlyContinue)) {
        if ($dir.Name -match '^(\d+)\.(\d+)\.(\d+)') {
            $v = [version]("{0}.{1}.{2}" -f [int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
            if (-not $bestVersion -or $v -gt $bestVersion) {
                $best = $dir.FullName
                $bestVersion = $v
            }
        }
    }
    return $best
}

$SdkDir = Resolve-AndroidSdk
$JavaBin = Resolve-JavaBin
$BuildTools = Resolve-BuildTools $SdkDir
$PlatformJar = Resolve-PlatformJar $SdkDir

if (-not $BuildTools -or -not $PlatformJar) {
    throw "Missing Android build-tools or android.jar inside SDK: $SdkDir"
}

$Aapt2 = Join-Path $BuildTools "aapt2.exe"
$D8 = Join-Path $BuildTools "d8.bat"
$ZipAlign = Join-Path $BuildTools "zipalign.exe"
$ApkSigner = Join-Path $BuildTools "apksigner.bat"
$Javac = Join-Path $JavaBin "javac.exe"
$Keytool = Join-Path $JavaBin "keytool.exe"

Write-Host "Version: $VersionName (versionCode $VersionCode)"
Write-Host "Using BuildTools: $BuildTools"
Write-Host "Using PlatformJar: $PlatformJar"
Write-Host "Staging in temp path: $StageDir"

New-Item -ItemType Directory -Force -Path $StageDir, $OutDir, "$BuildDir\compiled-res", "$BuildDir\gen", "$BuildDir\classes", "$BuildDir\dex" | Out-Null
Copy-Item -Recurse -Force $OrigSrcDir $SrcDir

try {
    # 1. Compile & link resources (version comes from version.properties; the manifest has no version attributes)
    & $Aapt2 compile --dir "$SrcDir\res" -o "$BuildDir\res.zip"
    if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

    & $Aapt2 link `
        -o "$BuildDir\unaligned-unsigned.apk" `
        --manifest "$SrcDir\AndroidManifest.xml" `
        -I $PlatformJar `
        --java "$BuildDir\gen" `
        --min-sdk-version 24 `
        --target-sdk-version 34 `
        --version-code $VersionCode `
        --version-name $VersionName `
        -R "$BuildDir\res.zip" `
        --auto-add-overlay
    if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

    $Utf8NoBom = New-Object System.Text.UTF8Encoding $false

    # 2. Collect Java sources and compile
    $JavaFiles = @()
    $JavaFiles += Get-ChildItem "$BuildDir\gen" -Filter "*.java" -Recurse | Select-Object -ExpandProperty FullName
    $JavaFiles += Get-ChildItem "$SrcDir\java" -Filter "*.java" -Recurse | Select-Object -ExpandProperty FullName
    $SourcesTxt = Join-Path $BuildDir "sources.txt"
    [System.IO.File]::WriteAllLines($SourcesTxt, ($JavaFiles | ForEach-Object { '"' + ($_ -replace '\\', '\\') + '"' }), $Utf8NoBom)

    & $Javac -encoding UTF-8 -source 1.8 -target 1.8 -Xlint:deprecation -cp $PlatformJar -d "$BuildDir\classes" "@$SourcesTxt"
    if ($LASTEXITCODE -ne 0) { throw "javac failed" }

    # 3. Dex classes
    $ClassFiles = Get-ChildItem "$BuildDir\classes" -Filter "*.class" -Recurse | Select-Object -ExpandProperty FullName
    $ClassesTxt = Join-Path $BuildDir "classes.txt"
    [System.IO.File]::WriteAllLines($ClassesTxt, ($ClassFiles | ForEach-Object { $_ -replace '\\', '/' }), $Utf8NoBom)

    & $D8 --min-api 24 --lib $PlatformJar --output "$BuildDir\dex" "@$ClassesTxt"
    if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

    # 4. Inject classes.dex into APK zip without altering resources.arsc alignment/compression
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $UnalignedApk = Join-Path $BuildDir "unaligned-unsigned.apk"
    $Zip = [System.IO.Compression.ZipFile]::Open($UnalignedApk, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($Zip, "$BuildDir\dex\classes.dex", "classes.dex", [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
    } finally {
        $Zip.Dispose()
    }

    # 5. Zipalign
    $AlignedUnsigned = Join-Path $BuildDir "aligned-unsigned.apk"
    & $ZipAlign -f -p 4 $UnalignedApk $AlignedUnsigned
    if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

    # 6. Resolve signing keystore:
    #    env vars / signing.properties (release key)  >  standard Android debug keystore (fixed, same as Android Studio)
    $SigningProps = Read-PropertiesFile (Join-Path $RootDir "signing.properties")
    $KeystorePath = if ($env:DSH_KEYSTORE_PATH) { $env:DSH_KEYSTORE_PATH } elseif ($SigningProps["keystorePath"]) { $SigningProps["keystorePath"] } else { "" }
    $KsPass = if ($env:DSH_KEYSTORE_PASS) { $env:DSH_KEYSTORE_PASS } elseif ($SigningProps["keystorePass"]) { $SigningProps["keystorePass"] } else { "" }
    $KeyAlias = if ($env:DSH_KEY_ALIAS) { $env:DSH_KEY_ALIAS } elseif ($SigningProps["keyAlias"]) { $SigningProps["keyAlias"] } else { "dshdebug" }
    $KeyPass = if ($env:DSH_KEY_PASS) { $env:DSH_KEY_PASS } elseif ($SigningProps["keyPass"]) { $SigningProps["keyPass"] } else { $KsPass }

    if ($KeystorePath) {
        if (-not (Test-Path $KeystorePath)) {
            throw "Configured signing keystore not found: $KeystorePath (fix signing.properties / DSH_KEYSTORE_PATH, or remove it to use the debug keystore)"
        }
        $StageKs = Join-Path $StageDir "signing-input.jks"
        Copy-Item -Force $KeystorePath $StageKs
        $KeystoreToSign = $StageKs
        Write-Host "Signing with configured release keystore (alias: $KeyAlias)"
    } else {
        $UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath("UserProfile") }
        $DebugKeystore = Join-Path $UserHome ".android\debug.keystore"
        $KsPass = "android"
        $KeyPass = "android"
        $KeyAlias = "androiddebugkey"
        if (-not (Test-Path $DebugKeystore)) {
            Write-Host "Standard Android debug keystore not found; creating it once: $DebugKeystore"
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $DebugKeystore) | Out-Null
            # keytool writes progress/warnings to stderr; with "Stop" some hosts turn that into a terminating
            # NativeCommandError. Relax locally and judge success only by the exit code.
            $PrevErrorAction = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $Keytool -genkeypair -v `
                    -keystore $DebugKeystore `
                    -alias $KeyAlias `
                    -keyalg RSA `
                    -keysize 2048 `
                    -validity 10000 `
                    -storepass $KsPass `
                    -keypass $KeyPass `
                    -dname "CN=Android Debug,O=Android,C=US"
                $KeytoolExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $PrevErrorAction
            }
            if ($KeytoolExit -ne 0) { throw "keytool failed to create the debug keystore (exit code $KeytoolExit)" }
        }
        $KeystoreToSign = $DebugKeystore
        Write-Host "No release keystore configured; signing with the standard Android debug keystore: $DebugKeystore"
    }

    # 7. Sign APK (v1 + v2 + v3)
    & $ApkSigner sign `
        --ks $KeystoreToSign `
        --ks-key-alias $KeyAlias `
        --ks-pass "pass:$KsPass" `
        --key-pass "pass:$KeyPass" `
        --v1-signing-enabled true `
        --v2-signing-enabled true `
        --v3-signing-enabled true `
        --out $StageOutApk `
        $AlignedUnsigned
    if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }

    # 8. Verify alignment & APK signature
    & $ZipAlign -c -p 4 $StageOutApk
    if ($LASTEXITCODE -ne 0) { throw "zipalign check failed" }

    & $ApkSigner verify --print-certs $StageOutApk
    if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

    Copy-Item -Force $StageOutApk $OutApk
    Write-Host "`nSUCCESS: Built signed APK -> $OutApk ($((Get-Item $OutApk).Length) bytes)"
} finally {
    if (Test-Path $StageDir) {
        Remove-Item -Recurse -Force $StageDir -ErrorAction SilentlyContinue
    }
}
