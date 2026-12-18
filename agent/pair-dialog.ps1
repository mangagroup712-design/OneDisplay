$Code = [Console]::In.ReadToEnd().Trim()

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = "OneDisplay ペアリング"
$form.Size = New-Object System.Drawing.Size(380, 210)
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false

$label = New-Object System.Windows.Forms.Label
$label.Location = New-Object System.Drawing.Point(20, 20)
$label.Size = New-Object System.Drawing.Size(320, 35)
$label.Text = "共有側ページに次の6桁コードを入力してください:"

$codeLabel = New-Object System.Windows.Forms.Label
$codeLabel.Location = New-Object System.Drawing.Point(20, 55)
$codeLabel.Size = New-Object System.Drawing.Size(320, 55)
$codeLabel.TextAlign = "MiddleCenter"
$codeLabel.Font = New-Object System.Drawing.Font("Segoe UI", 24, [System.Drawing.FontStyle]::Bold)
$codeLabel.Text = $Code

$button = New-Object System.Windows.Forms.Button
$button.Text = "閉じる"
$button.Location = New-Object System.Drawing.Point(130, 125)
$button.Size = New-Object System.Drawing.Size(100, 35)
$button.Add_Click({ $form.Close() })

$form.Controls.AddRange(@($label, $codeLabel, $button))
$form.ShowDialog() | Out-Null
