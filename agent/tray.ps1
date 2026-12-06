Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$controlFile = Join-Path $env:TEMP "onedisplay-agent-control.json"
$stateFile = Join-Path $env:TEMP "onedisplay-agent-state.json"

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
  '{"enable":true}' | Set-Content -Encoding UTF8 -Path $controlFile
})
$disable.Add_Click({
  '{"enable":false}' | Set-Content -Encoding UTF8 -Path $controlFile
})
$panic.Add_Click({
  '{"enable":false,"panic":true}' | Set-Content -Encoding UTF8 -Path $controlFile
  $notify.ShowBalloonTip(3000, "OneDisplay", "緊急停止しました。すべての入力を解除しました。", [System.Windows.Forms.ToolTipIcon]::Warning)
})
$exit.Add_Click({ $notify.Visible = $false; [System.Windows.Forms.Application]::Exit() })
$notify.ContextMenuStrip = $menu

$notify.Add_Click({ $menu.Show([System.Windows.Forms.Cursor]::Position) })

while ($true) {
  if (Test-Path $stateFile) {
    try {
      $state = Get-Content $stateFile -Raw | ConvertFrom-Json
      $notify.Text = "OneDisplay: " + $(if ($state.controlEnabled) { "操作許可中" } else { "操作停止中" })
    } catch {}
  }
  Start-Sleep -Milliseconds 500
}
