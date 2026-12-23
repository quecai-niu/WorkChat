!if "${APP_ID}" == "org.company.workchat"
  !define INVITE_SCHEME "workchat"
!else
  !define INVITE_SCHEME "workchatlab"
!endif

!macro customInit
  ${if} ${isUpdated}
  ${andIf} ${Silent}
    Banner::show /NOUNLOAD "正在更新 WorkChat，完成后会自动重新打开。"
  ${endIf}
!macroend

!macro customInstall
  # 完成安装即可从浏览器打开群邀请，不依赖用户手动启动过一次客户端。
  WriteRegStr HKCU "Software\Classes\${INVITE_SCHEME}" "" "URL:${PRODUCT_FILENAME}"
  WriteRegStr HKCU "Software\Classes\${INVITE_SCHEME}" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\${INVITE_SCHEME}\DefaultIcon" "" '"$appExe",0'
  WriteRegStr HKCU "Software\Classes\${INVITE_SCHEME}\shell\open\command" "" '"$appExe" "%1"'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${if} ${isUpdated}
  ${andIf} ${Silent}
    Banner::destroy
    # 旧版普通更新只传 --updated。带 --force-run 的更新由原安装器重开，避免重复启动。
    ${ifNot} ${isForceRun}
      HideWindow
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "--updated"
    ${endIf}
  ${endIf}
!macroend

!macro customUnInstall
  # 保留其他安装路径已接管的协议。
  ReadRegStr $0 HKCU "Software\Classes\${INVITE_SCHEME}\shell\open\command" ""
  ${if} $0 == '"$INSTDIR\${PRODUCT_FILENAME}.exe" "%1"'
    DeleteRegKey HKCU "Software\Classes\${INVITE_SCHEME}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${endIf}
!macroend
