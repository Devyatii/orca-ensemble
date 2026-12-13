@echo off
rem The Agent Team plugin's command for agents whose shell is PowerShell or cmd on Windows; bin\agent-team is the
rem same command for Git Bash and other POSIX shells. See `agent-team help`.
setlocal
set "AGENT_TEAM_SCRIPT=%~dp0..\dist\agent-team.cjs"
where /q node
if not errorlevel 1 goto node
if not defined AGENT_TEAM_NODE goto none
if not exist "%AGENT_TEAM_NODE%" goto none
set "ELECTRON_RUN_AS_NODE=1"
"%AGENT_TEAM_NODE%" "%AGENT_TEAM_SCRIPT%" %*
exit /b %errorlevel%
:node
node "%AGENT_TEAM_SCRIPT%" %*
exit /b %errorlevel%
:none
echo agent-team: no Node.js found to run the command. 1>&2
exit /b 2
