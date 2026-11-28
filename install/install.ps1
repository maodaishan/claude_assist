# CCDeck 安装 / 更新脚本（Windows PowerShell 5.1+）
# 用法：双击同目录下的 install.cmd
# - 第一次：从镜像站下载 Electron 运行时（约 110MB，校验 SHA256），装到 %LOCALAPPDATA%\CCDeck
# - 以后：只替换程序本身（app.zip，约 1MB），运行时已存在就跳过下载
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # PS 5.1 的进度条会让下载慢很多
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ElectronVersion = '__ELECTRON_VERSION__'
$ElectronSha256  = '__ELECTRON_SHA256__'
$Here    = Split-Path -Parent $MyInvocation.MyCommand.Path
$Dest    = Join-Path $env:LOCALAPPDATA 'CCDeck'
$AppZip  = Join-Path $Here 'app.zip'
$Marker  = Join-Path $Dest 'electron-version.txt'
$ZipName = "electron-v$ElectronVersion-win32-x64.zip"
$Mirrors = @(
  "https://registry.npmmirror.com/-/binary/electron/v$ElectronVersion/$ZipName",
  "https://github.com/electron/electron/releases/download/v$ElectronVersion/$ZipName"
)

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }

function Download($urls, $out) {
  foreach ($u in $urls) {
    Say "下载 $u"
    try {
      if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        & curl.exe -fL --retry 3 --progress-bar -o $out $u
        if ($LASTEXITCODE -ne 0) { throw "curl 退出码 $LASTEXITCODE" }
      } else {
        Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $out
      }
      return
    } catch {
      Say "  失败：$($_.Exception.Message)，换下一个地址" 'Yellow'
    }
  }
  throw '所有下载地址都失败了'
}

if (-not (Test-Path $AppZip)) { throw "找不到 $AppZip（app.zip 要和本脚本放在同一个文件夹）" }

$running = Get-Process -Name CCDeck -ErrorAction SilentlyContinue
if ($running) {
  Say '检测到 CCDeck 正在运行，先关闭它（VPS 上的对话不受影响）…' 'Yellow'
  $running | Stop-Process -Force
  Start-Sleep -Seconds 1
}

# ---- 1. Electron 运行时
$have = if (Test-Path $Marker) { (Get-Content $Marker -Raw).Trim() } else { '' }
if ($have -ne $ElectronVersion -or -not (Test-Path (Join-Path $Dest 'CCDeck.exe'))) {
  $tmp = Join-Path $env:TEMP $ZipName
  $ok = $false
  if (Test-Path $tmp) { $ok = ((Get-FileHash $tmp -Algorithm SHA256).Hash -eq $ElectronSha256) }
  if (-not $ok) {
    Download $Mirrors $tmp
    $h = (Get-FileHash $tmp -Algorithm SHA256).Hash
    if ($h -ne $ElectronSha256) { Remove-Item $tmp -Force; throw "Electron 包校验失败（$h），请重试" }
  }
  Say '校验通过，解压运行时…'
  if (Test-Path $Dest) { Remove-Item $Dest -Recurse -Force }
  New-Item -ItemType Directory -Path $Dest | Out-Null
  [IO.Compression.ZipFile]::ExtractToDirectory($tmp, $Dest)
  Rename-Item (Join-Path $Dest 'electron.exe') 'CCDeck.exe'
  Remove-Item (Join-Path $Dest 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue
  Set-Content -Path $Marker -Value $ElectronVersion -Encoding ASCII
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
} else {
  Say "Electron $ElectronVersion 已安装，跳过下载"
}

# ---- 2. 程序本身
Say '安装程序文件…'
$res = Join-Path $Dest 'resources'
$appDir = Join-Path $res 'app'
if (Test-Path $appDir) { Remove-Item $appDir -Recurse -Force }
[IO.Compression.ZipFile]::ExtractToDirectory($AppZip, $res)
if (-not (Test-Path (Join-Path $appDir 'main.js'))) { throw 'app.zip 内容不对（缺少 app\main.js）' }
$ver = (Get-Content (Join-Path $appDir 'package.json') -Raw | ConvertFrom-Json).version

# ---- 3. 桌面快捷方式
$exe = Join-Path $Dest 'CCDeck.exe'
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'CCDeck.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = $exe
$s.WorkingDirectory = $Dest
$s.Description = 'CCDeck'
$s.Save()

Say "完成：CCDeck $ver 已安装到 $Dest，桌面已创建快捷方式。" 'Green'
Start-Process $exe
