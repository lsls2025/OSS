@echo off
set GOPROXY=https://goproxy.cn,direct
set GOSUMDB=off
set GOFLAGS=-mod=mod
cd /d "%~dp0"
"C:\Users\xinia\Go64\go\bin\go.exe" build -ldflags "-H=windowsgui -s -w" -o "E:\Î¢ÐÅ·À³·»Ø\wxarc.exe" .
if errorlevel 1 (echo BUILD FAILED & pause) else (echo BUILD OK)
