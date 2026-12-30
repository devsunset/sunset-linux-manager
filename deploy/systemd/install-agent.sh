#!/usr/bin/env bash
# SUNSET Linux Manager 특권 에이전트 호스트 설치 (실제 리눅스 계정 관리용)
#
# 사용법: sudo ./deploy/systemd/install-agent.sh
# - 전용 그룹/계정 sunset-manager 생성 (콘솔+API 실행 계정)
# - /opt/sunset-linux-manager 에 빌드 결과 배치, /etc/sunset-linux-manager 에 설정
# - 에이전트 토큰 자동 생성, systemd 유닛 설치·활성화
# 여러 번 실행해도 안전합니다(멱등). 기존 토큰은 유지합니다.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ "$(id -u)" -ne 0 ]; then
  echo "root 권한이 필요합니다: sudo $0" >&2; exit 1
fi
command -v node >/dev/null 2>&1 || { echo "Node.js 24 이상이 필요합니다." >&2; exit 1; }
# node-pty(실제 PTY) 빌드에는 python3/make/g++가 필요합니다. 없으면 파이프 폴백으로 동작합니다.
for tool in python3 make g++; do
  command -v "$tool" >/dev/null 2>&1 || echo "[install-agent] 주의: $tool 없음 - 터미널이 PTY 없이 폴백으로 동작합니다. (예: apt install python3 make g++)" >&2
done

getent group sunset-manager >/dev/null 2>&1 || groupadd --system sunset-manager
id sunset-manager >/dev/null 2>&1 || useradd --system --gid sunset-manager \
  --home-dir /var/lib/sunset-linux-manager-server --shell /usr/sbin/nologin sunset-manager

install -d -m 0755 /opt/sunset-linux-manager
install -d -m 0750 -o root -g sunset-manager /etc/sunset-linux-manager
install -d -m 0770 -o root -g sunset-manager /run/sunset-linux-manager
install -d -m 0750 -o sunset-manager -g sunset-manager /var/lib/sunset-linux-manager-server

if [ ! -f "$ROOT/apps/agent/dist/index.js" ]; then
  echo "[install-agent] 빌드합니다..."
  (cd "$ROOT" && npm ci --no-audit --no-fund && npm run build -w @sunset-linux/shared && npm run build -w @sunset-linux/agent && npm run build -w @sunset-linux/server && npm run build -w @sunset-linux/console)
fi
cp -a "$ROOT/apps" "$ROOT/packages" "$ROOT/node_modules" "$ROOT/package.json" /opt/sunset-linux-manager/

TOKEN_FILE=/etc/sunset-linux-manager/agent-token
if [ ! -s "$TOKEN_FILE" ]; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32 > "$TOKEN_FILE";
  else head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE"; echo >> "$TOKEN_FILE"; fi
fi
chown root:sunset-manager "$TOKEN_FILE"; chmod 0640 "$TOKEN_FILE"
TOKEN="$(cat "$TOKEN_FILE")"

cat > /etc/sunset-linux-manager/agent.env <<EOF
AGENT_MODE=host
AGENT_SOCKET=/run/sunset-linux-manager/agent.sock
AGENT_TOKEN=$TOKEN
AGENT_STATE_FILE=/var/lib/sunset-linux-manager/agent-state.json
EOF
cat > /etc/sunset-linux-manager/server.env <<EOF
SERVER_PORT=3300
DATA_DIR=/var/lib/sunset-linux-manager-server
FILES_ROOT=/var/lib/sunset-linux-manager-server/files
AGENT_SOCKET=/run/sunset-linux-manager/agent.sock
AGENT_TOKEN=$TOKEN
ADMIN_USERNAME=admin
ADMIN_PASSWORD=admin1234!
SEED_DEMO=false
EOF
chown root:sunset-manager /etc/sunset-linux-manager/agent.env /etc/sunset-linux-manager/server.env
chmod 0640 /etc/sunset-linux-manager/agent.env /etc/sunset-linux-manager/server.env

cp "$ROOT/deploy/systemd/sunset-linux-manager-agent.service" /etc/systemd/system/
cp "$ROOT/deploy/systemd/sunset-linux-manager-server.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sunset-linux-manager-agent.service
systemctl enable --now sunset-linux-manager-server.service
echo "[install-agent] 완료: http://localhost:3300 (admin / admin1234! - 로그인 후 즉시 변경하세요)"
