@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0

if "%WB_HOST%"=="" set WB_HOST=127.0.0.1
if "%WB_PORT%"=="" set WB_PORT=8000

echo [1/2] Building frontend...
pushd frontend
call npm install --no-audit --no-fund || goto :error
call npm run build || goto :error
popd

echo [2/2] Starting backend http://%WB_HOST%:%WB_PORT%
pushd backend
uv sync || goto :error
uv run uvicorn app.main:app --host %WB_HOST% --port %WB_PORT%
popd
goto :eof

:error
echo Failed, see errors above.
pause
exit /b 1
