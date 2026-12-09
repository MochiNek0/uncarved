; Wired up by `tauri.conf.json` under `bundle.windows.nsis.installerHooks`, and
; here only for what has to come before the template's own pages: there are no
; install or uninstall steps of our own. The installer does not install jade
; itself (the CLI, from npm): the app offers to on its first start, where it can
; ask (src/ui/Setup.tsx).

; Where this file is, and so `installer-ui.nsh`, `installer-strings.nsh` and the
; generated `installer\` bitmaps beside it. The template is compiled from a copy
; under `target\`, so its own `${__FILEDIR__}` points there instead.
!define JADE_INSTALLER_DIR "${__FILEDIR__}"

; NSIS draws in the font the language file names. English.nlf names none, which
; leaves MS Shell Dlg 8pt (Tahoma on Windows 11), and SimpChinese.nlf names
; SimSun 9pt; both look dated next to every other window. This covers what our
; own pages do not draw: the uninstaller and the template's message boxes.
SetFont "Segoe UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9
