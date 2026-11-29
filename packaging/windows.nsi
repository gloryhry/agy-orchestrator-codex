; Compiled by scripts/package_windows.py using NSIS 3.13 and generated inputs.
Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetDatablockOptimize on
CRCCheck on
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

!define APP_ID "com.local.agy-lab"
!define APP_NAME "Antigravity Lab"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!define PROTOCOL_KEY "Software\Classes\agy-lab"
; NSIS emits the x86 Unicode installer. Sysnative deliberately bypasses its
; filesystem redirection and starts the native 64-bit Windows PowerShell.
!define POWERSHELL64 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${SETUP_OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\AGY Lab"
VIProductVersion "${WINDOWS_VERSION}"
VIAddVersionKey /LANG=1033 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "FileVersion" "${WINDOWS_VERSION}"
VIAddVersionKey /LANG=1033 "FileDescription" "${APP_NAME} current-user installer"
VIAddVersionKey /LANG=1033 "CompanyName" "AGY Lab contributors"
VIAddVersionKey /LANG=1033 "LegalCopyright" "AGY Lab contributors; bundled components retain their licenses"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var HelperExit
Var MutexHandle

Function .onInit
    ${IfNot} ${IsNativeAMD64}
        MessageBox MB_OK|MB_ICONSTOP "This package requires Windows x64." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    ${IfNot} ${FileExists} "${POWERSHELL64}"
        MessageBox MB_OK|MB_ICONSTOP "64-bit Windows PowerShell is required to maintain AGY Lab safely." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    SetShellVarContext current
    SetRegView 64
    ; /D is intentionally ignored: ownership is tied to this one user directory.
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\AGY Lab"
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\com.local.agy-lab.installer") p .r0 ?e'
    Pop $1
    StrCpy $MutexHandle $0
    ${If} $1 = 183
        MessageBox MB_OK|MB_ICONSTOP "Another AGY Lab installer or uninstaller is running." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
FunctionEnd

Function un.onInit
    SetShellVarContext current
    SetRegView 64
    ${IfNot} ${FileExists} "${POWERSHELL64}"
        MessageBox MB_OK|MB_ICONSTOP "64-bit Windows PowerShell is required to maintain AGY Lab safely." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    ; $INSTDIR initially points to the original uninstaller's directory, even
    ; when NSIS runs its temporary self-copy. Keep it before enforcing the path.
    GetFullPathName $0 "$INSTDIR"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\AGY Lab"
    GetFullPathName $1 "$INSTDIR"
    ${If} $0 != $1
        MessageBox MB_OK|MB_ICONSTOP "Run the uninstaller from the current-user AGY Lab installation." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\com.local.agy-lab.installer") p .r0 ?e'
    Pop $1
    StrCpy $MutexHandle $0
    ${If} $1 = 183
        MessageBox MB_OK|MB_ICONSTOP "Another AGY Lab installer or uninstaller is running." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
FunctionEnd

Section "Install"
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File /oname=maintenance.ps1 "${MAINTENANCE_SCRIPT}"
    File /oname=payload.json "${PAYLOAD_MANIFEST}"
    ClearErrors
    StrCpy $HelperExit 1
    ExecWait '"${POWERSHELL64}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\maintenance.ps1" -Action Prepare -InstallDir "$INSTDIR" -Manifest "$PLUGINSDIR\payload.json"' $HelperExit
    ${If} ${Errors}
        StrCpy $HelperExit 1
    ${EndIf}
    ${If} $HelperExit != 0
        MessageBox MB_OK|MB_ICONSTOP "Installation refused. Close AGY Lab and check the installation ownership and maintenance log." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}

    ClearErrors
    SetOverwrite on
    !include "${PAYLOAD_INCLUDE}"
    SetOutPath "$INSTDIR"
    File /oname=.agy-lab-maintenance.ps1 "${MAINTENANCE_SCRIPT}"
    File /oname=.agy-lab-payload.json "${PAYLOAD_MANIFEST}"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    CreateDirectory "$SMPROGRAMS\AGY Lab"
    CreateShortCut "$SMPROGRAMS\AGY Lab\Antigravity Lab.lnk" "$INSTDIR\Antigravity Lab.exe" "" "$INSTDIR\Antigravity Lab.exe" 0
    WriteRegStr HKCU "${UNINSTALL_KEY}" "AGYLabOwner" "${APP_ID}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "AGY Lab contributors"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Antigravity Lab.exe,0"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "AppUserModelID" "${APP_ID}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '$\"$INSTDIR\Uninstall.exe$\" /S'
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
    WriteRegStr HKCU "${PROTOCOL_KEY}" "" "URL:AGY Lab Protocol"
    WriteRegStr HKCU "${PROTOCOL_KEY}" "URL Protocol" ""
    WriteRegStr HKCU "${PROTOCOL_KEY}" "AGYLabOwner" "${APP_ID}"
    WriteRegStr HKCU "${PROTOCOL_KEY}" "AGYLabInstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${PROTOCOL_KEY}\DefaultIcon" "" '$\"$INSTDIR\Antigravity Lab.exe$\",0'
    WriteRegStr HKCU "${PROTOCOL_KEY}\shell\open\command" "" '$\"$INSTDIR\Antigravity Lab.exe$\" $\"%1$\"'
    ${If} ${Errors}
        MessageBox MB_OK|MB_ICONSTOP "Could not write all application files or current-user registrations." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    ClearErrors
    StrCpy $HelperExit 1
    ExecWait '"${POWERSHELL64}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\maintenance.ps1" -Action Commit -InstallDir "$INSTDIR"' $HelperExit
    ${If} ${Errors}
        StrCpy $HelperExit 1
    ${EndIf}
    ${If} $HelperExit != 0
        MessageBox MB_OK|MB_ICONSTOP "The installed files could not be verified. Check the maintenance log." /SD IDOK
        SetErrorLevel 1
        Quit
    ${EndIf}
    SetErrorLevel 0
SectionEnd

Section "Uninstall"
    SetOutPath "$TEMP"
    IfFileExists "$INSTDIR\.agy-lab-maintenance.ps1" 0 refusal
    ClearErrors
    StrCpy $HelperExit 1
    ExecWait '"${POWERSHELL64}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\.agy-lab-maintenance.ps1" -Action Uninstall -InstallDir "$INSTDIR"' $HelperExit
    ${If} ${Errors}
        StrCpy $HelperExit 1
    ${EndIf}
    ${If} $HelperExit != 0
        Goto refusal
    ${EndIf}
    ClearErrors
    Delete "$INSTDIR\Uninstall.exe"
    ${If} ${Errors}
        Goto refusal
    ${EndIf}
    Delete "$SMPROGRAMS\AGY Lab\Antigravity Lab.lnk"
    RMDir "$SMPROGRAMS\AGY Lab"
    DeleteRegKey HKCU "${PROTOCOL_KEY}"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
    Delete "$INSTDIR\.agy-lab-owner.json"
    ; No recursive delete: unknown files and all user-data directories survive.
    RMDir "$INSTDIR"
    SetErrorLevel 0
    Goto done
refusal:
    MessageBox MB_OK|MB_ICONSTOP "Uninstall refused. Close AGY Lab and check installation ownership and the maintenance log." /SD IDOK
    SetErrorLevel 1
done:
SectionEnd
