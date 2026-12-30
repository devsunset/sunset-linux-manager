#!/usr/bin/env bash
# scripts/host-install.sh 에 내장된 systemd 유닛이 deploy/systemd/ 의 유닛
# 파일과 같은지 검사합니다.
#
# host-install.sh는 저장소 트리가 있으면 deploy/systemd/ 파일을 쓰고,
# 바이너리와 스크립트만 있는 단독 설치에서는 내장본을 씁니다. 두
# 내용이 갈라지면 설치 방식에 따라 하드닝이 달라지므로, 여기서
# 단독 설치를 흉내 내어(스크립트만 복사해 접두사 설치) 비교합니다.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# 단독 설치 흉내: host-install.sh만 있는 디렉터리에서 실행합니다.
mkdir -p "$WORK_DIR/standalone" "$WORK_DIR/prefix"
cp -a "$ROOT/scripts/host-install.sh" "$WORK_DIR/standalone/host-install.sh"
# 접두사 모드에서는 config 명령만 흉내 내는 더미 바이너리로 충분합니다.
cp -a "$ROOT/scripts/dummy-binary.sh" "$WORK_DIR/standalone/sunset-linux-manager"
chmod 0755 "$WORK_DIR/standalone/sunset-linux-manager"

SLM_INSTALL_ROOT="$WORK_DIR/prefix" \
  bash "$WORK_DIR/standalone/host-install.sh" \
    --binary "$WORK_DIR/standalone/sunset-linux-manager" >/dev/null

fail=0
for unit in sunset-linux-manager-server.service sunset-linux-manager-agent.service; do
  esc="$(printf '%s' "$WORK_DIR/prefix" | sed -e 's/\\/\\\\/g' -e 's/[&|]/\\&/g')"
  sed "s|@INSTALL_DIR@|$esc|g" "$ROOT/deploy/systemd/$unit" > "$WORK_DIR/expected-$unit"
  if ! diff -u "$WORK_DIR/expected-$unit" \
       "$WORK_DIR/prefix/systemd/$unit"; then
    echo "유닛 불일치: $unit (deploy/systemd/ 와 host-install.sh 내장본이 다릅니다)" >&2
    fail=1
  fi
done
if [ "$fail" -eq 0 ]; then
  echo "systemd 유닛 동기화 확인: deploy/systemd/ == host-install.sh 내장본"
fi
exit "$fail"
