# 打包 Windows 免安装版：在仓库根目录运行  pwsh -File packaging\build_windows.ps1
# 需要：PowerShell 7（pwsh）、uv、Node.js 22（只在打包机上需要；用的人什么都不用装）
# 输出：packaging\dist\workbench-win64-<版本>.zip 和同名 .sha256
$ErrorActionPreference = "Stop"
# 原生命令（npm / uv / git）失败不会触发 Stop，统一检查退出码
function Run([scriptblock]$Cmd, [string]$What) {
    & $Cmd
    if ($LASTEXITCODE -ne 0) { throw "$What 失败（退出码 $LASTEXITCODE）" }
}
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$Version = (git describe --tags --always --dirty 2>$null)
if (-not $Version) { $Version = "dev-" + (Get-Date -Format "yyyyMMdd") }
New-Item -ItemType Directory -Force packaging\build | Out-Null
Set-Content -Path packaging\build\version.txt -Value $Version -Encoding utf8
Write-Host "== 版本 $Version"

Write-Host "== 构建前端"
Push-Location frontend
Run { npm ci --no-audit --no-fund } "npm ci"
Run { npm run build } "前端构建"
Pop-Location

Write-Host "== 安装后端依赖（含 ZLG 插件和打包工具）"
Push-Location backend
Run { uv sync --group package } "uv sync"
uv pip install zlgcan
if ($LASTEXITCODE -ne 0) { Write-Warning "zlgcan 没装上：免安装版里不带 ZLG 支持" }

Write-Host "== PyInstaller"
Run { uv run --group package pyinstaller ..\packaging\workbench.spec --noconfirm --distpath ..\packaging\build\dist --workpath ..\packaging\build\work } "PyInstaller"
Pop-Location

$App = "packaging\build\dist\workbench"
Copy-Item workbench.env.example "$App\workbench.env.example"
Copy-Item packaging\README.txt "$App\README.txt"   # 用英文文件名：zip 里的中文文件名在部分解压工具里会乱码

Write-Host "== 自检"
& "$App\workbench.exe" --smoke --port 18123
if ($LASTEXITCODE -ne 0) { throw "自检失败" }
Remove-Item -Recurse -Force "$App\data" -ErrorAction SilentlyContinue   # 自检产生的数据不打进包里

New-Item -ItemType Directory -Force packaging\dist | Out-Null
$Zip = "packaging\dist\workbench-win64-$Version.zip"
if (Test-Path $Zip) { Remove-Item $Zip }
Compress-Archive -Path $App -DestinationPath $Zip -CompressionLevel Optimal
$Hash = (Get-FileHash $Zip -Algorithm SHA256).Hash.ToLower()
# 用 LF 行尾：Linux / Mac 上 sha256sum -c 遇到 CRLF 会把回车当成文件名的一部分
[IO.File]::WriteAllText((Join-Path $Root "$Zip.sha256"), "$Hash  $(Split-Path -Leaf $Zip)`n")
Write-Host "== 完成：$Zip"
Write-Host "   SHA256 $Hash"
