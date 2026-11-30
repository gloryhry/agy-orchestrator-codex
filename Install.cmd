@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
set "AGY_INSTALLER_ROOT=%~dp0"
set "AGY_BOOTSTRAP_PYTHON=%~dp0build\installer-python-3.13.17\python.exe"

where py.exe >nul 2>&1
if errorlevel 1 goto check_python
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 goto check_python
py -3 -X utf8 "%~dp0scripts\install.py" %*
set "AGY_INSTALL_RESULT=%errorlevel%"
goto finished

:check_python
where python.exe >nul 2>&1
if errorlevel 1 goto check_cached
python -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if errorlevel 1 goto check_cached
python -X utf8 "%~dp0scripts\install.py" %*
set "AGY_INSTALL_RESULT=%errorlevel%"
goto finished

:check_cached
if exist "%AGY_BOOTSTRAP_PYTHON%" goto run_cached
echo Preparing Python 3.13.17 for this installer...
rem The checksum is from the Python.org 3.13.17 Windows release manifest.
powershell.exe -NoLogo -NoProfile -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12;" ^
  "$cache = Join-Path $env:AGY_INSTALLER_ROOT 'build';" ^
  "$target = Join-Path $cache 'installer-python-3.13.17';" ^
  "$temp = Join-Path $cache ('.python-' + [guid]::NewGuid().ToString('N'));" ^
  "try {" ^
  "  if (Test-Path -LiteralPath $target) {" ^
  "    throw 'Incomplete Python cache exists in build\installer-python-3.13.17. Remove that directory and retry.';" ^
  "  };" ^
  "  [IO.Directory]::CreateDirectory($temp) > $null;" ^
  "  $zip = Join-Path $temp 'python.zip';" ^
  "  $stage = Join-Path $temp 'python';" ^
  "  Invoke-WebRequest -UseBasicParsing -Uri 'https://www.python.org/ftp/python/3.13.17/python-3.13.17-embeddable-amd64.zip' -OutFile $zip;" ^
  "  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne '0ba1ee4bfcbdc3a559d27e2e9ce76d04a7839947a23f46375872c755c0d463b8') {" ^
  "    throw 'Python download failed its SHA-256 check.';" ^
  "  };" ^
  "  Add-Type -AssemblyName System.IO.Compression.FileSystem;" ^
  "  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $stage);" ^
  "  Add-Content -LiteralPath (Join-Path $stage 'python313._pth') -Value '..\..\scripts' -Encoding Ascii;" ^
  "  Move-Item -LiteralPath $stage -Destination $target;" ^
  "} catch {" ^
  "  [Console]::Error.WriteLine('Python preparation failed: ' + $_.Exception.Message);" ^
  "  exit 1;" ^
  "} finally {" ^
  "  if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force };" ^
  "}"
if errorlevel 1 goto prepare_failed

:run_cached
"%AGY_BOOTSTRAP_PYTHON%" -X utf8 "%~dp0scripts\install.py" %*
set "AGY_INSTALL_RESULT=%errorlevel%"
goto finished

:prepare_failed
set "AGY_INSTALL_RESULT=1"

:finished
echo.
pause
exit /b %AGY_INSTALL_RESULT%
