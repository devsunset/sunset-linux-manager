#!/usr/bin/env bash
# SUNSET Linux Manager 특권 에이전트 호스트 설치 (실제 리눅스 계정 관리용)
#
# 사용법: sudo ./deploy/systemd/install-agent.sh
# - 전용 그룹/계정 sunset-manager 생성 (콘솔+API 실행 계정)
# - /opt/sunset-linux-manager 에 빌드 결과(dist)만 배치
# - /etc/sunset-linux-manager 에 설정 배치 (agent.env 0600, server.env 0640)
# - 에이전트 토큰·초기 관리자 비밀번호는 CSPRNG로 무작위 생성합니다.
#   기본 비밀번호·기본 토큰은 없습니다. 데모 계정도 만들지 않습니다(SEED_DEMO=0).
# - 빌드는 root로 하지 않습니다. sudo를 호출한 일반 계정(SUDO_USER)으로
#   빌드하거나, 이미 빌드된 dist를 사용합니다.
# 여러 번 실행해도 안전합니다(멱등). 기존 토큰·비밀번호·수동으로 고친
# 환경 파일 값은 보존하고, 빠진 키만 보완합니다. 재실행 시 서비스를
# 재시작하고 헬스 체크까지 확인합니다.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ETC_DIR=/etc/sunset-linux-manager
OPT_DIR=/opt/sunset-linux-manager

log() { echo "[install-agent] $*"; }
die() { echo "[install-agent] 실패: $*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  die "root 권한이 필요합니다: sudo $0"
fi

# Node.js 24 이상 검사
command -v node >/dev/null 2>&1 || die "Node.js 24 이상이 필요합니다."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "Node.js 버전을 확인할 수 없습니다: $(node --version 2>/dev/null || echo unknown)" ;;
esac
if [ "$NODE_MAJOR" -lt 24 ]; then
  die "Node.js 24 이상이 필요합니다. 현재: $(node --version)"
fi
log "Node.js 확인: $(node --version)"

# node-pty(실제 PTY) 빌드에는 python3/make/g++가 필요합니다. 없으면 파이프 폴백으로 동작합니다.
for tool in python3 make g++; do
  command -v "$tool" >/dev/null 2>&1 || echo "[install-agent] 주의: $tool 없음 - 터미널이 PTY 없이 폴백으로 동작합니다. (예: apt install python3 make g++)" >&2
done

random_secret() {
  # CSPRNG: openssl rand 또는 /dev/urandom
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1";
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; echo; fi
}

getent group sunset-manager >/dev/null 2>&1 || groupadd --system sunset-manager
id sunset-manager >/dev/null 2>&1 || useradd --system --gid sunset-manager \
  --home-dir /var/lib/sunset-linux-manager-server --shell /usr/sbin/nologin sunset-manager

install -d -m 0755 "$OPT_DIR"
install -d -m 0750 -o root -g sunset-manager "$ETC_DIR"
install -d -m 0770 -o root -g sunset-manager /run/sunset-linux-manager
install -d -m 0750 -o sunset-manager -g sunset-manager /var/lib/sunset-linux-manager-server
install -d -m 0750 -o root -g sunset-manager /var/lib/sunset-linux-manager

# --- 빌드 (비특권) -----------------------------------------------------------
# root로 npm ci/빌드를 돌리지 않습니다. 빌드 산출물이 없으면 sudo 호출
# 계정으로 빌드하고, 그런 계정이 없으면 중단해 수동 빌드를 안내합니다.
if [ ! -f "$ROOT/apps/agent/dist/index.js" ] || [ ! -f "$ROOT/apps/server/dist/index.js" ]; then
  BUILD_USER="${SUDO_USER:-}"
  if [ -z "$BUILD_USER" ] || [ "$BUILD_USER" = "root" ]; then
    die "빌드 결과가 없습니다. 일반 계정으로 먼저 빌드한 뒤 다시 실행하십시오: npm ci && npm run build (root 빌드는 하지 않습니다)"
  fi
  log "빌드합니다(계정: $BUILD_USER, root 아님)..."
  BUILD_HOME="$(getent passwd "$BUILD_USER" | cut -d: -f6)"
  runuser -u "$BUILD_USER" -- env HOME="$BUILD_HOME" PATH="$PATH" bash -c \
    'cd "$1" && npm ci --no-audit --no-fund && npm run build -w @sunset-linux/shared && npm run build -w @sunset-linux/agent && npm run build -w @sunset-linux/server && npm run build -w @sunset-linux/console' \
    _ "$ROOT"
fi
[ -f "$ROOT/apps/agent/dist/index.js" ] || die "에이전트 빌드 결과를 찾을 수 없습니다."
[ -f "$ROOT/apps/server/dist/index.js" ] || die "서버 빌드 결과를 찾을 수 없습니다."
[ -d "$ROOT/node_modules" ] || die "node_modules가 없습니다. 일반 계정으로 npm ci 후 다시 실행하십시오."

# --- 배치 (dist와 매니페스트만, 소스 제외) ------------------------------------
log "빌드 결과를 $OPT_DIR 에 배치합니다."
rm -rf "$OPT_DIR/apps" "$OPT_DIR/packages" "$OPT_DIR/node_modules"
install -d -m 0755 "$OPT_DIR/apps/agent" "$OPT_DIR/apps/server" "$OPT_DIR/apps/console" "$OPT_DIR/packages/shared"
cp -a "$ROOT/apps/agent/dist" "$ROOT/apps/agent/package.json" "$OPT_DIR/apps/agent/"
cp -a "$ROOT/apps/server/dist" "$ROOT/apps/server/package.json" "$OPT_DIR/apps/server/"
cp -a "$ROOT/apps/console/dist" "$OPT_DIR/apps/console/"
cp -a "$ROOT/packages/shared/dist" "$ROOT/packages/shared/package.json" "$OPT_DIR/packages/shared/"
cp -a "$ROOT/node_modules" "$ROOT/package.json" "$OPT_DIR/"
chown -R root:sunset-manager "$OPT_DIR"
chmod -R g+rX,o-rwx "$OPT_DIR"

# --- 비밀값 (기존 값 보존) -----------------------------------------------------
TOKEN_FILE="$ETC_DIR/agent-token"
if [ ! -s "$TOKEN_FILE" ]; then
  umask 077
  random_secret 32 > "$TOKEN_FILE"
  log "에이전트 토큰을 새로 생성했습니다."
fi
chown root:root "$TOKEN_FILE"
chmod 0600 "$TOKEN_FILE"
TOKEN="$(cat "$TOKEN_FILE")"
[ -n "$TOKEN" ] || die "에이전트 토큰이 비어 있습니다: $TOKEN_FILE"

# 환경 파일: 기존 파일이 있으면 수동 설정을 보존하고 빠진 키만 보완합니다.
# AGENT_TOKEN만은 토큰 파일 값으로 항상 맞춥니다(서버-에이전트 일치 보장).
ensure_env_key() {
  # $1=file $2=key $3=value
  if grep -q "^$2=" "$1" 2>/dev/null; then return 0; fi
  echo "$2=$3" >> "$1"
  log "$1 에 $2 를 보완했습니다."
}
set_env_key() {
  # $1=file $2=key $3=value (기존 값 교체)
  if grep -q "^$2=" "$1" 2>/dev/null; then
    sed -i "s|^$2=.*|$2=$3|" "$1"
  else
    echo "$2=$3" >> "$1"
  fi
}

AGENT_ENV="$ETC_DIR/agent.env"
SERVER_ENV="$ETC_DIR/server.env"
touch "$AGENT_ENV" "$SERVER_ENV"

ensure_env_key "$AGENT_ENV" AGENT_MODE host
ensure_env_key "$AGENT_ENV" AGENT_SOCKET /run/sunset-linux-manager/agent.sock
ensure_env_key "$AGENT_ENV" AGENT_STATE_FILE /var/lib/sunset-linux-manager/agent-state.json
set_env_key "$AGENT_ENV" AGENT_TOKEN "$TOKEN"
chown root:root "$AGENT_ENV"
chmod 0600 "$AGENT_ENV"

NEW_ADMIN_PASSWORD=""
ensure_env_key "$SERVER_ENV" SERVER_HOST 127.0.0.1
ensure_env_key "$SERVER_ENV" SERVER_PORT 3300
ensure_env_key "$SERVER_ENV" DATA_DIR /var/lib/sunset-linux-manager-server
ensure_env_key "$SERVER_ENV" FILES_ROOT /var/lib/sunset-linux-manager-server/files
ensure_env_key "$SERVER_ENV" AGENT_SOCKET /run/sunset-linux-manager/agent.sock
ensure_env_key "$SERVER_ENV" ADMIN_USERNAME admin
if ! grep -q '^ADMIN_PASSWORD=..*' "$SERVER_ENV"; then
  # 기본 비밀번호 없음: 무작위 생성해 완료 안내에서 한 번만 보여줍니다.
  NEW_ADMIN_PASSWORD="$(random_secret 12)"
  set_env_key "$SERVER_ENV" ADMIN_PASSWORD "$NEW_ADMIN_PASSWORD"
  log "초기 관리자 비밀번호를 무작위로 생성했습니다."
fi
# 운영 설치에서는 데모 계정을 만들지 않습니다.
set_env_key "$SERVER_ENV" SEED_DEMO 0
set_env_key "$SERVER_ENV" AGENT_TOKEN "$TOKEN"
chown root:sunset-manager "$SERVER_ENV"
chmod 0640 "$SERVER_ENV"

# --- systemd 유닛 설치·재시작·헬스 체크 ---------------------------------------
cp "$ROOT/deploy/systemd/sunset-linux-manager-agent.service" /etc/systemd/system/
cp "$ROOT/deploy/systemd/sunset-linux-manager-server.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable sunset-linux-manager-agent.service sunset-linux-manager-server.service >/dev/null
# 재실행 시에도 새 빌드·설정이 반영되도록 항상 재시작합니다.
systemctl restart sunset-linux-manager-agent.service
systemctl restart sunset-linux-manager-server.service

PORT="$(sed -n 's/^SERVER_PORT=//p' "$SERVER_ENV" | tail -n 1)"
PORT="${PORT:-3300}"
log "헬스 체크를 기다립니다: http://127.0.0.1:$PORT/api/health"
HEALTHY=0
for _ in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then HEALTHY=1; break; fi
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -O /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then HEALTHY=1; break; fi
  else
    echo "[install-agent] 주의: curl/wget이 없어 헬스 체크를 건너뜁니다." >&2
    HEALTHY=1; break
  fi
  sleep 2
done
if [ "$HEALTHY" -ne 1 ]; then
  systemctl --no-pager --full status sunset-linux-manager-agent.service sunset-linux-manager-server.service >&2 || true
  die "헬스 체크에 실패했습니다. journalctl -u sunset-linux-manager-server -u sunset-linux-manager-agent 로 로그를 확인하십시오."
fi
[ -S /run/sunset-linux-manager/agent.sock ] || die "에이전트 소켓이 없습니다. journalctl -u sunset-linux-manager-agent 로 로그를 확인하십시오."

ADMIN_USER="$(sed -n 's/^ADMIN_USERNAME=//p' "$SERVER_ENV" | tail -n 1)"
echo ""
echo "============================================================"
echo " SUNSET Linux Manager 설치 완료 (host 모드)"
echo " 접속:   http://127.0.0.1:$PORT (기본 loopback 전용)"
if [ -n "$NEW_ADMIN_PASSWORD" ]; then
  echo " 관리자: ${ADMIN_USER:-admin} / $NEW_ADMIN_PASSWORD"
  echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
else
  echo " 관리자: ${ADMIN_USER:-admin} (기존 비밀번호 유지, $SERVER_ENV 참고)"
fi
echo " 데모 계정은 만들지 않았습니다(SEED_DEMO=0)."
echo " 외부 공개 시 앞단에 TLS 리버스 프록시를 두고, 3300 포트는"
echo " 프록시에서만 닿게 하세요(docs/deployment.md)."
echo "============================================================"
