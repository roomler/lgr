; lgr#1752: LGR Desktop opened again while its installer runs.
;
; tauri-bundler's template (2.8.1, `installer.nsi`, Section Install) closes the app, waits half a second and then
; copies the new file over it. An app started in that half second runs from that very file: the copy fails, and even
; a passive installer (/P) then asks "Abort, Retry, Ignore", which nobody answers. The app waits for the installer,
; the installer for the app.
;
; So here, before the template does either: from a moment on nobody can start the app, and only then is it closed.
; ⚠ The guard is a handle that reads and lets others only WRITE. Windows opens a program's file to read it, so it
; starts none; the template's `File` opens it to write and lets others read, so it goes through.
; ⚠ A person who runs the installer by hand is still asked by the template before the app is closed.

!define LGR_APP "$INSTDIR\${MAINBINARYNAME}.exe"
!define LGR_INVALID -1

Var LgrGuard
Var LgrTries
Var LgrFile

!macro LGR_LET_GO
  ${If} $LgrGuard != ""
  ${AndIf} $LgrGuard P<> ${LGR_INVALID}
    System::Call 'kernel32::CloseHandle(p $LgrGuard)'
  ${EndIf}
  StrCpy $LgrGuard ""
!macroend

!macro LGR_TAKE_GUARD
  ${If} $LgrGuard == ""
    ; GENERIC_READ, FILE_SHARE_WRITE, OPEN_EXISTING
    System::Call 'kernel32::CreateFileW(w "${LGR_APP}", i 0x80000000, i 2, p 0, i 3, i 0, p 0) p .s'
    Pop $LgrGuard
    ${If} $LgrGuard P= ${LGR_INVALID}
      StrCpy $LgrGuard ""
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $LgrGuard ""
  ${If} ${FileExists} "${LGR_APP}"
    !insertmacro LGR_TAKE_GUARD
    ${If} $PassiveMode = 1
    ${OrIf} ${Silent}
      StrCpy $LgrTries 0
      ${Do}
        !insertmacro LGR_TAKE_GUARD
        nsis_tauri_utils::KillProcessCurrentUser "${MAINBINARYNAME}.exe"
        Pop $LgrFile
        ${If} $LgrGuard != ""
          ; Can the new file be written? GENERIC_WRITE, FILE_SHARE_READ, OPEN_EXISTING: nothing is changed yet.
          System::Call 'kernel32::CreateFileW(w "${LGR_APP}", i 0x40000000, i 1, p 0, i 3, i 0, p 0) p .s'
          Pop $LgrFile
          ${If} $LgrFile P<> ${LGR_INVALID}
            System::Call 'kernel32::CloseHandle(p $LgrFile)'
            ${ExitDo}
          ${EndIf}
        ${EndIf}
        IntOp $LgrTries $LgrTries + 1
        ; 15 seconds. Something else holds the file: nothing was changed, so the version before opens again.
        ${If} $LgrTries >= 150
          !insertmacro LGR_LET_GO
          ${GetOptions} $CMDLINE "/R" $LgrFile
          ${IfNot} ${Errors}
            ${GetOptions} $CMDLINE "/ARGS" $LgrFile
            nsis_tauri_utils::RunAsUser "${LGR_APP}" "$LgrFile"
          ${EndIf}
          SetErrorLevel 3
          Quit
        ${EndIf}
        Sleep 100
      ${Loop}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro LGR_LET_GO
!macroend

; The person called it off, or a step failed: the app can be started again.
Function .onInstFailed
  !insertmacro LGR_LET_GO
FunctionEnd
