; The words on the installer's own pages (`installer-ui.nsh`), in each language
; `tauri.conf.json` builds it in. NSIS picks the one matching Windows' display
; language, English otherwise.
;
; `!include`d by `installer.nsi` after the languages are inserted: a LangString
; for a language that is not loaded yet does not compile.
;
; UTF-8 with a BOM: the installer is `Unicode true`, and without the BOM NSIS
; reads this file as ANSI and the Chinese comes out garbled.

LangString JadeFont ${LANG_ENGLISH} "Segoe UI"
LangString JadeFont ${LANG_SIMPCHINESE} "Microsoft YaHei UI"

LangString JadeChooseDir ${LANG_ENGLISH} "Choose where to install"
LangString JadeChooseDir ${LANG_SIMPCHINESE} "选择安装位置"
LangString JadeInstall ${LANG_ENGLISH} "Install"
LangString JadeInstall ${LANG_SIMPCHINESE} "立即安装"

LangString JadeSameInstalled ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} is already installed"
LangString JadeSameInstalled ${LANG_SIMPCHINESE} "${PRODUCTNAME} ${VERSION} 已经安装"
LangString JadeOlderInstalled ${LANG_ENGLISH} "An older version is installed. Uninstall it first?"
LangString JadeOlderInstalled ${LANG_SIMPCHINESE} "已安装旧版本，建议先卸载再安装"
LangString JadeNewerInstalled ${LANG_ENGLISH} "A newer version is installed"
LangString JadeNewerInstalled ${LANG_SIMPCHINESE} "已安装更新的版本，不建议安装旧版本"
LangString JadeContinue ${LANG_ENGLISH} "Continue"
LangString JadeContinue ${LANG_SIMPCHINESE} "继续"

LangString JadeShortcut ${LANG_ENGLISH} "Desktop shortcut"
LangString JadeShortcut ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString JadeLaunch ${LANG_ENGLISH} "Open Jade"
LangString JadeLaunch ${LANG_SIMPCHINESE} "立即启动"
LangString JadeFinish ${LANG_ENGLISH} "Done"
LangString JadeFinish ${LANG_SIMPCHINESE} "完成"
