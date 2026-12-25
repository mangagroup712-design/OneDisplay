Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$stateDir = Join-Path $env:LOCALAPPDATA "OneDisplay"
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$controlFile = Join-Path $stateDir "onedisplay-agent-control.json"
$exitFile = Join-Path $stateDir "onedisplay-agent-exit.json"
$stateFile = Join-Path $stateDir "onedisplay-agent-state.json"

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Shield
$notify.Visible = $true
$notify.Text = "OneDisplay リモート操作"

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$enable = $menu.Items.Add("リモート操作を許可")
$disable = $menu.Items.Add("リモート操作を停止")
$panic = $menu.Items.Add("緊急停止")
$exit = $menu.Items.Add("終了")
$enable.Add_Click({
  # nonceはクリックごとに変える。期限切れ・緊急停止直後の再許可を、
  # 古いenable:trueの残存と区別して即座に有効化するため。
  $nonce = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  ('{"enable":true,"nonce":' + $nonce + '}') | Set-Content -Encoding UTF8 -Path $controlFile
})
$disable.Add_Click({
  '{"enable":false}' | Set-Content -Encoding UTF8 -Path $controlFile
})
$panic.Add_Click({
  '{"enable":false,"panic":true}' | Set-Content -Encoding UTF8 -Path $controlFile
  $notify.ShowBalloonTip(3000, "OneDisplay", "緊急停止しました。すべての入力を解除しました。", [System.Windows.Forms.ToolTipIcon]::Warning)
})
$exit.Add_Click({
  # exitは別ファイルにも書く。制御ファイルへの上書きと競合しても消えない。
  '{"exit":true}' | Set-Content -Encoding UTF8 -Path $exitFile
  '{"enable":false,"panic":true,"exit":true}' | Set-Content -Encoding UTF8 -Path $controlFile
  $notify.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$notify.ContextMenuStrip = $menu

# 左クリックでも同じメニューを出す(右クリックは ContextMenuStrip が自動で出す)
$showMenu = [System.Windows.Forms.NotifyIcon].GetMethod("ShowContextMenu", [System.Reflection.BindingFlags]"Instance,NonPublic")
$notify.Add_MouseUp({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { $showMenu.Invoke($notify, $null) }
})

# 状態の表示と、エージェントが終了したときの自動終了。
# ※ WinForms のイベント(メニューのクリックなど)は、メッセージループ(Application.Run)が回っていないと
#    処理されない。Start-Sleep のループでは、メニューが一切反応しなくなる。
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
  try {
    if (Test-Path $stateFile) {
      $age = ((Get-Date) - (Get-Item $stateFile).LastWriteTime).TotalSeconds
      if ($age -gt 15) {
        $notify.Visible = $false
        [System.Windows.Forms.Application]::Exit()
        return
      }
      $state = Get-Content $stateFile -Raw | ConvertFrom-Json
      $notify.Text = "OneDisplay: " + $(if ($state.controlEnabled) { "操作許可中" } else { "操作停止中" })
    }
  } catch {}
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
$timer.Dispose()
$notify.Dispose()
