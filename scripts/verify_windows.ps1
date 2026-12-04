param(
    [Parameter(Mandatory = $true)][string]$Package,
    [Parameter(Mandatory = $true)][string]$Version,
    [ValidateSet('basic', 'enhanced')][string]$Edition = 'basic',
    [string]$AlternatePackage,
    [Parameter(Mandatory = $true)][string]$Logs
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This acceptance check requires Windows.' }
if (-not [Environment]::Is64BitProcess) { throw 'Run this acceptance check in a native 64-bit PowerShell process.' }
$Package = (Resolve-Path -LiteralPath $Package).Path
$Version = $Version -replace '^v', ''
$Logs = [IO.Path]::GetFullPath($Logs)
$null = New-Item -ItemType Directory -Path $Logs -Force
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\AGY Lab'
$executable = Join-Path $installDir 'Antigravity Lab.exe'
$uninstaller = Join-Path $installDir 'Uninstall.exe'
$owner = Join-Path $installDir '.agy-lab-owner.json'
$shortcut = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\AGY Lab\Antigravity Lab.lnk'
$registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$uninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\com.local.agy-lab'
$protocolKey = 'Software\Classes\agy-lab'
$script:appProcess = $null
$sentinels = @()
$transcribing = $false

function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
function Read-Registration([string]$Path) {
    $key = $registry.OpenSubKey($Path)
    if ($null -eq $key) { return $null }
    try {
        $values = @{}
        foreach ($name in $key.GetValueNames()) { $values[$name] = $key.GetValue($name) }
        return $values
    } finally { $key.Dispose() }
}
function Wait-Until([scriptblock]$Condition, [string]$Description, [int]$Seconds = 120) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out waiting for $Description"
}
function Invoke-Setup([string]$Step, [bool]$ExpectSuccess = $true, [string]$InstallerPath = $Package) {
    $env:AGY_LAB_INSTALL_LOG = Join-Path $Logs ($Step + '.log')
    $process = Start-Process -FilePath $InstallerPath -ArgumentList '/S' -PassThru -Wait
    $process.Refresh()
    Write-Host "$Step installer exit code: $($process.ExitCode)"
    if ($ExpectSuccess) { Assert ($process.ExitCode -eq 0) "$Step installer failed; see maintenance log." }
    else { Assert ($process.ExitCode -ne 0) "$Step unexpectedly replaced a protected installation." }
}
function Check-Installed([string]$ExpectedVersion = $Version, [string]$LogPrefix = 'installed', [string]$ExpectedEdition = $Edition) {
    Assert (Test-Path -LiteralPath $executable -PathType Leaf) 'Installed application is missing.'
    Assert (Test-Path -LiteralPath $uninstaller -PathType Leaf) 'Installed uninstaller is missing.'
    $state = Get-Content -LiteralPath $owner -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert ($state.id -ceq 'com.local.agy-lab' -and $state.version -ceq $ExpectedVersion) 'Ownership/version metadata differs.'
    $payload = Get-Content -LiteralPath (Join-Path $installDir '.agy-lab-payload.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert ($payload.edition -ceq $ExpectedEdition) "Installed package edition differs: expected $ExpectedEdition."
    Assert ($state.installDir -ieq $installDir) 'Installer used an unexpected destination.'
    foreach ($entry in @($state.files)) {
        $path = Join-Path $installDir $entry.path.Replace('/', '\')
        Assert ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ieq $entry.sha256) "Installed file hash differs: $path"
    }
    if ($LogPrefix -cne 'synthetic-old') {
        & python (Join-Path $PSScriptRoot 'verify_features.py') --app $installDir --edition $ExpectedEdition
        Assert ($LASTEXITCODE -eq 0) 'Installed release feature payload differs.'
    }
    $uninstall = Read-Registration $uninstallKey
    Assert ($null -ne $uninstall -and $uninstall['AGYLabOwner'] -ceq 'com.local.agy-lab') 'HKCU uninstall ownership is missing.'
    Assert ($uninstall['DisplayVersion'] -ceq $ExpectedVersion -and $uninstall['InstallLocation'] -ieq $installDir) 'HKCU uninstall metadata differs.'
    Assert ($uninstall['AppUserModelID'] -ceq 'com.local.agy-lab') 'The existing AppUserModelID was not retained.'
    Assert ($uninstall['UninstallString'] -ceq ('"' + $uninstaller + '"')) 'Uninstall command is not quoted correctly.'
    $protocol = Read-Registration $protocolKey
    Assert ($null -ne $protocol -and $protocol.ContainsKey('URL Protocol')) 'agy-lab URL protocol is missing.'
    Assert ($protocol['AGYLabOwner'] -ceq 'com.local.agy-lab') 'Protocol ownership is missing.'
    $command = Read-Registration ($protocolKey + '\shell\open\command')
    Assert ($command[''] -ceq ('"' + $executable + '" "%1"')) 'agy-lab callback command does not preserve the URI argument.'
    Assert (Test-Path -LiteralPath $shortcut -PathType Leaf) 'Start menu shortcut is missing.'
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($shortcut)
    Assert ($link.TargetPath -ieq $executable) 'Start menu shortcut targets another executable.'
    $application = New-Object -ComObject Shell.Application
    $folder = $application.NameSpace((Split-Path -Parent $shortcut))
    $item = $folder.ParseName([IO.Path]::GetFileName($shortcut))
    Assert ($item.ExtendedProperty('System.AppUserModel.ID') -ceq 'com.local.agy-lab') 'Start menu AppUserModelID differs.'
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($item) | Out-Null
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($folder) | Out-Null
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($application) | Out-Null
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) | Out-Null
    [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null
    $uninstall | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Logs ($LogPrefix + '-registry.json')) -Encoding UTF8
    Copy-Item -LiteralPath $owner -Destination (Join-Path $Logs ($LogPrefix + '-owner.json')) -Force
}
function Check-Sentinels {
    foreach ($sentinel in $sentinels) {
        Assert (Test-Path -LiteralPath $sentinel.path -PathType Leaf) "User data was removed: $($sentinel.path)"
        Assert ((Get-FileHash -LiteralPath $sentinel.path -Algorithm SHA256).Hash -ceq $sentinel.hash) "User data was changed: $($sentinel.path)"
    }
}
function Close-TestApplication {
    if ($null -eq $script:appProcess) { return }
    $script:appProcess.Refresh()
    if (-not $script:appProcess.HasExited) {
        $null = $script:appProcess.CloseMainWindow()
        if (-not $script:appProcess.WaitForExit(10000)) {
            # Only the process started by this clean-run acceptance check, and
            # its children, may be terminated by the verifier (never installer).
            & taskkill.exe /PID $script:appProcess.Id /T /F | Out-Host
        }
    }
    Wait-Until {
        @(Get-CimInstance Win32_Process | Where-Object {
            $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installDir + '\', [StringComparison]::OrdinalIgnoreCase)
        }).Count -eq 0
    } 'the smoke-test application and language server to exit' 30
    $script:appProcess = $null
}
function Start-TestApplication([string]$Step, [string]$CurrentEdition, [bool]$ExpectDisabled = $false) {
    $stdout = Join-Path $Logs ($Step + '-stdout.log')
    $stderr = Join-Path $Logs ($Step + '-stderr.log')
    $electronLog = Join-Path $Logs ($Step + '-electron.log')
    $script:appProcess = Start-Process -FilePath $executable -ArgumentList @('--enable-logging=file', ('--log-file="' + $electronLog + '"')) -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    Wait-Until {
        $script:appProcess.Refresh()
        Assert (-not $script:appProcess.HasExited) 'The application exited before displaying its unauthenticated window.'
        $script:appProcess.MainWindowHandle -ne [IntPtr]::Zero
    } 'the unauthenticated application window' 60
    Start-Sleep -Seconds 8
    $script:appProcess.Refresh()
    Assert (-not $script:appProcess.HasExited) 'The application exited during the unauthenticated smoke check.'
    Write-Host ('Smoke window title: ' + $script:appProcess.MainWindowTitle)
    $arguments = @('--app', $installDir, '--edition', $CurrentEdition, '--profile', (Join-Path $env:APPDATA 'AGY Lab'),
        '--startup-log', $stdout, '--startup-log', $stderr, '--startup-log', $electronLog,
        ('--window-title=' + $script:appProcess.MainWindowTitle))
    if ($CurrentEdition -eq 'enhanced') {
        $arguments += $(if ($ExpectDisabled) { '--expect-disabled' } else { '--expect-enabled' })
    }
    & python (Join-Path $PSScriptRoot 'verify_features.py') @arguments
    Assert ($LASTEXITCODE -eq 0) 'Installed feature payload or first-start setup differs.'
}
function Invoke-Uninstall([string]$Step, [bool]$ExpectSuccess = $true) {
    $env:AGY_LAB_INSTALL_LOG = Join-Path $Logs ($Step + '.log')
    $arguments = '/S'
    if (-not $ExpectSuccess) {
        # NSIS normally exits its launcher after starting a temporary copy.
        # For refusal checks, keep the real uninstaller in place so its exit
        # code is observed. _?= must be last and unquoted, including spaces.
        $arguments += ' _?=' + $installDir
    }
    $process = Start-Process -FilePath $uninstaller -ArgumentList $arguments -PassThru -Wait
    $process.Refresh()
    Write-Host "$Step uninstaller exit code: $($process.ExitCode)"
    if (-not $ExpectSuccess) {
        Assert ($process.ExitCode -ne 0) 'Uninstaller did not report refusal while the application was running.'
        Assert (Test-Path -LiteralPath $owner -PathType Leaf) 'Refused uninstall changed installation ownership.'
        return
    }
    Assert ($process.ExitCode -eq 0) 'Uninstaller returned failure.'
    # NSIS may have executed a temporary uninstaller child. Observe completed
    # state as well as waiting for the process tree before declaring success.
    Wait-Until {
        -not (Test-Path -LiteralPath $uninstaller) -and $null -eq (Read-Registration $uninstallKey)
    } 'uninstaller child and current-user registration removal'
}

try {
    $null = Start-Transcript -LiteralPath (Join-Path $Logs 'verification.log') -Append
    $transcribing = $true
    Assert (-not (Test-Path -LiteralPath $installDir)) 'Acceptance requires a clean runner without an existing AGY Lab installation.'
    Assert ($null -eq (Read-Registration $uninstallKey)) 'Existing uninstall registration must be preserved; use a clean runner.'
    Assert ($null -eq (Read-Registration $protocolKey)) 'Existing protocol registration must be preserved; use a clean runner.'
    Assert (-not (Test-Path -LiteralPath $shortcut)) 'Existing Start menu shortcut must be preserved; use a clean runner.'
    $info = (Get-Item -LiteralPath $Package).VersionInfo
    Assert ($info.ProductVersion -ceq $Version -and $info.ProductName -ceq 'Antigravity Lab') 'Installer PE version metadata differs.'
    $info | Format-List ProductName, ProductVersion, FileVersion, CompanyName | Out-String | Set-Content -LiteralPath (Join-Path $Logs 'package-metadata.txt')
    Assert (-not [string]::IsNullOrWhiteSpace($env:AGY_NSIS_COMPILER)) 'AGY_NSIS_COMPILER must point to the pinned NSIS 3.13 compiler.'
    $fixtureDirectory = Join-Path $Logs ('upgrade-fixture-' + [Guid]::NewGuid().ToString('N'))
    $fixtureVersion = '0.0.0-0'
    $fixturePackage = Join-Path $fixtureDirectory 'agy-lab-0.0.0-0-windows-x64-setup.exe'
    & python (Join-Path $PSScriptRoot 'package_windows.py') --upgrade-fixture --output $fixtureDirectory --makensis $env:AGY_NSIS_COMPILER |
        Tee-Object -FilePath (Join-Path $Logs 'upgrade-fixture-build.log')
    Assert ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $fixturePackage -PathType Leaf)) 'Could not compile the synthetic old installer with NSIS 3.13.'
    $fixtureInfo = (Get-Item -LiteralPath $fixturePackage).VersionInfo
    Assert ($fixtureInfo.ProductVersion -ceq $fixtureVersion) 'Synthetic old installer version metadata differs.'
    Write-Host "Synthetic payload upgrade: $fixtureVersion -> $Version. Dummy fixture executables will never be launched."
    if ($Version -ceq $fixtureVersion) {
        Write-Host 'Release identity equals the fixture version; this checks replacement of a different synthetic payload at the same version.'
    }

    foreach ($dataRoot in @((Join-Path $env:APPDATA 'AGY Lab'), (Join-Path $env:LOCALAPPDATA 'AGY Lab'))) {
        $null = New-Item -ItemType Directory -Path $dataRoot -Force
        $path = Join-Path $dataRoot ('release-check-' + [Guid]::NewGuid().ToString('N') + '.sentinel')
        [IO.File]::WriteAllText($path, 'User data must survive installation, upgrade and uninstall.')
        $sentinels += [pscustomobject]@{ path = $path; hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
    }
    # An arbitrary directory with the chosen name must not be overwritten.
    $null = New-Item -ItemType Directory -Path $installDir -Force
    $foreign = Join-Path $installDir 'foreign-file.txt'
    [IO.File]::WriteAllText($foreign, 'not owned by AGY Lab')
    $foreignHash = (Get-FileHash -LiteralPath $foreign -Algorithm SHA256).Hash
    Invoke-Setup 'refuse-unowned-directory' $false
    Assert ((Get-FileHash -LiteralPath $foreign -Algorithm SHA256).Hash -ceq $foreignHash) 'Unowned directory contents changed.'
    Assert (-not (Test-Path -LiteralPath $owner)) 'An unowned directory was claimed.'
    Remove-Item -LiteralPath $foreign
    [IO.Directory]::Delete($installDir)

    Invoke-Setup 'install-synthetic-old-version' $true $fixturePackage
    Wait-Until { Test-Path -LiteralPath $owner -PathType Leaf } 'installation ownership commit'
    Check-Installed $fixtureVersion 'synthetic-old' 'basic'
    Check-Sentinels
    $obsoleteOwned = Join-Path $installDir 'resources\upgrade-fixture\obsolete-owned.sentinel'
    Assert (Test-Path -LiteralPath $obsoleteOwned -PathType Leaf) 'Synthetic old installer did not install its obsolete owned file.'
    $oldExecutableHash = (Get-FileHash -LiteralPath $executable -Algorithm SHA256).Hash
    # This file is intentionally absent from the old ownership inventory. It
    # must survive both the payload upgrade and subsequent removal.
    $extra = Join-Path $installDir 'user-added.sentinel'
    [IO.File]::WriteAllText($extra, 'unknown installation file must survive upgrade and uninstall')
    $extraHash = (Get-FileHash -LiteralPath $extra -Algorithm SHA256).Hash

    Invoke-Setup 'upgrade-from-synthetic-old-version'
    Check-Installed $Version 'upgraded'
    Assert (-not (Test-Path -LiteralPath $obsoleteOwned)) 'Upgrade retained an obsolete file owned by the preceding installer.'
    Assert ((Get-FileHash -LiteralPath $executable -Algorithm SHA256).Hash -cne $oldExecutableHash) 'Upgrade did not replace the dummy executable with the release application.'
    Assert ((Get-FileHash -LiteralPath $extra -Algorithm SHA256).Hash -ceq $extraHash) 'Upgrade changed an unknown installation file.'
    Check-Sentinels
    Invoke-Setup 'reinstall'
    Check-Installed $Version 'reinstalled'
    Assert (-not (Test-Path -LiteralPath $obsoleteOwned)) 'Reinstall restored an obsolete synthetic file.'
    Assert ((Get-FileHash -LiteralPath $extra -Algorithm SHA256).Hash -ceq $extraHash) 'Reinstall changed an unknown installation file.'
    Check-Sentinels

    Start-TestApplication 'startup' $Edition
    Invoke-Setup 'refuse-running-application' $false
    $script:appProcess.Refresh()
    Assert (-not $script:appProcess.HasExited) 'The installer terminated the running application.'
    Invoke-Uninstall 'refuse-running-uninstall' $false
    $script:appProcess.Refresh()
    Assert (-not $script:appProcess.HasExited) 'The uninstaller terminated the running application.'
    Close-TestApplication

    if ($AlternatePackage) {
        Assert ($Edition -ceq 'basic') 'Edition replacement starts from the basic edition.'
        Invoke-Setup 'switch-to-enhanced' $true $AlternatePackage
        Check-Installed $Version 'enhanced' 'enhanced'
        Start-TestApplication 'enhanced-startup' 'enhanced'
        Close-TestApplication
        $configFile = Join-Path $env:APPDATA 'AGY Lab\gemini\config\config.json'
        $config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $config.sidecars.'agy-context-speed/monitor'.enabled = $false
        $config | ConvertTo-Json -Depth 64 | Set-Content -LiteralPath $configFile -Encoding UTF8
        $pluginDirectory = Join-Path $env:APPDATA 'AGY Lab\gemini\config\plugins\agy-context-speed'
        [IO.File]::WriteAllText((Join-Path $pluginDirectory 'user-added.sentinel'), 'Retain user changes across editions.')
        foreach ($path in @($configFile) + @(Get-ChildItem -LiteralPath $pluginDirectory -File -Recurse | ForEach-Object FullName)) {
            $sentinels += [pscustomobject]@{ path = $path; hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
        }
        Start-TestApplication 'enhanced-disabled' 'enhanced' $true
        Close-TestApplication
        Check-Sentinels
        Invoke-Setup 'switch-to-basic' $true $Package
        Check-Installed $Version 'basic-after-enhanced' 'basic'
        Start-TestApplication 'basic-after-enhanced' 'basic'
        Close-TestApplication
        Check-Sentinels
    }

    # The unknown file inserted before the synthetic upgrade must still survive
    # uninstall, just like the external user data checked at every stage.
    Assert ((Get-FileHash -LiteralPath $extra -Algorithm SHA256).Hash -ceq $extraHash) 'Smoke check changed an unknown installation file.'
    Invoke-Uninstall 'uninstall'
    Assert ($null -eq (Read-Registration $protocolKey)) 'Protocol registration remains after uninstall.'
    Assert (-not (Test-Path -LiteralPath $shortcut)) 'Start menu shortcut remains after uninstall.'
    Assert (-not (Test-Path -LiteralPath $executable)) 'Application remains after uninstall.'
    Assert (-not (Test-Path -LiteralPath $owner)) 'Ownership marker remains after uninstall.'
    Assert ((Get-FileHash -LiteralPath $extra -Algorithm SHA256).Hash -ceq $extraHash) 'Uninstaller removed an unknown installation file.'
    Check-Sentinels
    Remove-Item -LiteralPath $extra
    [IO.Directory]::Delete($installDir)
    [ordered]@{ version = $Version; edition = $Edition; editionRoundTrip = [bool]$AlternatePackage; platform = 'windows-x64'; install = 'passed'; upgrade = 'passed'; reinstall = 'passed';
        syntheticUpgrade = $true; upgradeFromVersion = $fixtureVersion; obsoleteOwnedFileRemoved = 'passed';
        runningApplicationRefused = 'passed'; runningUninstallRefused = 'passed'; unauthenticatedWindow = 'passed'; protocol = 'passed';
        uninstall = 'passed'; userDataPreserved = 'passed'; unknownFilesPreserved = 'passed' } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Logs 'result.json') -Encoding UTF8
    Write-Host 'Windows package acceptance passed. Real account sign-in was not exercised.'
} finally {
    try { Close-TestApplication } catch { Write-Warning $_.Exception.Message }
    foreach ($sentinel in $sentinels) {
        if ($sentinel.path -like '*\gemini\config\*') { continue }
        if (Test-Path -LiteralPath $sentinel.path -PathType Leaf) {
            if ((Get-FileHash -LiteralPath $sentinel.path -Algorithm SHA256).Hash -ceq $sentinel.hash) {
                Remove-Item -LiteralPath $sentinel.path
            }
        }
    }
    Remove-Item Env:AGY_LAB_INSTALL_LOG -ErrorAction SilentlyContinue
    $registry.Dispose()
    if ($transcribing) { Stop-Transcript | Out-Null }
}
