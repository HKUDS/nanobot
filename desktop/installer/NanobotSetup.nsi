Unicode true

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !error "APP_VERSION must be supplied by scripts/build.ps1"
!endif

!ifndef CORE_WHEEL
  !error "CORE_WHEEL must be supplied by scripts/build.ps1"
!endif

!ifdef BETA
  !define PROFILE "NanobotBeta"
  !define TITLE "nanobot (beta)"
  !define APP_ICON "..\resources\beta\nanobot.ico"
  !define BUILD_ROOT "..\artifacts\beta"
  OutFile "..\dist\nanobot-beta-${APP_VERSION}-win-x64.exe"
!else
  !define PROFILE "Nanobot"
  !define TITLE "Nanobot"
  !define APP_ICON "..\windows\assets\nanobot.ico"
  !define BUILD_ROOT "..\artifacts"
  OutFile "..\dist\NanobotSetup-${APP_VERSION}-win-x64.exe"
!endif
!define INSTALL_KEY "Software\${PROFILE}\DesktopAgent"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PROFILE}"

Name "${TITLE}"
InstallDir "$LOCALAPPDATA\Programs\${PROFILE}"
InstallDirRegKey HKCU "${INSTALL_KEY}" "InstallDir"
RequestExecutionLevel user

SetCompressor /SOLID lzma
SetCompressorDictSize 64

!define PROFILE_STAMP "$INSTDIR\data\.nanobot-desktop.ini"

Var RegisteredDir
Var ProfileOwner
Var UninstallRemoveData
Var UninstallRemoveDataCheck
Var RetryCount

!define MUI_ABORTWARNING
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!ifdef SIGN_ARTIFACTS
  !define SIGN_COMMAND 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "..\scripts\sign-file.ps1" -Path "%1"'
  !finalize '${SIGN_COMMAND}'
  !uninstfinalize '${SIGN_COMMAND}'
!endif
!define MUI_FINISHPAGE_RUN "$INSTDIR\NanobotTray.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start ${TITLE}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
UninstPage custom un.RemoveDataPageCreate un.RemoveDataPageLeave
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

!macro RejectLink Path
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i .r3'
  ${If} $3 != "-1"
    IntOp $3 $3 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
    StrCmp $3 "0" 0 unsafe_target
  ${EndIf}
!macroend

; Validate the chosen directory before running an installed host or changing files.
; A copied uninstaller must never redirect itself to a different installation.
!macro CheckTarget Action
  !insertmacro RejectLink "$INSTDIR"
  !insertmacro RejectLink "$INSTDIR\resources"
  !insertmacro RejectLink "$INSTDIR\resources\nanobot"
  !insertmacro RejectLink "$INSTDIR\runtime"
  !insertmacro RejectLink "$INSTDIR\runtime\releases"
  !insertmacro RejectLink "$INSTDIR\data"
  !insertmacro RejectLink "$INSTDIR\NanobotTray.exe"
  !insertmacro RejectLink "$INSTDIR\Uninstall.exe"
  !insertmacro RejectLink "${PROFILE_STAMP}"
  ${If} $UninstallRemoveData == "1"
    !insertmacro RejectLink "$INSTDIR\data\workspace"
  ${EndIf}

  ReadRegStr $RegisteredDir HKCU "${INSTALL_KEY}" "InstallDir"
  ReadRegStr $1 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ReadINIStr $ProfileOwner "${PROFILE_STAMP}" "Desktop" "Profile"
  ${If} ${FileExists} "${PROFILE_STAMP}"
  ${OrIf} $UninstallRemoveData == "1"
    StrCmp $ProfileOwner "${PROFILE}" 0 unsafe_target
  ${EndIf}

  !if "${Action}" == "install"
    StrCmp $RegisteredDir "" 0 registered
    StrCmp $1 "" 0 unsafe_target
    IfFileExists "$INSTDIR" 0 target_ok
    System::Call 'shlwapi::PathIsDirectoryEmptyW(w "$INSTDIR") i .r3'
    StrCmp $3 "1" target_ok
    ; A default uninstall keeps the profile, never the application payload.
    IfFileExists "$INSTDIR\NanobotTray.exe" unsafe_target
    IfFileExists "$INSTDIR\Uninstall.exe" unsafe_target
    IfFileExists "$INSTDIR\resources" unsafe_target
    IfFileExists "$INSTDIR\runtime" unsafe_target
    StrCmp $ProfileOwner "${PROFILE}" target_ok
    ; Older uninstallers left no edition marker. Never silently adopt that data.
    IfFileExists "$INSTDIR\data\config.json" 0 unsafe_target
    IfFileExists "$INSTDIR\data\logs\tray.log" 0 unsafe_target
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Use the existing nanobot data in $INSTDIR\data for ${TITLE}?" /SD IDNO IDYES target_ok
    Goto unsafe_target
    registered:
  !endif

  StrCmp $RegisteredDir "$INSTDIR" 0 unsafe_target
  StrCmp $1 "$INSTDIR" 0 unsafe_target
  IfFileExists "$INSTDIR\NanobotTray.exe" 0 unsafe_target
  IfFileExists "$INSTDIR\Uninstall.exe" 0 unsafe_target
  !ifdef BETA
    IfFileExists "$INSTDIR\resources\main-update\beta_update.py" target_ok
    ; Retry after a partial uninstall can no longer inspect the bundled updater.
    IfFileExists "$INSTDIR\resources\release-manifest.json" unsafe_target
    StrCmp $ProfileOwner "${PROFILE}" target_ok unsafe_target
  !else
    IfFileExists "$INSTDIR\resources\main-update\beta_update.py" unsafe_target target_ok
  !endif

  unsafe_target:
    MessageBox MB_ICONSTOP|MB_OK "Use the registered ${TITLE} folder or an empty folder for a new installation." /SD IDOK
    SetErrorLevel 1
    Abort
  target_ok:
!macroend

!macro StopTray
  ClearErrors
  ExecWait '"$INSTDIR\NanobotTray.exe" --exit' $3
  ${If} ${Errors}
  ${OrIf} $3 != 0
    MessageBox MB_ICONSTOP|MB_OK "Could not stop ${TITLE}. Close it and try again." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

Function un.onInit
  SetShellVarContext current
  StrCpy $UninstallRemoveData "0"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/REMOVEDATA" $1
  ${IfNot} ${Errors}
  ${AndIf} $1 == ""
    StrCpy $UninstallRemoveData "1"
  ${EndIf}
FunctionEnd

Function un.RemoveDataPageCreate
  !insertmacro MUI_HEADER_TEXT "Remove Nanobot Data" "Choose whether to delete local Nanobot configuration and workspace."

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 24u "Nanobot stores config.json, workspace files, WebUI state, and logs under the selected install directory."
  Pop $0

  ${NSD_CreateCheckbox} 0 36u 100% 16u "Remove data in $INSTDIR\data"
  Pop $UninstallRemoveDataCheck
  ${If} $UninstallRemoveData == "1"
    ${NSD_SetState} $UninstallRemoveDataCheck ${BST_CHECKED}
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function un.RemoveDataPageLeave
  ${NSD_GetState} $UninstallRemoveDataCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $UninstallRemoveData "1"
  ${Else}
    StrCpy $UninstallRemoveData "0"
  ${EndIf}
FunctionEnd

Section "${TITLE}"
  SetShellVarContext current
  !insertmacro CheckTarget install
  ClearErrors
  CreateDirectory "$INSTDIR"
  GetTempFileName $3 "$INSTDIR"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "The selected install directory is not writable by the current user. Choose a user-writable directory, such as %LOCALAPPDATA%\Programs\${PROFILE}." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  Delete "$3"
  ${If} $RegisteredDir != ""
    !insertmacro StopTray
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\NanobotTray.exe"
    StrCpy $RetryCount 0
    ${DoWhile} ${FileExists} "$INSTDIR\NanobotTray.exe"
      ClearErrors
      Delete "$INSTDIR\NanobotTray.exe"
      ${IfNot} ${FileExists} "$INSTDIR\NanobotTray.exe"
        ${ExitDo}
      ${EndIf}
      IntOp $RetryCount $RetryCount + 1
      ${If} $RetryCount >= 25
        MessageBox MB_ICONSTOP|MB_OK "Could not replace $INSTDIR\NanobotTray.exe because it is still in use. Close ${TITLE} and try again." /SD IDOK
        SetErrorLevel 1
        Abort
      ${EndIf}
      Sleep 200
    ${Loop}
  ${EndIf}

  ${If} $ProfileOwner == ""
    ClearErrors
    CreateDirectory "$INSTDIR\data"
    WriteINIStr "${PROFILE_STAMP}" "Desktop" "Profile" "${PROFILE}"
    ${If} ${Errors}
      SetErrorLevel 1
      Abort "Could not identify the desktop profile."
    ${EndIf}
  ${EndIf}

  SetOutPath "$INSTDIR"
  ClearErrors
  File "${BUILD_ROOT}\publish\win-x64\NanobotTray.exe"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "Could not install $INSTDIR\NanobotTray.exe." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}

  SetOutPath "$INSTDIR\resources\ThirdPartyNotices"
  File /oname=nanobot-desktop-LICENSE.txt "..\LICENSE"
  File "..\resources\notices\primp-MIT.txt"
  File "..\resources\notices\uv-MIT.txt"
  File "..\resources\notices\uv-APACHE.txt"
  File "${BUILD_ROOT}\publish\win-x64\ThirdPartyNotices\WebView2-LICENSE.txt"
  File "${BUILD_ROOT}\publish\win-x64\ThirdPartyNotices\WebView2-NOTICE.txt"

  SetOutPath "$INSTDIR\resources\uv"
  File "..\resources\uv\uv.exe"
  File "..\resources\uv\uvx.exe"
  File "..\resources\uv\uvw.exe"

  ; Old installers only look for a wheel directly under resources\nanobot.
  SetOutPath "$INSTDIR\resources\nanobot\webui"
  File "..\resources\nanobot\${CORE_WHEEL}"
  File "..\artifacts\win-x64\constraints.txt"
  !ifdef BETA
    SetOutPath "$INSTDIR\resources\main-update"
    File "..\scripts\beta_update.py"
  !endif

  SetOutPath "$INSTDIR\resources"
  File "${BUILD_ROOT}\offline.zip"
  File "${BUILD_ROOT}\release-manifest.json"

  CreateDirectory "$INSTDIR\runtime"

  CreateDirectory "$INSTDIR\data\workspace"
  CreateDirectory "$INSTDIR\data\logs"
  CreateDirectory "$INSTDIR\runtime\releases"
  CreateDirectory "$INSTDIR\runtime\cache"

  CreateDirectory "$SMPROGRAMS\${TITLE}"
  CreateShortCut "$SMPROGRAMS\${TITLE}\${TITLE}.lnk" "$INSTDIR\NanobotTray.exe" "--open"
  CreateShortCut "$SMPROGRAMS\${TITLE}\Uninstall ${TITLE}.lnk" "$INSTDIR\Uninstall.exe"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${INSTALL_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${TITLE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\NanobotTray.exe,0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "nanobot"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  DetailPrint "Setting up ${TITLE} offline..."
  ${IfNot} ${Silent}
    SetDetailsView show
    ${NSD_AddStyle} $mui.InstFilesPage.ProgressBar 0x08 ; PBS_MARQUEE
    SendMessage $mui.InstFilesPage.ProgressBar ${PBM_SETMARQUEE} 1 40
  ${EndIf}
  nsExec::ExecToLog '"$INSTDIR\NanobotTray.exe" --bootstrap'
  Pop $0
  ${IfNot} ${Silent}
    SendMessage $mui.InstFilesPage.ProgressBar ${PBM_SETMARQUEE} 0 0
    ${NSD_RemoveStyle} $mui.InstFilesPage.ProgressBar 0x08
  ${EndIf}
  ${If} $0 != "0"
    MessageBox MB_ICONEXCLAMATION|MB_OK "Nanobot was installed, but runtime setup did not complete. Start Nanobot from the tray and choose Advanced > Install / Repair Runtime. Logs are in $INSTDIR\data\logs." /SD IDOK
    SetErrorLevel 1
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetShellVarContext current

  !insertmacro CheckTarget uninstall
  !insertmacro StopTray

  ; Leave the uninstaller and its registration in place if a file is still locked.
  SetOutPath "$TEMP"
  ClearErrors
  RMDir /r "$INSTDIR\runtime"
  IfErrors removal_failed
  RMDir /r "$INSTDIR\resources"
  IfErrors removal_failed
  ${If} $UninstallRemoveData == "1"
    RMDir /r "$INSTDIR\data"
    IfErrors removal_failed
  ${EndIf}

  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PROFILE}"
  ${If} $0 == '"$INSTDIR\NanobotTray.exe" --startup'
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PROFILE}"
  ${EndIf}
  ; Remove only a launcher whose managed receipt and content still match.
  ; User/Python replacements and the user's PATH are deliberately preserved.
  ClearErrors
  ExecWait '"$INSTDIR\NanobotTray.exe" --remove-terminal-command' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    DetailPrint "Terminal command was modified or could not be removed; left unchanged."
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\NanobotTray.exe"
  IfErrors removal_failed
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "${INSTALL_KEY}"

  Delete "$SMPROGRAMS\${TITLE}\${TITLE}.lnk"
  Delete "$SMPROGRAMS\${TITLE}\Uninstall ${TITLE}.lnk"
  RMDir "$SMPROGRAMS\${TITLE}"

  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  ${If} $UninstallRemoveData == "1"
    MessageBox MB_OK "Nanobot has been removed." /SD IDOK
  ${Else}
    MessageBox MB_OK "Nanobot has been removed. User data in $INSTDIR\data was kept." /SD IDOK
  ${EndIf}
  Goto removed

  removal_failed:
    MessageBox MB_ICONSTOP|MB_OK "Some files could not be removed. Close any apps using them and retry." /SD IDOK
    SetErrorLevel 1
    Abort
  removed:
SectionEnd
