@echo off
setlocal
set "NODE_DEBUG="
set "NODE_DEBUG_NATIVE="
set "NODE_OPTIONS="
node.exe "%~dp0relay.mjs" launch
if errorlevel 1 pause
