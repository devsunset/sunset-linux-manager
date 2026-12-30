#!/usr/bin/env bash
# SUNSET Linux Manager 제거
#
# 사용법:
#   sudo scripts/uninstall.sh           서비스·바이너리만 제거 (데이터·설정 보존)
#   sudo scripts/uninstall.sh --purge   설정·데이터·전용 계정까지 제거
#   sudo scripts/uninstall.sh --purge --yes   확인 프롬프트 없이 제거
#
# 기본 제거는 되돌릴 수 있게 데이터(/var/lib/...)와 설정
# (/etc/sunset-linux-manager, 비밀값 포함)과 전용 계정을 남깁니다.
# 다시 설치하면 기존 비밀값과 데이터로 이어서 동작합니다.
# --purge는 그 전부를 지웁니다. 리눅스 사용자 홈 디렉터리는 어떤
# 경우에도 건드리지 않습니다.
#
# SLM_INSTALL_ROOT 접두사 모드는 scripts/install.sh 와 동일합니다.
set -euo pipefail

PREFIX="${SLM_INSTALL_ROOT:-}"
BIN_DEST="$PREFIX/usr/local/bin/sunset-linux-manager"
ETC_DIR="$PREFIX/etc/sunset-linux-manager"
SERVER_STATE="$PREFIX/var/lib/sunset-linux-manager-server"
AGENT_STATE="$PREFIX/var/lib/sunset-linux-manager"
RUN_DIR="$PREFIX/run/sunset-linux-manager"
UNIT_DIR="$PREFIX/etc/systemd/system"

PURGE=0
ASSUME_YES=0

usage() { grep '^# ' "$0" | sed 's/^# //'; }
log() { echo "[uninstall] $*"; }
die() { echo "[uninstall] 실패: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --purge) PURGE=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "알 수 없는 옵션입니다: $1 (--help 참고)" ;;
  esac
done

case "$PREFIX" in
  '') ;;
  /*) log "접두사 모드: $PREFIX" ;;
  *) die "SLM_INSTALL_ROOT는 절대 경로여야 합니다: $PREFIX" ;;
esac

if [ -z "$PREFIX" ] && [ "$(id -u)" -ne 0 ]; then
  die "root 권한이 필요합니다: sudo $0"
fi

if [ "$PURGE" -eq 1 ] && [ "$ASSUME_YES" -eq 0 ]; then
  echo "설정($ETC_DIR, 비밀값 포함)과 데이터($SERVER_STATE, $AGENT_STATE),"
  echo "전용 계정 sunset-manager까지 모두 지웁니다. 되돌릴 수 없습니다."
  printf "계속하시겠습니까? [y/N] "
  read -r answer
  case "$answer" in
    y|Y|yes|YES) ;;
    *) log "취소했습니다."; exit 0 ;;
  esac
fi

# --- 서비스 중지·등록 해제 -----------------------------------------------------
if [ -z "$PREFIX" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl disable --now \
    sunset-linux-manager-server.service \
    sunset-linux-manager-agent.service >/dev/null 2>&1 || true
  log "서비스를 중지하고 등록을 해제했습니다."
fi
rm -f "$UNIT_DIR/sunset-linux-manager-server.service" \
      "$UNIT_DIR/sunset-linux-manager-agent.service"
if [ -z "$PREFIX" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
  systemctl reset-failed \
    sunset-linux-manager-server.service \
    sunset-linux-manager-agent.service >/dev/null 2>&1 || true
fi
log "systemd 유닛을 제거했습니다."

# --- 바이너리 -------------------------------------------------------------------
rm -f "$BIN_DEST" "$BIN_DEST.bak"
log "바이너리를 제거했습니다: $BIN_DEST"

# 소켓 디렉터리는 휘발성이라 항상 정리합니다.
rm -rf "$RUN_DIR"

if [ "$PURGE" -eq 1 ]; then
  rm -rf "$ETC_DIR" "$SERVER_STATE" "$AGENT_STATE"
  log "설정과 데이터를 제거했습니다."
  if [ -z "$PREFIX" ]; then
    if id sunset-manager >/dev/null 2>&1; then
      userdel sunset-manager 2>/dev/null || log "전용 계정을 지우지 못했습니다(수동 확인: userdel sunset-manager)."
    fi
    if getent group sunset-manager >/dev/null 2>&1; then
      groupdel sunset-manager 2>/dev/null || log "전용 그룹을 지우지 못했습니다(수동 확인: groupdel sunset-manager)."
    fi
    log "전용 계정·그룹을 제거했습니다."
  fi
  echo "SUNSET Linux Manager를 완전히 제거했습니다. 리눅스 사용자 홈은 그대로입니다."
else
  echo "SUNSET Linux Manager 서비스를 제거했습니다."
  echo "남은 것: 설정 $ETC_DIR, 데이터 $SERVER_STATE, $AGENT_STATE, 전용 계정 sunset-manager"
  echo "전부 지우려면: sudo scripts/uninstall.sh --purge"
  echo "다시 설치하면 기존 비밀값과 데이터로 이어서 동작합니다: sudo scripts/install.sh"
fi
