@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" -B main_scraper.py %*
) else (
    where py >nul 2>nul
    if errorlevel 1 (
        python -B main_scraper.py %*
    ) else (
        py -3 -B main_scraper.py %*
    )
)
set "SCRAPER_EXIT=%ERRORLEVEL%"
if not "%SCRAPER_EXIT%"=="0" echo 运行未完成，请查看上方提示和 README.md。
pause
exit /b %SCRAPER_EXIT%
