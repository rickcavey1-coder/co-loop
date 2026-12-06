# Adds a Startup-folder shortcut that runs the CoLoop server hidden when you sign in.
# The Settings page on the board runs this too. -Dir overrides the Startup folder.
# Run it yourself:  powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1
# To undo it, delete "CoLoop.lnk" from the folder that opens with:  explorer shell:startup
param([string]$Dir = [Environment]::GetFolderPath('Startup'))
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source
$link = Join-Path $Dir 'CoLoop.lnk'

$inner = "Start-Process -WindowStyle Hidden -FilePath '$($node -replace "'", "''")' -ArgumentList 'server.js' -WorkingDirectory '$($root -replace "'", "''")'"

$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = "-NoProfile -WindowStyle Hidden -Command `"$inner`""
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 7
$shortcut.Description = 'CoLoop project board'
$shortcut.Save()

Write-Host "Added $link"
Write-Host 'CoLoop will start hidden at your next sign-in: http://localhost:4477'
