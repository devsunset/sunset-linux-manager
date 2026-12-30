#!/usr/bin/env bash
# SUNSET Linux Manager 원클릭 셋업 (단일 바이너리 방식)
#
# 기본 설치는 리눅스 호스트에 바이너리를 직접 설치하는 방식입니다.
# 바이너리를 얻는 방법은 두 가지이며 둘 다 완전히 동작합니다.
#   기본: 미리 빌드된 릴리스 바이너리 다운로드 + 체크섬 검증
#         (고객 리눅스에 Go/Node가 없어도 됩니다)
#   --from-source: 소스에서 직접 빌드 (Go+Node 필요)
#
#   ./full-setup.sh            Linux+systemd: 호스트 설치(scripts/install.sh,
#                              실제 리눅스 계정 관리, sudo 필요)
#                              Linux(systemd 없음): 로컬 실행(가상 계정 mock)
#                              macOS/Windows Git Bash: Podman 스택(보조 경로)
#   ./full-setup.sh --demo     데모 계정을 명시적으로 켜고 loopback으로 고정
#                              (로컬/Podman 실행 전용, 호스트 설치에는 없음)
#   ./full-setup.sh --local    systemd 설치 없이 현재 계정으로 로컬 실행
#   ./full-setup.sh --host     호스트 설치 강제
#   ./full-setup.sh --podman   Podman compose 스택으로 실행(보조 경로)
#   ./full-setup.sh --stop     실행 중인 로컬/Podman 스택 중지
#   ./full-setup.sh --reset    로컬/Podman 데이터와 .env를 지우고 새로 설치
#                              (확인 프롬프트 기본값은 취소입니다)
#   ./full-setup.sh --yes      확인 프롬프트 없이 진행(--reset과 함께)
#   ./full-setup.sh --from-source  소스에서 빌드해 설치 (기본은 릴리스 다운로드)
#   ./full-setup.sh --version v1.0.0  다운로드할 릴리스 버전 고정
#   ./full-setup.sh --skip-build  다운로드/빌드 생략 (dist/ 바이너리 재사용)
#   ./full-setup.sh --port N   콘솔 포트 지정 (기본 3300)
#
# 공통 원칙:
# - 데모 계정(operator/viewer)은 기본으로 만들지 않습니다(SEED_DEMO=0).
# - 관리자 비밀번호와 에이전트 토큰은 CSPRNG로 무작위 생성합니다.
#   기본 비밀번호는 없습니다. 생성된 비밀번호는 완료 안내에서 한 번만
#   표시됩니다.
# - 로컬/Podman 실행은 loopback(127.0.0.1)에만 바인딩합니다.
# - 로컬/Podman 에이전트는 가상 계정(mock) 모드입니다. 실제 호스트
#   계정은 호스트 설치(--host)에서만 관리합니다.
# 여러 번 실행해도 안전합니다(멱등).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT" || exit 1
COMPOSE_FILE="deploy/podman/compose.yaml"
ENV_FILE=".env"
LOCAL_DIR="$ROOT/data/local"
ASSUME_YES=0
RESET=0
DEMO=0
STOP=0
SKIP_BUILD=0
FROM_SOURCE=0
VERSION="${SLM_VERSION:-}"
MODE=""
PORT=""
COMPOSE=()
NEW_ADMIN_PASSWORD=""

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1 ;;
    --reset) RESET=1 ;;
    --demo) DEMO=1 ;;
    --stop) STOP=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --from-source) FROM_SOURCE=1 ;;
    --version) [ $# -ge 2 ] || { echo "--version 값이 필요합니다." >&2; exit 2; }; VERSION="$2"; shift ;;
    --version=*) VERSION="${1#--version=}" ;;
    --local) MODE="local" ;;
    --host) MODE="host" ;;
    --podman) MODE="podman" ;;
    --port)
      [ $# -ge 2 ] || { echo "--port 값이 필요합니다." >&2; exit 2; }
      PORT="$2"; shift ;;
    --port=*) PORT="${1#--port=}" ;;
    --help|-h) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) echo "알 수 없는 옵션입니다: $1 (--help 참고)" >&2; exit 2 ;;
  esac
  shift
done

log() { echo "[full-setup] $*"; }
warn() { echo "[full-setup] 주의: $*" >&2; }
die() { echo "[full-setup] 실패: $*" >&2; exit 1; }

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) die "--port 값이 올바르지 않습니다: $PORT" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "--port 범위는 1~65535입니다: $PORT"
  fi
fi

if [ "$FROM_SOURCE" -eq 1 ] && [ -n "$VERSION" ]; then
  die "--from-source 와 --version 은 함께 쓸 수 없습니다. 소스 빌드 버전은 체크아웃 상태로 정해집니다."
fi
if [ "$SKIP_BUILD" -eq 1 ] && { [ "$FROM_SOURCE" -eq 1 ] || [ -n "$VERSION" ]; }; then
  die "--skip-build 는 기존 dist/ 바이너리 재사용이라 --from-source/--version 과 함께 쓸 수 없습니다."
fi

random_secret() {
  # CSPRNG: openssl rand 또는 /dev/urandom
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1";
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; echo; fi
}
read_env() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

set_env_key() {
  # $1=key $2=value (기존 값 교체, 없으면 추가)
  if grep -q "^$1=" "$ENV_FILE" 2>/dev/null; then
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

resolve_port() {
  if [ -n "$PORT" ]; then echo "$PORT"; return 0; fi
  local value
  value="$(read_env SERVER_PORT)"
  [ -n "$value" ] || value="$(read_env CONSOLE_PORT)"
  echo "${value:-3300}"
}

# 체크아웃 경로 해시로 Podman 프로젝트명을 고유화합니다. 다른
# 체크아웃의 볼륨·네트워크를 건드리거나 --reset으로 지우는 일을 막습니다.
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

# .env 비밀값과 공통 키를 보장합니다(기존 값 보존, 빠진 키만 보완).
ensure_env() {
  local seed_demo=0
  [ "$DEMO" -eq 1 ] && seed_demo=1
  if [ ! -f "$ENV_FILE" ]; then
    log "비밀값을 생성해 .env를 만듭니다(이 파일은 git에 올라가지 않습니다)."
    NEW_ADMIN_PASSWORD="$(random_secret 12)"
    umask 077
    cat > "$ENV_FILE" <<EOF
# SUNSET Linux Manager 로컬 설정 - full-setup이 생성했습니다. 비밀값을 공유·커밋하지 마십시오.
COMPOSE_PROJECT_NAME=$(project_name)
CONSOLE_PORT=$(resolve_port)
SERVER_PORT=$(resolve_port)
BIND_HOST=127.0.0.1
AGENT_MODE=mock
AGENT_TOKEN=$(random_secret 32)
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$NEW_ADMIN_PASSWORD
SEED_DEMO=$seed_demo
DEMO_MODE=$seed_demo
SESSION_HOURS=12
EOF
  else
    log "기존 .env를 재사용합니다(비밀값과 관리자 계정 유지, 빠진 키만 보완)."
    [ -n "$(read_env COMPOSE_PROJECT_NAME)" ] || set_env_key COMPOSE_PROJECT_NAME "$(project_name)"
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
    for pair in "CONSOLE_PORT=3300" "SERVER_PORT=3300" "BIND_HOST=127.0.0.1" \
                "ADMIN_USERNAME=admin" "SEED_DEMO=0" "DEMO_MODE=0" \
                "AGENT_MODE=mock" "SESSION_HOURS=12"; do
      key="${pair%%=*}"
      grep -q "^$key=" "$ENV_FILE" || echo "$pair" >> "$ENV_FILE"
    done
    # 데모 여부는 실행 옵션으로 맞춥니다. 이미 데모 계정이 생긴 DB에서는
    # 끄는 것만으로 계정이 사라지지 않으니 운영 전환 시 --reset 하세요.
    set_env_key SEED_DEMO "$seed_demo"
    set_env_key DEMO_MODE "$seed_demo"
    if [ -n "$PORT" ]; then
      set_env_key SERVER_PORT "$PORT"
      set_env_key CONSOLE_PORT "$PORT"
    fi
  fi
  chmod 600 "$ENV_FILE" 2>/dev/null || warn ".env 권한을 600으로 바꾸지 못했습니다. 직접 제한하십시오."
  if [ "$DEMO" -eq 1 ]; then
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
  local port="$1" i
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

print_banner() {
  # $1=모드 설명
  local port admin_user seed
  port="$(resolve_port)"
  admin_user="$(read_env ADMIN_USERNAME)"; admin_user="${admin_user:-admin}"
  seed="$(read_env SEED_DEMO)"
  echo ""
  echo "============================================================"
  echo " SUNSET Linux Manager 설치 완료 ($1)"
  echo " 접속:     http://localhost:$port"
  if [ -n "$NEW_ADMIN_PASSWORD" ]; then
    echo " 관리자:   $admin_user / $NEW_ADMIN_PASSWORD"
    echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
  else
    echo " 관리자:   $admin_user (비밀번호는 기존 값 유지)"
  fi
  if [ "$seed" = "1" ]; then
    echo " 데모 계정: operator / operator1234! , viewer / viewer1234!"
    echo " 데모 모드입니다. loopback으로만 열리며, 실제 호스트 계정은"
    echo " 건드리지 않습니다. 운영 전환 시 --reset 후 데모 없이 설치하세요."
  else
    echo " 데모 계정은 만들지 않았습니다(SEED_DEMO=0)."
  fi
  echo "============================================================"
}

confirm_reset() {
  if [ "$ASSUME_YES" -ne 1 ]; then
    printf "이 체크아웃의 로컬/Podman 데이터와 .env를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N] "
    read -r answer
    case "$answer" in y|Y|yes|YES) ;; *) log "취소했습니다."; exit 0 ;; esac
  fi
}

obtain_binary() {
  # 바이너리 확보: 기본은 릴리스 다운로드, --from-source면 소스 빌드,
  # --skip-build면 기존 dist/ 재사용. 결과는 dist/sunset-linux-manager.
  if [ "$SKIP_BUILD" -eq 1 ]; then
    [ -x "$ROOT/dist/sunset-linux-manager" ] \
      || die "--skip-build 인데 dist/sunset-linux-manager 가 없습니다. 먼저 다운로드하거나 scripts/build.sh 로 빌드하세요."
    log "기존 바이너리를 재사용합니다: $("$ROOT/dist/sunset-linux-manager" version 2>/dev/null || echo '버전 확인 불가')"
    return 0
  fi
  if [ "$FROM_SOURCE" -eq 1 ]; then
    log "소스에서 단일 바이너리를 빌드합니다(scripts/build.sh)..."
    bash "$ROOT/scripts/build.sh" || die "소스 빌드에 실패했습니다. Go와 Node.js가 설치돼 있는지 확인하세요. 빌드 없이 설치하려면 옵션 없이 실행해 릴리스 바이너리를 내려받으세요."
    return 0
  fi
  log "미리 빌드된 릴리스 바이너리를 내려받습니다(체크섬 검증 포함)..."
  if [ -n "$VERSION" ]; then
    bash "$ROOT/scripts/install.sh" --download-only --out "$ROOT/dist" --version "$VERSION" \
      || die "릴리스 다운로드에 실패했습니다. 네트워크를 확인하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  else
    bash "$ROOT/scripts/install.sh" --download-only --out "$ROOT/dist" \
      || die "릴리스 다운로드에 실패했습니다. 네트워크를 확인하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
}

# --- 호스트 설치 모드 ------------------------------------------------------------
run_host() {
  [ "$(uname -s)" = "Linux" ] || die "호스트 설치는 리눅스 전용입니다. 이 환경에서는 --podman 을 쓰세요."
  [ -d /run/systemd/system ] || die "systemd가 실행 중이 아닙니다. --local 로 로컬 실행하거나 --podman 을 쓰세요."
  if [ "$DEMO" -eq 1 ]; then
    die "데모 계정은 호스트 설치에 만들지 않습니다. 체험은 --demo --local 또는 --demo --podman 으로 하세요."
  fi
  if [ "$RESET" -eq 1 ]; then
    die "호스트 설치 초기화는 scripts/uninstall.sh --purge 후 다시 설치하세요."
  fi
  if [ "$STOP" -eq 1 ]; then
    log "호스트 서비스를 중지합니다."
    if [ "$(id -u)" -eq 0 ]; then
      systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
    else
      sudo systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
    fi
    log "중지했습니다. 다시 시작: ./full-setup.sh --host"
    return 0
  fi
  if [ "$(id -u)" -eq 0 ]; then
    if [ "$SKIP_BUILD" -eq 1 ]; then
      obtain_binary
      bash "$ROOT/scripts/install.sh" --binary "$ROOT/dist/sunset-linux-manager" ${PORT:+--port "$PORT"}
    elif [ "$FROM_SOURCE" -eq 1 ]; then
      # root 빌드 금지: install.sh가 sudo 호출 계정으로 빌드합니다.
      bash "$ROOT/scripts/install.sh" --from-source ${PORT:+--port "$PORT"}
    elif [ -n "$VERSION" ]; then
      bash "$ROOT/scripts/install.sh" --version "$VERSION" ${PORT:+--port "$PORT"}
    else
      bash "$ROOT/scripts/install.sh" ${PORT:+--port "$PORT"}
    fi
  else
    # 다운로드/빌드는 일반 계정으로 하고, 설치만 sudo로 합니다.
    obtain_binary
    log "호스트에 설치합니다(sudo scripts/install.sh)..."
    sudo bash "$ROOT/scripts/install.sh" --binary "$ROOT/dist/sunset-linux-manager" ${PORT:+--port "$PORT"}
  fi
}

# --- 로컬 실행 모드 (가상 계정 mock, 현재 계정) -----------------------------------
local_pidfile() { echo "$LOCAL_DIR/run/$1.pid"; }

stop_local() {
  local name pidfile pid pids=()
  for name in server agent; do
    pidfile="$(local_pidfile "$name")"
    if [ -f "$pidfile" ]; then
      pid="$(cat "$pidfile" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        pids+=("$pid")
      fi
      rm -f "$pidfile"
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    # 종료를 잠시 기다립니다(강제 종료는 하지 않습니다).
    local i alive p
    for i in $(seq 1 10); do
      : "$i"
      alive=0
      for p in "${pids[@]}"; do
        kill -0 "$p" 2>/dev/null && alive=1
      done
      [ "$alive" -eq 0 ] && break
      sleep 1
    done
    log "로컬 실행을 중지했습니다."
  fi
}

run_local() {
  [ "$(uname -s)" = "Linux" ] || die "로컬 실행은 리눅스 바이너리 전용입니다. 이 환경에서는 --podman 을 쓰세요."
  if [ "$(id -u)" -eq 0 ]; then
    die "로컬 실행은 root로 하지 않습니다(서버/가상 에이전트가 root 실행을 거부합니다). 일반 계정으로 실행하거나 --host 로 설치하세요."
  fi
  if [ "$STOP" -eq 1 ]; then
    stop_local
    log "중지 완료. 다시 시작: ./full-setup.sh --local"
    return 0
  fi
  if [ "$RESET" -eq 1 ]; then
    confirm_reset
    stop_local
    rm -rf "$LOCAL_DIR"
    rm -f "$ENV_FILE"
    log "로컬 데이터와 .env를 지웠습니다."
  fi
  obtain_binary
  ensure_env

  mkdir -p "$LOCAL_DIR/data/files" "$LOCAL_DIR/run" "$LOCAL_DIR/logs"
  # Unix 소켓 경로 길이 제한(약 107자)을 넘으면 /tmp 아래로 옮깁니다.
  local socket="$LOCAL_DIR/run/agent.sock"
  if [ "${#socket}" -gt 100 ]; then
    local sock_dir
    sock_dir="/tmp/slm-$(project_name | sed 's/.*-//')"
    mkdir -p "$sock_dir"
    chmod 0700 "$sock_dir"
    socket="$sock_dir/agent.sock"
  fi

  stop_local
  local port token admin_user admin_pw seed
  port="$(resolve_port)"
  token="$(read_env AGENT_TOKEN)"
  admin_user="$(read_env ADMIN_USERNAME)"; admin_user="${admin_user:-admin}"
  admin_pw="$(read_env ADMIN_PASSWORD)"
  seed="$(read_env SEED_DEMO)"; seed="${seed:-0}"

  log "가상 에이전트(mock)를 시작합니다..."
  AGENT_MODE=mock AGENT_SOCKET="$socket" AGENT_TOKEN="$token" \
    AGENT_STATE_FILE="$LOCAL_DIR/data/agent-state.json" \
    AGENT_TERMINAL_CWD="$HOME" \
    nohup "$ROOT/dist/sunset-linux-manager" agent \
      >> "$LOCAL_DIR/logs/agent.log" 2>&1 &
  echo $! > "$(local_pidfile agent)"

  log "콘솔+API를 시작합니다(loopback 전용)..."
  SERVER_HOST=127.0.0.1 SERVER_PORT="$port" \
    DATA_DIR="$LOCAL_DIR/data" FILES_ROOT="$LOCAL_DIR/data/files" \
    AGENT_SOCKET="$socket" AGENT_TOKEN="$token" \
    ADMIN_USERNAME="$admin_user" ADMIN_PASSWORD="$admin_pw" \
    SEED_DEMO="$seed" DEMO_MODE="$seed" \
    SESSION_HOURS="$(read_env SESSION_HOURS)" \
    nohup "$ROOT/dist/sunset-linux-manager" serve \
      >> "$LOCAL_DIR/logs/server.log" 2>&1 &
  echo $! > "$(local_pidfile server)"

  if ! wait_health "$port"; then
    warn "기동에 실패했습니다. 최근 로그:"
    tail -n 40 "$LOCAL_DIR/logs/server.log" "$LOCAL_DIR/logs/agent.log" >&2 || true
    die "헬스 체크에 실패했습니다. 로그를 확인하세요: $LOCAL_DIR/logs/"
  fi
  print_banner "로컬 실행, 가상 계정 mock"
  echo " 중지:     ./full-setup.sh --stop --local"
  echo " 로그:     $LOCAL_DIR/logs/{server,agent}.log"
  echo " 실제 호스트 계정 관리는 ./full-setup.sh --host 로 설치하세요."
}

# --- Podman 모드 (보조 경로) -------------------------------------------------------
ensure_podman() {
  if ! command -v podman >/dev/null 2>&1; then
    log "Podman이 없어 자동 설치를 시도합니다."
    case "$(uname -s)" in
      Darwin) command -v brew >/dev/null 2>&1 && brew install podman ;;
      MINGW*|MSYS*|CYGWIN*)
        command -v winget >/dev/null 2>&1 && winget install --id RedHat.Podman --exact \
          --accept-source-agreements --accept-package-agreements ;;
      Linux)
        if command -v dnf >/dev/null 2>&1; then sudo dnf install -y podman;
        elif command -v apt-get >/dev/null 2>&1; then sudo apt-get update && sudo apt-get install -y podman;
        elif command -v pacman >/dev/null 2>&1; then sudo pacman -Sy --noconfirm podman; fi ;;
    esac
  fi
  command -v podman >/dev/null 2>&1 \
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

restart_machine() {
  case "$(uname -s)" in
    Darwin|MINGW*|MSYS*|CYGWIN*)
      log "자동 복구: Podman 머신을 재시작합니다."
      podman machine stop >/dev/null 2>&1 || true
      podman machine start >/dev/null 2>&1 || warn "머신 재시작에 실패했습니다." ;;
  esac
}

run_podman() {
  if [ "$FROM_SOURCE" -eq 1 ] || [ -n "$VERSION" ]; then
    warn "Podman 보조 경로는 컨테이너 이미지 빌드 방식이라 --from-source/--version 옵션을 적용하지 않습니다."
  fi
  ensure_podman
  ensure_compose
  if [ "$STOP" -eq 1 ]; then
    [ -f "$ENV_FILE" ] || { log "실행 중인 Podman 스택이 없습니다(.env 없음)."; return 0; }
    compose down || die "Podman 스택 중지에 실패했습니다."
    log "Podman 스택을 중지했습니다(데이터 볼륨은 유지)."
    return 0
  fi
  if [ "$RESET" -eq 1 ]; then
    confirm_reset
    if [ ! -f "$ENV_FILE" ]; then
      umask 077
      cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=$(project_name)
AGENT_TOKEN=$(random_secret 32)
ADMIN_PASSWORD=$(random_secret 12)
EOF
      chmod 600 "$ENV_FILE" 2>/dev/null || true
    fi
    [ -n "$(read_env COMPOSE_PROJECT_NAME)" ] || set_env_key COMPOSE_PROJECT_NAME "$(project_name)"
    # reset 실패 시 중단합니다. 볼륨이 지워졌는지 모르는 채 .env만
    # 지우고 새로 설치하는 일을 막습니다.
    if ! compose down -v; then
      die "기존 스택 종료·볼륨 삭제에 실패해 중단합니다. .env는 지우지 않았습니다. 위 오류를 해결한 뒤 다시 실행하십시오."
    fi
    rm -f "$ENV_FILE"
    log "기존 Podman 데이터를 지웠습니다."
  fi
  ensure_env
  log "이미지를 빌드하고 기동합니다(처음이면 몇 분 걸릴 수 있습니다)."
  if ! compose up -d --build || ! wait_health "$(resolve_port)"; then
    warn "첫 기동에 실패해 자동 복구를 시도합니다."
    compose down >/dev/null 2>&1 || true
    restart_machine
    ensure_compose
    if ! compose up -d --build || ! wait_health "$(resolve_port)"; then
      compose logs --tail 80 || true
      die "기동에 실패했습니다. 위 로그를 확인하십시오."
    fi
  fi
  print_banner "Podman 스택, 가상 계정 mock"
  echo " 중지:     ./full-setup.sh --stop --podman"
  echo " 실제 호스트 계정 관리는 리눅스에서 ./full-setup.sh --host 로 설치하세요."
}

# --- 모드 결정 ---------------------------------------------------------------------
if [ -z "$MODE" ]; then
  if [ "$DEMO" -eq 1 ]; then
    if [ "$(uname -s)" = "Linux" ]; then MODE="local"; else MODE="podman"; fi
  elif [ "$(uname -s)" = "Linux" ] && [ -d /run/systemd/system ]; then
    MODE="host"
  elif [ "$(uname -s)" = "Linux" ]; then
    MODE="local"
  else
    MODE="podman"
  fi
  log "실행 모드: $MODE (바꾸려면 --host/--local/--podman)"
fi

case "$MODE" in
  host) run_host ;;
  local) run_local ;;
  podman) run_podman ;;
esac
