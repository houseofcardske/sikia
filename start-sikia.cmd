@echo off
cd /d "%~dp0"
echo Starting Sikia...
docker compose up -d
taskkill /IM node.exe /F >nul 2>&1
start "Sikia API" cmd /k npm run api
timeout /t 6 /nobreak >nul
start "Sikia Web" cmd /k npm run web
timeout /t 8 /nobreak >nul
start http://localhost:5173
