@echo off
rem SUNSET Linux Manager 원클릭 셋업 (Windows)
rem Podman 확인/설치 -> 머신 시작 -> compose 탐색 -> .env 생성 -> 빌드/기동 -> 헬스 체크
rem 사용법: full-setup.bat [--reset] [--yes]
setlocal EnableDelayedExpansion
cd /d "%~dp0"
set RESET=0
set ASSUME_YES=0
for %%A in (%*) do (
  if /I "%%A"=="--reset" set RESET=1
  if /I "%%A"=="--yes" set ASSUME_YES=1
)
where podman >nul 2>nul
if errorlevel 1 (
  echo [full-setup] Podman이 없어 winget으로 설치를 시도합니다.
  winget install --id RedHat.Podman --exact --accept-source-agreements --accept-package-agreements
  where podman >nul 2>nul
  if errorlevel 1 (
    echo [full-setup] 실패: Podman 설치 후 새 터미널에서 다시 실행하십시오. https://podman.io/docs/installation
    exit /b 1
  )
)
podman info >nul 2>nul
if errorlevel 1 (
  echo [full-setup] Podman 머신을 시작합니다. 처음이면 몇 분 걸릴 수 있습니다.
  podman machine init >nul 2>nul
  podman machine start
  if errorlevel 1 (
    echo [full-setup] 실패: Podman 머신을 시작하지 못했습니다.
    exit /b 1
  )
)
set COMPOSE=
podman compose version >nul 2>nul && set COMPOSE=podman compose
if not defined COMPOSE (
  where podman-compose >nul 2>nul && set COMPOSE=podman-compose
)
if not defined COMPOSE (
  echo [full-setup] compose 제공자가 없어 podman-compose 설치를 시도합니다.
  pip install --user podman-compose
  where podman-compose >nul 2>nul && set COMPOSE=podman-compose
)
if not defined COMPOSE (
  echo [full-setup] 실패: compose 제공자를 찾지 못했습니다. pip install podman-compose 후 다시 실행하십시오.
  exit /b 1
)
echo [full-setup] compose 제공자: !COMPOSE!
if "%RESET%"=="1" (
  if "%ASSUME_YES%"=="0" (
    set /p ANSWER=기존 데이터와 .env를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N]
    if /I not "!ANSWER!"=="y" (
      echo [full-setup] 취소했습니다.
      exit /b 0
    )
  )
  if not exist .env echo AGENT_TOKEN=reset> .env
  !COMPOSE! -f deploy\podman\compose.yaml --env-file .env down -v >nul 2>nul
  del /q .env >nul 2>nul
  echo [full-setup] 기존 데이터를 지웠습니다.
)
if not exist .env (
  echo [full-setup] 비밀값을 생성해 .env를 만듭니다.
  for /f %%T in ('powershell -NoProfile -Command "[guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')"') do set TOKEN=%%T
  > .env echo # SUNSET Linux Manager 로컬 설정 - full-setup이 생성했습니다.
  >> .env echo CONSOLE_PORT=3300
  >> .env echo AGENT_MODE=mock
  >> .env echo AGENT_TOKEN=!TOKEN!
  >> .env echo ADMIN_USERNAME=admin
  >> .env echo ADMIN_PASSWORD=admin1234!
  >> .env echo SEED_DEMO=true
  >> .env echo SESSION_HOURS=12
)
echo [full-setup] 이미지를 빌드하고 기동합니다. 처음이면 몇 분 걸릴 수 있습니다.
!COMPOSE! -f deploy\podman\compose.yaml --env-file .env up -d --build
if errorlevel 1 (
  echo [full-setup] 첫 기동 실패, 자동 복구를 시도합니다.
  !COMPOSE! -f deploy\podman\compose.yaml --env-file .env down >nul 2>nul
  podman machine stop >nul 2>nul
  podman machine start >nul 2>nul
  !COMPOSE! -f deploy\podman\compose.yaml --env-file .env up -d --build
  if errorlevel 1 (
    echo [full-setup] 실패: 기동에 실패했습니다. 로그를 확인하십시오.
    !COMPOSE! -f deploy\podman\compose.yaml --env-file .env logs --tail 80
    exit /b 1
  )
)
echo [full-setup] 헬스 체크를 기다립니다.
for /l %%I in (1,1,60) do (
  curl -fsS http://127.0.0.1:3300/api/health >nul 2>nul && goto healthy
  timeout /t 3 /nobreak >nul
)
echo [full-setup] 실패: 헬스 체크가 시간 안에 통과하지 못했습니다.
!COMPOSE! -f deploy\podman\compose.yaml --env-file .env logs --tail 80
exit /b 1
:healthy
echo.
echo ============================================================
echo  SUNSET Linux Manager 설치 완료
echo  접속:     http://localhost:3300
echo  관리자:   admin / admin1234!
echo  데모 계정: operator / operator1234! , viewer / viewer1234!
echo  현재 데모 모드입니다. 실제 호스트 계정은 건드리지 않습니다.
echo  로그인 후 관리자 비밀번호를 즉시 변경하세요.
echo ============================================================
endlocal
