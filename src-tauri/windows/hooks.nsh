!macro NSIS_HOOK_POSTINSTALL
  ; 清理旧版 KuroCat / KuroCatPet 的开机自启键，避免升级后两份同时启动
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "KuroCatPet"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "KuroCat"
!macroend
