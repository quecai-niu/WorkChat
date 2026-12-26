!if "${APP_ID}" == "org.company.workchat"
  !define INVITE_SCHEME "workchat"
  !define WORKCHAT_RUN "Software\Microsoft\Windows\CurrentVersion\Run"
  !define WORKCHAT_PREFS "Software\${APP_ID}"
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
  !ifdef WORKCHAT_RUN
    # 仅第一次安装或从旧版升级时设默认值。之后没有启动项表示用户已关闭。
    ReadRegStr $0 HKCU "${WORKCHAT_PREFS}" "StartupPath"
    ReadRegStr $1 HKCU "${WORKCHAT_RUN}" "WorkChat"
    ${if} $0 == ""
      ${if} $1 == ""
        WriteRegStr HKCU "${WORKCHAT_RUN}" "WorkChat" '"$appExe"'
      ${endIf}
    ${elseIf} $0 != "$appExe"
      # 更换安装目录时只迁移自己的启动项，保留最小化选项。
      ${if} $1 == '"$0"'
        WriteRegStr HKCU "${WORKCHAT_RUN}" "WorkChat" '"$appExe"'
      ${elseIf} $1 == '"$0" --hidden'
        WriteRegStr HKCU "${WORKCHAT_RUN}" "WorkChat" '"$appExe" --hidden'
      ${endIf}
    ${endIf}
    WriteRegStr HKCU "${WORKCHAT_PREFS}" "StartupPath" "$appExe"
  !endif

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
  !ifdef WORKCHAT_RUN
    ${ifNot} ${isUpdated}
      ReadRegStr $0 HKCU "${WORKCHAT_PREFS}" "StartupPath"
      ${if} $0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ReadRegStr $1 HKCU "${WORKCHAT_RUN}" "WorkChat"
        ${if} $1 == '"$0"'
        ${orIf} $1 == '"$0" --hidden'
          DeleteRegValue HKCU "${WORKCHAT_RUN}" "WorkChat"
        ${endIf}
        DeleteRegValue HKCU "${WORKCHAT_PREFS}" "StartupPath"
        DeleteRegKey /ifempty HKCU "${WORKCHAT_PREFS}"
      ${endIf}
    ${endIf}
  !endif

  # 保留其他安装路径已接管的协议。
  ReadRegStr $0 HKCU "Software\Classes\${INVITE_SCHEME}\shell\open\command" ""
  ${if} $0 == '"$INSTDIR\${PRODUCT_FILENAME}.exe" "%1"'
    DeleteRegKey HKCU "Software\Classes\${INVITE_SCHEME}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${endIf}
!macroend
