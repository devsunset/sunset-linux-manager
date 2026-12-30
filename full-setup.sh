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
# 기본값은 운영 전제입니다:
# - 데모 계정(operator/viewer)은 만들지 않습니다(SEED_DEMO=0).
# - 관리자 비밀번호와 에이전트 토큰은 CSPRNG로 무작위 생성합니다.
#   기본 비밀번호는 없습니다. 생성된 비밀번호는 완료 안내에서 한 번만
#   표시되고, 이후에는 .env(권한 600)에서 확인합니다.
# - 포트는 loopback(127.0.0.1)에만 바인딩합니다. 외부 공개는 .env의
#   BIND_HOST를 바꾸고 앞단에 TLS 리버스 프록시를 두는 구성에서만 하세요.
# - 컨테이너 에이전트는 가상 계정(mock) 모드입니다. 실제 호스트 계정
#   관리는 docs/deployment.md의 systemd 에이전트 설치를 따르세요.
#
# 사용법:
#   ./full-setup.sh            설치 또는 재기동 (데모 계정 없음)
#   ./full-setup.sh --demo     데모 계정을 명시적으로 켜고 loopback으로 고정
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
DEMO=0
COMPOSE=()
NEW_ADMIN_PASSWORD=""

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --reset) RESET=1 ;;
    --demo) DEMO=1 ;;
    --help|-h) grep '^# ' "$0" | head -n 30 | sed 's/^# //'; exit 0 ;;
    *) echo "알 수 없는 옵션입니다: $arg (--help 참고)" >&2; exit 2 ;;
  esac
done

log() { echo "[full-setup] $*"; }
warn() { echo "[full-setup] 주의: $*" >&2; }
die() { echo "[full-setup] 실패: $*" >&2; exit 1; }

random_secret() {
  # CSPRNG: openssl rand 또는 /dev/urandom
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1";
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; echo; fi
}
read_env() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# 체크아웃 경로 해시로 프로젝트명을 고유화합니다. 다른 체크아웃의
# 볼륨·네트워크를 건드리거나 --reset으로 지우는 일을 막습니다.
project_name() {
  local hash
  if command -v sha256sum >/dev/null 2>&1; then
    hash="$(printf '%s' "$ROOT" | sha256sum | cut -c1-8)"
  elif command -v shasum >/dev/null 2>&1; then
    hash="$(printf '%s' "$ROOT" | shasum -a 256 | cut -c1-8)"
  elif command -v openssl >/dev/null 2>&1; then
    hash="$(printf '%s' "$ROOT" | openssl dgst -sha256 | sed 's/.*= //' | cut -c1-8)"
  else
    hash="$(printf '%s' "$ROOT" | cksum | cut -d' ' -f1)"
  fi
  echo "sunset-linux-manager-$hash"
}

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

compose() { "${COMPOSE[@]}" -p "$(read_env COMPOSE_PROJECT_NAME)" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

set_env_key() {
  # $1=key $2=value (기존 값 교체, 없으면 추가)
  if grep -q "^$1=" "$ENV_FILE" 2>/dev/null; then
    # 값에 특수문자가 있어도 안전하게 임시 파일로 교체합니다.
    local tmp
    tmp="$(mktemp)"
    grep -v "^$1=" "$ENV_FILE" > "$tmp" || true
    echo "$1=$2" >> "$tmp"
    cat "$tmp" > "$ENV_FILE"
    rm -f "$tmp"
  else
    echo "$1=$2" >> "$ENV_FILE"
  fi
}

ensure_env() {
  local seed_demo=0
  [ "$DEMO" -eq 1 ] && seed_demo=1
  if [ -f "$ENV_FILE" ]; then
    log "기존 .env를 재사용합니다(비밀값과 관리자 계정 유지, 빠진 키만 보완)."
    if [ -z "$(read_env COMPOSE_PROJECT_NAME)" ]; then
      echo "COMPOSE_PROJECT_NAME=$(project_name)" >> "$ENV_FILE"
      log ".env에 COMPOSE_PROJECT_NAME을 보완했습니다."
    fi
    if [ -z "$(read_env AGENT_TOKEN)" ]; then
      set_env_key AGENT_TOKEN "$(random_secret 32)"
      log ".env에 AGENT_TOKEN을 새로 생성했습니다."
    fi
    if [ -z "$(read_env ADMIN_PASSWORD)" ]; then
      NEW_ADMIN_PASSWORD="$(random_secret 12)"
      set_env_key ADMIN_PASSWORD "$NEW_ADMIN_PASSWORD"
      log ".env에 ADMIN_PASSWORD를 무작위로 생성했습니다."
    fi
    local pair key
    for pair in "CONSOLE_PORT=3300" "BIND_HOST=127.0.0.1" "ADMIN_USERNAME=admin" \
                "SEED_DEMO=0" "AGENT_MODE=mock" "SESSION_HOURS=12"; do
      key="${pair%%=*}"
      grep -q "^$key=" "$ENV_FILE" || echo "$pair" >> "$ENV_FILE"
    done
  else
    log "비밀값을 생성해 .env를 만듭니다(이 파일은 git에 올라가지 않습니다)."
    NEW_ADMIN_PASSWORD="$(random_secret 12)"
    umask 077
    cat > "$ENV_FILE" <<EOF
# SUNSET Linux Manager 로컬 설정 - full-setup이 생성했습니다. 비밀값을 공유·커밋하지 마십시오.
COMPOSE_PROJECT_NAME=$(project_name)
CONSOLE_PORT=3300
BIND_HOST=127.0.0.1
AGENT_MODE=mock
AGENT_TOKEN=$(random_secret 32)
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$NEW_ADMIN_PASSWORD
SEED_DEMO=$seed_demo
SESSION_HOURS=12
EOF
  fi
  chmod 600 "$ENV_FILE" 2>/dev/null || warn ".env 권한을 600으로 바꾸지 못했습니다. 직접 제한하십시오."

  if [ "$DEMO" -eq 1 ]; then
    # 데모 모드는 명시적 opt-in이며 loopback으로 고정합니다.
    set_env_key SEED_DEMO 1
    set_env_key BIND_HOST 127.0.0.1
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    warn "데모 모드입니다. 데모 계정이 생기며 loopback(127.0.0.1)으로만 열립니다."
  fi
  # 데모 계정이 켜진 채 외부 바인딩이면 중단합니다(알려진 비밀번호 노출 방지).
  local seed bind
  seed="$(read_env SEED_DEMO)"
  bind="$(read_env BIND_HOST)"; bind="${bind:-127.0.0.1}"
  if [ "$seed" = "1" ] && [ "$bind" != "127.0.0.1" ] && [ "$bind" != "::1" ] && [ "$bind" != "localhost" ]; then
    die "SEED_DEMO=1(데모 계정) 상태에서는 loopback 바인딩만 허용합니다. .env의 BIND_HOST를 127.0.0.1로 바꾸거나 SEED_DEMO=0으로 끄십시오."
  fi
}

wait_health() {
  local port i
  port="$(read_env CONSOLE_PORT)"; port="${port:-3300}"
  log "헬스 체크를 기다립니다: http://127.0.0.1:$port/api/health"
  for i in $(seq 1 60); do
    : "$i"
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && return 0
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O /dev/null "http://127.0.0.1:$port/api/health" 2>/dev/null && return 0
    else
      warn "curl/wget이 없어 헬스 체크를 건너뜁니다."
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
      printf "이 체크아웃의 데이터(볼륨)와 .env를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N] "
      read -r answer
      case "$answer" in y|Y|yes|YES) ;; *) log "취소했습니다."; exit 0 ;; esac
    fi
    if [ ! -f "$ENV_FILE" ]; then
      # down에 필요한 최소 .env만 임시로 만듭니다(프로젝트명 고유화 포함).
      umask 077
      cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=$(project_name)
AGENT_TOKEN=$(random_secret 32)
ADMIN_PASSWORD=$(random_secret 12)
EOF
      chmod 600 "$ENV_FILE" 2>/dev/null || true
    fi
    if [ -z "$(read_env COMPOSE_PROJECT_NAME)" ]; then
      echo "COMPOSE_PROJECT_NAME=$(project_name)" >> "$ENV_FILE"
    fi
    # reset 실패 시 중단합니다. 볼륨이 지워졌는지 모르는 채 .env만
    # 지우고 새로 설치하는 일을 막습니다.
    if ! compose down -v; then
      die "기존 스택 종료·볼륨 삭제에 실패해 중단합니다. .env는 지우지 않았습니다. 위 오류를 해결한 뒤 다시 실행하십시오."
    fi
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
  local port admin_user seed
  port="$(read_env CONSOLE_PORT)"; port="${port:-3300}"
  admin_user="$(read_env ADMIN_USERNAME)"; admin_user="${admin_user:-admin}"
  seed="$(read_env SEED_DEMO)"
  echo ""
  echo "============================================================"
  echo " SUNSET Linux Manager 설치 완료"
  echo " 접속:     http://localhost:$port"
  if [ -n "$NEW_ADMIN_PASSWORD" ]; then
    echo " 관리자:   $admin_user / $NEW_ADMIN_PASSWORD"
    echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
  else
    echo " 관리자:   $admin_user (비밀번호는 기존 .env 값 유지)"
  fi
  if [ "$seed" = "1" ]; then
    echo " 데모 계정: operator / operator1234! , viewer / viewer1234!"
    echo " 데모 모드입니다. loopback으로만 열리며, 실제 호스트 계정은"
    echo " 건드리지 않습니다. 운영 전환 시 --reset 후 데모 없이 설치하세요."
  else
    echo " 데모 계정은 만들지 않았습니다(SEED_DEMO=0)."
    echo " 체험용 데모 계정이 필요하면 ./full-setup.sh --demo 로 실행하세요."
  fi
  echo "============================================================"
}
main
