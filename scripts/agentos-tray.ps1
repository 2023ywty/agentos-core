<#
.SYNOPSIS
  Zero-dependency Windows System Tray companion for AgentOS Core.
  Uses built-in .NET System.Windows.Forms.NotifyIcon (Windows PowerShell 5.1, STA mode).
#>
param(
  [Parameter(Mandatory = $true)][string]$DataDir,
  [Parameter(Mandatory = $true)][string]$NodeExe,
  [Parameter(Mandatory = $true)][string]$CliEntry,
  [Parameter(Mandatory = $true)][string]$ToolsRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Single-instance mutex scoped to this DataDir
$sha = [System.Security.Cryptography.SHA256]::Create()
$hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($DataDir.ToLowerInvariant()))
$hashHex = ([System.BitConverter]::ToString($hashBytes) -replace '-', '').Substring(0, 16)
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\AgentOSCoreTray_$hashHex", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

$statePath = Join-Path $DataDir 'daemon-state.json'
$tokenPath = Join-Path $DataDir 'daemon.token'
$logPath = Join-Path (Join-Path $DataDir 'logs') 'agentos.log'

function Invoke-DaemonCli([string[]]$SubArgs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.WorkingDirectory = $ToolsRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $quoted = @($CliEntry, 'daemon') + $SubArgs + @('--data-dir', $DataDir)
  $psi.Arguments = ($quoted | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
  [System.Diagnostics.Process]::Start($psi) | Out-Null
}

function Get-DaemonHealth {
  if (-not (Test-Path -LiteralPath $statePath)) {
    return @{ Running = $false; Origin = $null; Port = $null }
  }
  try {
    $st = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $st -or -not $st.origin -or -not $st.instanceId) {
      return @{ Running = $false; Origin = $null; Port = $null }
    }
    $resp = Invoke-RestMethod -Uri "$($st.origin)/api/v1/health" -Method Get -TimeoutSec 2
    if ($resp -and $resp.ok -eq $true -and $resp.instanceId -eq $st.instanceId) {
      return @{ Running = $true; Origin = $st.origin; Port = $st.port }
    }
  } catch {
    # Unreachable or stale
  }
  return @{ Running = $false; Origin = $null; Port = $null }
}

function Open-WorkbenchUrl {
  $h = Get-DaemonHealth
  if (-not $h.Running) {
    $tray.ShowBalloonTip(3000, 'AgentOS Core', '后台服务未运行，正在启动...', [System.Windows.Forms.ToolTipIcon]::Info)
    Invoke-DaemonCli @('start')
    return
  }
  if (Test-Path -LiteralPath $tokenPath) {
    $tok = (Get-Content -LiteralPath $tokenPath -Raw -Encoding UTF8).Trim()
    if ($tok) {
      Start-Process -FilePath "$($h.Origin)/#access=$tok"
      return
    }
  }
  Start-Process -FilePath $h.Origin
}

# Synthesize crisp 16x16 status icons (teal = online, slate = offline) without external .ico files
function New-StatusIcon([System.Drawing.Color]$FillColor) {
  $bmp = New-Object System.Drawing.Bitmap(16, 16)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush($FillColor)
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 1.5)
  $g.FillEllipse($brush, 2, 2, 12, 12)
  $g.DrawEllipse($pen, 2, 2, 12, 12)
  $g.Dispose()
  $brush.Dispose()
  $pen.Dispose()
  $hIcon = $bmp.GetHicon()
  $icon = [System.Drawing.Icon]::FromHandle($hIcon)
  return $icon
}

$iconOnline = New-StatusIcon ([System.Drawing.Color]::FromArgb(16, 185, 129))
$iconOffline = New-StatusIcon ([System.Drawing.Color]::FromArgb(100, 116, 139))

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $iconOffline
$tray.Text = 'AgentOS Core · 检测中...'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemStatus = $menu.Items.Add('状态: 检测中...')
$itemStatus.Enabled = $false
[void]$menu.Items.Add('-')

$itemOpen = $menu.Items.Add('打开 Web Workbench')
$itemOpen.Add_Click({ Open-WorkbenchUrl })

$itemLogs = $menu.Items.Add('查看运行日志')
$itemLogs.Add_Click({
  if (Test-Path -LiteralPath $logPath) {
    Start-Process -FilePath 'notepad.exe' -ArgumentList "`"$logPath`""
  } else {
    $tray.ShowBalloonTip(2500, 'AgentOS Core', '暂无日志文件', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})

[void]$menu.Items.Add('-')

$itemStartRestart = $menu.Items.Add('启动 / 重启后台服务')
$itemStartRestart.Add_Click({
  $tray.ShowBalloonTip(2500, 'AgentOS Core', '正在重启后台服务...', [System.Windows.Forms.ToolTipIcon]::Info)
  Invoke-DaemonCli @('restart')
})

$itemStop = $menu.Items.Add('停止后台服务')
$itemStop.Add_Click({
  $tray.ShowBalloonTip(2500, 'AgentOS Core', '正在优雅停止后台服务...', [System.Windows.Forms.ToolTipIcon]::Info)
  Invoke-DaemonCli @('stop')
})

[void]$menu.Items.Add('-')

$itemExitOnly = $menu.Items.Add('退出托盘（保持后台运行）')
$itemExitOnly.Add_Click({
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$itemStopAndExit = $menu.Items.Add('停止服务并退出托盘')
$itemStopAndExit.Add_Click({
  Invoke-DaemonCli @('stop')
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Open-WorkbenchUrl })

$script:lastOnline = $null
function Refresh-TrayState {
  $h = Get-DaemonHealth
  if ($h.Running) {
    $tray.Icon = $iconOnline
    $tray.Text = "AgentOS Core · 运行中 ($($h.Origin))"
    $itemStatus.Text = "状态: 运行中 ($($h.Origin))"
    if ($script:lastOnline -eq $false) {
      $tray.ShowBalloonTip(2500, 'AgentOS Core', "后台服务已恢复 ($($h.Origin))", [System.Windows.Forms.ToolTipIcon]::Info)
    }
    $script:lastOnline = $true
  } else {
    $tray.Icon = $iconOffline
    $tray.Text = 'AgentOS Core · 已停止'
    $itemStatus.Text = '状态: 已停止'
    if ($script:lastOnline -eq $true) {
      $tray.ShowBalloonTip(3000, 'AgentOS Core', '后台服务已停止或不可达', [System.Windows.Forms.ToolTipIcon]::Warning)
    }
    $script:lastOnline = $false
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 8000
$timer.Add_Tick({ Refresh-TrayState })
Refresh-TrayState
$timer.Start()

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $timer.Dispose()
  $tray.Visible = $false
  $tray.Dispose()
  $mutex.ReleaseMutex() | Out-Null
  $mutex.Dispose()
}
