@echo off
powershell.exe -NoProfile -File "%~dp0deploy\Start-Lab.ps1" -Admin
if errorlevel 1 pause
