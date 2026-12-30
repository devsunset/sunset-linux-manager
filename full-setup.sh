#!/usr/bin/env bash
# SUNSET Linux Manager 원클릭 셋업 (Linux / macOS / Windows Git Bash)
#
# 클론 후 이 스크립트 하나로:
#   Podman 확인·설치 시도 -> 머신 시작(필요 시) -> compose 제공자 탐색
#   -> 비밀값 생성(.env) -> 이미지 빌드 -> 기동 -> 헬스 체크 대기
#   -> 접속 URL과 관리자 계정 안내
# 실패하면 기존 서비스 종료, 머신 재시작, 제공자 재탐색 후 자동으로
# 다시 시도합니다. 여러 번 실행해도 안전합니다(멱등).
#
# 기본은 데모 모드입니다: 가상 리눅스 계정으로 전체 기능을 체험하며
# 실제 호스트 계정은 건드리지 않습니다. 실제 호스트 관리로 전환하려면
# docs/deployment.md의 systemd 에이전트 설치를 따르세요.
#
# 사용법:
#   ./full-setup.sh            설치 또는 재기동
#   ./full-setup.sh --reset    기존 데이터(볼륨)와 .env를 지우고 새로 설치
#                              (확인 프롬프트 기본값은 취소입니다)
#   ./full-setup.sh --yes      확인 프롬프트 없이 진행(--reset과 함께)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT" || exit 1
COMPOSE_FILE="deploy/podman/compose.yaml"
ENV_FILE=".env"
ASSUME_YES=0
RESET=0
COMPOSE=()

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --reset) RESET=1 ;;
    --help|-h) grep '^# ' "$0" | head -n 20 | sed 's/^# //'; exit 0 ;;
    *) echo "알 수 없는 옵션입니다: $arg (--help 참고)" >&2; exit 2 ;;
  esac
done

log() { echo "[full-setup] $*"; }
warn() { echo "[full-setup] 주의: $*" >&2; }
die() { echo "[full-setup] 실패: $*" >&2; exit 1; }

random_secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1";
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}
read_env() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

install_podman() {
  log "Podman이 없어 자동 설치를 시도합니다."
  case "$(uname -s)" in
    Darwin) command -v brew >/dev/null 2>&1 && brew install podman && return 0 ;;
    MINGW*|MSYS*|CYGWIN*)
      command -v winget >/dev/null 2>&1 && winget install --id RedHat.Podman --exact \
        --accept-source-agreements --accept-package-agreements && return 0 ;;
    Linux)
      if command -v dnf >/dev/null 2>&1; then sudo dnf install -y podman && return 0;
      elif command -v apt-get >/dev/null 2>&1; then sudo apt-get update && sudo apt-get install -y podman && return 0;
      elif command -v pacman >/dev/null 2>&1; then sudo pacman -Sy --noconfirm podman && return 0; fi ;;
  esac
  return 1
}

ensure_podman() {
  command -v podman >/dev/null 2>&1 || install_podman \
    || die "Podman을 자동 설치하지 못했습니다. https://podman.io/docs/installation 에서 설치한 뒤 다시 실행하십시오."
  log "Podman 확인: $(podman --version 2>/dev/null || echo '버전 확인 불가')"
  case "$(uname -s)" in
    Darwin|MINGW*|MSYS*|CYGWIN*)
      if ! podman info >/dev/null 2>&1; then
        log "Podman 머신을 시작합니다(처음이면 초기화에 몇 분 걸릴 수 있습니다)."
        podman machine init >/dev/null 2>&1 || true
        podman machine start || die "Podman 머신을 시작하지 못했습니다. 'podman machine start'를 직접 실행해 오류를 확인하십시오."
      fi ;;
  esac
  podman info >/dev/null 2>&1 || die "Podman에 연결할 수 없습니다. 'podman info' 출력을 확인하십시오."
}

restart_machine() {
  case "$(uname -s)" in
    Darwin|MINGW*|MSYS*|CYGWIN*)
      log "자동 복구: Podman 머신을 재시작합니다."
      podman machine stop >/dev/null 2>&1 || true
      podman machine start >/dev/null 2>&1 || warn "머신 재시작에 실패했습니다." ;;
  esac
}

detect_compose() {
  COMPOSE=()
  if podman compose version >/dev/null 2>&1; then COMPOSE=(podman compose); return 0; fi
  if command -v podman-compose >/dev/null 2>&1; then COMPOSE=(podman-compose); return 0; fi
  if [ -x "$HOME/.local/bin/podman-compose" ]; then COMPOSE=("$HOME/.local/bin/podman-compose"); return 0; fi
  return 1
}

ensure_compose() {
  if detect_compose; then log "compose 제공자: ${COMPOSE[*]}"; return 0; fi
  log "compose 제공자가 없어 podman-compose 자동 설치를 시도합니다."
  local pip=""
  command -v pip3 >/dev/null 2>&1 && pip="pip3"
  [ -z "$pip" ] && command -v pip >/dev/null 2>&1 && pip="pip"
  if [ -n "$pip" ]; then "$pip" install --user podman-compose || "$pip" install podman-compose || true;
  elif command -v brew >/dev/null 2>&1; then brew install podman-compose || true; fi
  detect_compose && { log "compose 제공자: ${COMPOSE[*]}"; return 0; }
  die "compose 제공자를 찾지 못했습니다. 'pip install podman-compose' 또는 Podman 4.7 이상을 설치한 뒤 다시 실행하십시오."
}

compose() { "${COMPOSE[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

ensure_env() {
  if [ -f "$ENV_FILE" ]; then
    log "기존 .env를 재사용합니다(비밀값과 관리자 계정 유지)."
    local key
    for key in AGENT_TOKEN; do
      if [ -z "$(read_env "$key")" ]; then
        echo "$key=$(random_secret 32)" >> "$ENV_FILE"
        log ".env에 $key를 새로 생성했습니다."
      fi
    done
    local pair
    for pair in "CONSOLE_PORT=3300" "ADMIN_USERNAME=admin" "ADMIN_PASSWORD=admin1234!" \
                "SEED_DEMO=true" "AGENT_MODE=mock" "SESSION_HOURS=12"; do
      key="${pair%%=*}"
      grep -q "^$key=" "$ENV_FILE" || echo "$pair" >> "$ENV_FILE"
    done
    return 0
  fi
  log "비밀값을 생성해 .env를 만듭니다(이 파일은 git에 올라가지 않습니다)."
  local agent_token
  agent_token="$(random_secret 32)"
  cat > "$ENV_FILE" <<EOF
# SUNSET Linux Manager 로컬 설정 - full-setup이 생성했습니다. 비밀값을 공유·커밋하지 마십시오.
CONSOLE_PORT=3300
AGENT_MODE=mock
AGENT_TOKEN=$agent_token
ADMIN_USERNAME=admin
ADMIN_PASSWORD=admin1234!
SEED_DEMO=true
SESSION_HOURS=12
EOF
  chmod 600 "$ENV_FILE" 2>/dev/null || true
}

wait_health() {
  local port i
  port="$(read_env CONSOLE_PORT)"; port="${port:-3300}"
  log "헬스 체크를 기다립니다: http://127.0.0.1:$port/api/health"
  for i in $(seq 1 60); do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && return 0
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O /dev/null "http://127.0.0.1:$port/api/health" 2>/dev/null && return 0
    else
      return 0
    fi
    sleep 3
  done
  return 1
}

start_stack() {
  log "이미지를 빌드하고 기동합니다(처음이면 몇 분 걸릴 수 있습니다)."
  compose up -d --build || return 1
  wait_health
}

main() {
  ensure_podman
  ensure_compose
  if [ "$RESET" -eq 1 ]; then
    if [ "$ASSUME_YES" -ne 1 ]; then
      printf "기존 데이터(볼륨)와 .env를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N] "
      read -r answer
      case "$answer" in y|Y|yes|YES) ;; *) log "취소했습니다."; exit 0 ;; esac
    fi
    [ -f "$ENV_FILE" ] || echo "AGENT_TOKEN=reset" > "$ENV_FILE"
    compose down -v >/dev/null 2>&1 || true
    rm -f "$ENV_FILE"
    log "기존 데이터를 지웠습니다."
  fi
  ensure_env
  if ! start_stack; then
    warn "첫 기동에 실패해 자동 복구를 시도합니다."
    compose down >/dev/null 2>&1 || true
    restart_machine
    ensure_compose
    start_stack || { compose logs --tail 80 || true; die "기동에 실패했습니다. 위 로그를 확인하십시오."; }
  fi
  local port admin_user admin_pass
  port="$(read_env CONSOLE_PORT)"; port="${port:-3300}"
  admin_user="$(read_env ADMIN_USERNAME)"; admin_user="${admin_user:-admin}"
  admin_pass="$(read_env ADMIN_PASSWORD)"; admin_pass="${admin_pass:-admin1234!}"
  echo ""
  echo "============================================================"
  echo " SUNSET Linux Manager 설치 완료"
  echo " 접속:     http://localhost:$port"
  echo " 관리자:   $admin_user / $admin_pass"
  echo " 데모 계정: operator / operator1234! , viewer / viewer1234!"
  echo " 현재 데모 모드입니다. 가상 리눅스 계정으로 전체 기능을"
  echo " 체험하며 실제 호스트 계정은 건드리지 않습니다."
  echo " 로그인 후 관리자 비밀번호를 즉시 변경하세요."
  echo "============================================================"
}
main
