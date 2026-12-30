@echo off
rem SUNSET Linux Manager 원클릭 셋업 (Windows 체험 전용)
rem
rem 이 파일은 Windows에서 Podman 스택(가상 계정 mock)으로 제품을
rem 체험하기 위한 보조 경로입니다. 실제 리눅스 호스트 계정 관리는
rem 리눅스 서버에서 단일 바이너리를 직접 설치해야 합니다:
rem   ./full-setup.sh --host   또는   sudo scripts/install.sh
rem (판단 근거: docs/deployment.md "Windows full-setup.bat" 참고)
rem
rem Podman 확인/설치 -> 머신 시작 -> compose 탐색 -> .env 생성 -> 빌드/기동 -> 헬스 체크
rem 사용법: full-setup.bat [--demo] [--reset] [--yes]
rem
rem 기본값은 운영 전제입니다: 데모 계정 없음(SEED_DEMO=0), 관리자 비밀번호와
rem 에이전트 토큰은 CSPRNG로 무작위 생성, loopback(127.0.0.1) 바인딩.
rem --demo 를 명시한 경우에만 데모 계정을 켜고 loopback으로 고정합니다.
setlocal EnableDelayedExpansion
cd /d "%~dp0"
set RESET=0
set ASSUME_YES=0
set DEMO=0
for %%A in (%*) do (
  if /I "%%A"=="--reset" set RESET=1
  if /I "%%A"=="--yes" set ASSUME_YES=1
  if /I "%%A"=="--demo" set DEMO=1
  if /I "%%A"=="--help" goto :help
)
goto :main
:help
echo 사용법: full-setup.bat [--demo] [--reset] [--yes]
echo   --demo   데모 계정을 명시적으로 켜고 loopback으로 고정
echo   --reset  이 체크아웃의 데이터와 .env를 지우고 새로 설치
echo   --yes    확인 프롬프트 없이 진행
exit /b 0
:main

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

rem 체크아웃 경로 해시로 프로젝트명을 고유화합니다(타 체크아웃 볼륨 보호).
for /f %%H in ('powershell -NoProfile -Command "$s=[Text.Encoding]::UTF8.GetBytes((Get-Location).Path); $h=[Security.Cryptography.SHA256]::Create().ComputeHash($s); -join ($h[0..3] | ForEach-Object { $_.ToString('x2') })"') do set PATH_HASH=%%H
set DEFAULT_PROJECT=sunset-linux-manager-!PATH_HASH!

if "%RESET%"=="1" (
  if "%ASSUME_YES%"=="0" (
    set /p ANSWER=이 체크아웃의 데이터와 .env를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N]
    if /I not "!ANSWER!"=="y" (
      echo [full-setup] 취소했습니다.
      exit /b 0
    )
  )
  if not exist .env (
    call :random_hex 32 TOKEN
    call :random_hex 12 ADMIN_PW_TMP
    > .env echo COMPOSE_PROJECT_NAME=!DEFAULT_PROJECT!
    >> .env echo AGENT_TOKEN=!TOKEN!
    >> .env echo ADMIN_PASSWORD=!ADMIN_PW_TMP!
  )
  call :read_env COMPOSE_PROJECT_NAME PROJECT
  if not defined PROJECT (
    >> .env echo COMPOSE_PROJECT_NAME=!DEFAULT_PROJECT!
    set PROJECT=!DEFAULT_PROJECT!
  )
  !COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env down -v
  if errorlevel 1 (
    echo [full-setup] 실패: 기존 스택 종료와 볼륨 삭제에 실패해 중단합니다. .env는 지우지 않았습니다.
    exit /b 1
  )
  del /q .env >nul 2>nul
  echo [full-setup] 기존 데이터를 지웠습니다.
)

set NEW_ADMIN_PASSWORD=
if not exist .env (
  echo [full-setup] 비밀값을 생성해 .env를 만듭니다.
  call :random_hex 32 TOKEN
  call :random_hex 12 NEW_ADMIN_PASSWORD
  set SEED_VALUE=0
  if "%DEMO%"=="1" set SEED_VALUE=1
  > .env echo # SUNSET Linux Manager 로컬 설정 - full-setup이 생성했습니다. 비밀값을 공유하거나 커밋하지 마십시오.
  >> .env echo COMPOSE_PROJECT_NAME=!DEFAULT_PROJECT!
  >> .env echo CONSOLE_PORT=3300
  >> .env echo BIND_HOST=127.0.0.1
  >> .env echo AGENT_MODE=mock
  >> .env echo AGENT_TOKEN=!TOKEN!
  >> .env echo ADMIN_USERNAME=admin
  >> .env echo ADMIN_PASSWORD=!NEW_ADMIN_PASSWORD!
  >> .env echo SEED_DEMO=!SEED_VALUE!
  >> .env echo SESSION_HOURS=12
) else (
  echo [full-setup] 기존 .env를 재사용합니다. 빠진 키만 보완합니다.
  call :ensure_key COMPOSE_PROJECT_NAME !DEFAULT_PROJECT!
  call :ensure_key CONSOLE_PORT 3300
  call :ensure_key BIND_HOST 127.0.0.1
  call :ensure_key AGENT_MODE mock
  call :ensure_key ADMIN_USERNAME admin
  call :ensure_key SEED_DEMO 0
  call :ensure_key SESSION_HOURS 12
  call :read_env AGENT_TOKEN EXISTING_TOKEN
  if not defined EXISTING_TOKEN (
    call :random_hex 32 TOKEN
    call :set_key AGENT_TOKEN !TOKEN!
    echo [full-setup] .env에 AGENT_TOKEN을 새로 생성했습니다.
  )
  call :read_env ADMIN_PASSWORD EXISTING_PW
  if not defined EXISTING_PW (
    call :random_hex 12 NEW_ADMIN_PASSWORD
    call :set_key ADMIN_PASSWORD !NEW_ADMIN_PASSWORD!
    echo [full-setup] .env에 ADMIN_PASSWORD를 무작위로 생성했습니다.
  )
)

if "%DEMO%"=="1" (
  call :set_key SEED_DEMO 1
  call :set_key BIND_HOST 127.0.0.1
  echo [full-setup] 주의: 데모 모드입니다. 데모 계정이 생기며 loopback으로만 열립니다.
)

rem 데모 계정이 켜진 채 외부 바인딩이면 중단합니다.
call :read_env SEED_DEMO SEED_NOW
call :read_env BIND_HOST BIND_NOW
if not defined BIND_NOW set BIND_NOW=127.0.0.1
if "!SEED_NOW!"=="1" if not "!BIND_NOW!"=="127.0.0.1" if not "!BIND_NOW!"=="::1" if not "!BIND_NOW!"=="localhost" (
  echo [full-setup] 실패: SEED_DEMO=1 상태에서는 loopback 바인딩만 허용합니다. .env의 BIND_HOST를 127.0.0.1로 바꾸거나 SEED_DEMO=0으로 끄십시오.
  exit /b 1
)

rem .env ACL: 현재 사용자만 접근하도록 제한합니다.
icacls .env /inheritance:r /grant:r "%USERNAME%":F >nul 2>nul
if errorlevel 1 echo [full-setup] 주의: .env ACL 제한에 실패했습니다. 파일 권한을 직접 확인하십시오.

call :read_env COMPOSE_PROJECT_NAME PROJECT
if not defined PROJECT set PROJECT=!DEFAULT_PROJECT!
call :read_env CONSOLE_PORT CONSOLE_PORT_NOW
if not defined CONSOLE_PORT_NOW set CONSOLE_PORT_NOW=3300
call :read_env ADMIN_USERNAME ADMIN_USER_NOW
if not defined ADMIN_USER_NOW set ADMIN_USER_NOW=admin

echo [full-setup] 이미지를 빌드하고 기동합니다. 처음이면 몇 분 걸릴 수 있습니다.
!COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env up -d --build
if errorlevel 1 (
  echo [full-setup] 첫 기동 실패, 자동 복구를 시도합니다.
  !COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env down >nul 2>nul
  podman machine stop >nul 2>nul
  podman machine start >nul 2>nul
  !COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env up -d --build
  if errorlevel 1 (
    echo [full-setup] 실패: 기동에 실패했습니다. 로그를 확인하십시오.
    !COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env logs --tail 80
    exit /b 1
  )
)
echo [full-setup] 헬스 체크를 기다립니다: http://127.0.0.1:!CONSOLE_PORT_NOW!/api/health
for /l %%I in (1,1,60) do (
  curl -fsS http://127.0.0.1:!CONSOLE_PORT_NOW!/api/health >nul 2>nul && goto healthy
  timeout /t 3 /nobreak >nul
)
echo [full-setup] 실패: 헬스 체크가 시간 안에 통과하지 못했습니다.
!COMPOSE! -p !PROJECT! -f deploy\podman\compose.yaml --env-file .env logs --tail 80
exit /b 1
:healthy
echo.
echo ============================================================
echo  SUNSET Linux Manager 설치 완료 (Windows 체험용 Podman 스택, 가상 계정 mock)
echo  접속:     http://localhost:!CONSOLE_PORT_NOW!
if defined NEW_ADMIN_PASSWORD (
  echo  관리자:   !ADMIN_USER_NOW! / !NEW_ADMIN_PASSWORD!
  echo  이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요.
) else (
  echo  관리자:   !ADMIN_USER_NOW! ^(비밀번호는 기존 .env 값 유지^)
)
if "!SEED_NOW!"=="1" (
  echo  데모 계정: operator / operator1234! , viewer / viewer1234!
  echo  데모 모드입니다. loopback으로만 열리며 실제 호스트 계정은 건드리지 않습니다.
) else (
  echo  데모 계정은 만들지 않았습니다^(SEED_DEMO=0^).
  echo  체험용 데모 계정이 필요하면 full-setup.bat --demo 로 실행하세요.
)
echo  실제 호스트 계정 관리는 리눅스에서 full-setup.sh --host 로 설치하세요.
echo ============================================================
endlocal
exit /b 0

rem --- 서브루틴 -------------------------------------------------------------
:random_hex
rem %1=바이트 수, %2=결과 변수명. CSPRNG(RandomNumberGenerator) 사용.
for /f %%T in ('powershell -NoProfile -Command "$b=New-Object byte[] %1; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })"') do set %2=%%T
goto :eof

:read_env
rem %1=키, %2=결과 변수명. 없으면 변수를 비웁니다.
set %2=
for /f "usebackq tokens=1,* delims==" %%K in (".env") do (
  if "%%K"=="%1" set %2=%%L
)
goto :eof

:ensure_key
rem %1=키, %2=기본값. 키가 없을 때만 추가합니다.
call :read_env %1 ENSURE_TMP
if not defined ENSURE_TMP >> .env echo %1=%2
goto :eof

:set_key
rem %1=키, %2=값. 기존 키를 교체하거나 추가합니다.
powershell -NoProfile -Command "$p='.env'; $lines=@(Get-Content $p | Where-Object { $_ -notmatch '^%1=' }); $lines += '%1=%2'; Set-Content -Path $p -Value $lines -Encoding ascii"
goto :eof
