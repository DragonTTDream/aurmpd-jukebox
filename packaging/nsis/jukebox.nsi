Unicode true
Target amd64-unicode
!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APPNAME "点歌机"
!define APPVER "2.0.0"
!define APPEXE "winaurmpd.exe"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\JukeboxSongMachine"
!ifndef STAGE
  !define STAGE "stage"
!endif
!ifndef OUTFILE
  !define OUTFILE "jukebox-2.0.0-win64-setup.exe"
!endif

Name "${APPNAME} ${APPVER}"
Caption "${APPNAME} ${APPVER} 安装向导"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\JukeboxSongMachine"
InstallDirRegKey HKCU "Software\JukeboxSongMachine" "InstallDir"
RequestExecutionLevel user
BrandingText "点歌机 v${APPVER} · NSIS 3.11 · MUI2"

!define MUI_ABORTWARNING
!define MUI_ICON "audio_play_icon.ico"
!define MUI_UNICON "audio_play_icon.ico"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APPNAME} ${APPVER}"
!define MUI_WELCOMEPAGE_TEXT "本向导将把 ${APPNAME} ${APPVER} 安装到你的电脑。$\r$\n$\r$\n程序安装在当前用户目录（无需管理员权限），不会影响其他用户。$\r$\n$\r$\n点「下一步」继续，或点「取消」退出。"

!define MUI_LICENSEPAGE_TEXT_TOP "请阅读下面的许可协议。"

!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 ${APPNAME} 的安装位置。设置、队列与缓存会保存在安装目录下的 .mpd 与 cache 中，建议保留默认目录。"

!define MUI_FINISHPAGE_TITLE "安装完成"
!define MUI_FINISHPAGE_TEXT "${APPNAME} ${APPVER} 已安装完成。$\r$\n$\r$\n点「完成」关闭向导。$\r$\n程序启动后驻留托盘；右键托盘图标可「打开页面」。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APPEXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APPNAME}（托盘）"
!define MUI_FINISHPAGE_RUN_NOTCHECKED

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

VIProductVersion "2.0.0.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "FileDescription" "${APPNAME} ${APPVER} 安装程序"
VIAddVersionKey "FileVersion" "${APPVER}"
VIAddVersionKey "ProductVersion" "${APPVER}"
VIAddVersionKey "CompanyName" "DragonTTDream"
VIAddVersionKey "LegalCopyright" "GPL-2.0"

Function .onInit
  FindWindow $0 "AurmpdAppClass" ""
  IntCmp $0 0 +3
  MessageBox MB_ICONSTOP|MB_OK "${APPNAME} 正在运行。请先右键托盘图标退出，再重新运行安装程序。"
  Abort
FunctionEnd

Section "Install"
  SetOutPath "$INSTDIR"
  File "${STAGE}\aurmpd.exe"
  File "${STAGE}\winaurmpd.exe"
  File "${STAGE}\mpd.exe"
  File "${STAGE}\libmpdclient-2.dll"
  File "${STAGE}\mpd.conf.tmp"
  File "${STAGE}\README.md"
  File "${STAGE}\LICENSE"
  File "${STAGE}\FEATURES.md"
  SetOutPath "$INSTDIR\htdocs"
  File /r "${STAGE}\htdocs\*.*"
  SetOutPath "$INSTDIR\.mpd"
  File "${STAGE}\.mpd\README.txt"
  CreateDirectory "$INSTDIR\.mpd\playlists"
  CreateDirectory "$INSTDIR\cache"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\JukeboxSongMachine" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${APPNAME} ${APPVER}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${APPVER}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "DragonTTDream"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\winaurmpd.exe,0"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  CreateDirectory "$SMPROGRAMS\${APPNAME}"
  CreateShortCut "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk" "$INSTDIR\${APPEXE}"
  CreateShortCut "$SMPROGRAMS\${APPNAME}\卸载 ${APPNAME}.lnk" "$INSTDIR\uninstall.exe"
  CreateShortCut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${APPEXE}"
SectionEnd

Section "Uninstall"
  FindWindow $0 "AurmpdAppClass" ""
  IntCmp $0 0 +3
  MessageBox MB_ICONSTOP|MB_OK "${APPNAME} 正在运行。请先从托盘退出后再卸载。"
  Abort
  Delete "$DESKTOP\${APPNAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APPNAME}"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\aurmpd.exe"
  Delete "$INSTDIR\winaurmpd.exe"
  Delete "$INSTDIR\mpd.exe"
  Delete "$INSTDIR\libmpdclient-2.dll"
  Delete "$INSTDIR\mpd.conf.tmp"
  Delete "$INSTDIR\mpd.conf"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\FEATURES.md"
  RMDir /r "$INSTDIR\htdocs"
  RMDir /r "$INSTDIR\.mpd\playlists"
  Delete "$INSTDIR\.mpd\README.txt"
  RMDir "$INSTDIR\.mpd"
  RMDir "$INSTDIR\cache"
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除设置、队列数据与缓存（.mpd 与 cache 目录）？" IDNO keepdata
  RMDir /r "$INSTDIR\.mpd"
  RMDir /r "$INSTDIR\cache"
keepdata:
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "Software\JukeboxSongMachine"
SectionEnd
