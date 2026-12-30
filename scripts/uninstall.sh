#!/usr/bin/env bash
# SUNSET Linux Manager 제거
#
# 사용법:
#   sudo scripts/uninstall.sh           서비스·바이너리만 제거 (데이터·설정 보존)
#   sudo scripts/uninstall.sh --purge   설정·데이터·전용 계정까지 제거
#   sudo scripts/uninstall.sh --purge --yes   확인 프롬프트 없이 제거
#   sudo scripts/uninstall.sh --install-dir DIR   설치 폴더 지정
#
# 설치 위치는 스크립트를 실행한 폴더입니다(바이너리·config·data·logs·
# run·systemd 사본이 그 아래 모입니다). 기본 제거는 되돌릴 수 있게
# 설정(config.xml과 config/ 비밀값)과 데이터(data/)와 전용 계정을 남깁니다.
# 다시 설치하면 기존 비밀값과 데이터로 이어서 동작합니다.
# --purge는 그 전부를 지웁니다. 설치 폴더 자체와 리눅스 사용자 홈
# 디렉터리는 어떤 경우에도 건드리지 않습니다.
#
# SLM_INSTALL_ROOT를 지정하면 그 폴더를 설치 폴더로 쓰는 테스트
# 모드가 되어 systemd 등록 해제를 건너뜁니다.
set -euo pipefail

PREFIX="${SLM_INSTALL_ROOT:-}"
INSTALL_DIR="${SLM_INSTALL_DIR:-}"
PURGE=0
ASSUME_YES=0

usage() { grep '^# ' "$0" | sed 's/^# //'; }
log() { echo "[uninstall] $*"; }
die() { echo "[uninstall] 실패: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --purge) PURGE=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --install-dir) [ $# -ge 2 ] || die "--install-dir 값이 필요합니다."; INSTALL_DIR="$2"; shift 2 ;;
    --install-dir=*) INSTALL_DIR="${1#--install-dir=}"; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "알 수 없는 옵션입니다: $1 (--help 참고)" ;;
  esac
done

case "$PREFIX" in
  '') ;;
  /*) log "테스트 모드: $PREFIX" ;;
  *) die "SLM_INSTALL_ROOT는 절대 경로여야 합니다: $PREFIX" ;;
esac

if [ -z "$INSTALL_DIR" ]; then
  if [ -n "$PREFIX" ]; then INSTALL_DIR="$PREFIX"; else INSTALL_DIR="$PWD"; fi
fi
[ -d "$INSTALL_DIR" ] || die "설치 폴더가 없습니다: $INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
BIN_DEST="$INSTALL_DIR/sunset-linux-manager"
ETC_DIR="$INSTALL_DIR/config"
DATA_DIR="$INSTALL_DIR/data"
LOG_DIR="$INSTALL_DIR/logs"
RUN_DIR="$INSTALL_DIR/run"
UNIT_DIR="$INSTALL_DIR/systemd"
log "설치 폴더: $INSTALL_DIR"

if [ -z "$PREFIX" ] && [ "$(id -u)" -ne 0 ]; then
  die "root 권한이 필요합니다: sudo $0"
fi

if [ "$PURGE" -eq 1 ] && [ "$ASSUME_YES" -eq 0 ]; then
  echo "설정($ETC_DIR, 비밀값 포함)과 데이터($DATA_DIR), 로그($LOG_DIR),"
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
# 로컬 모드 프로세스가 남아 있으면 종료 스크립트로 정리합니다.
if [ -x "$INSTALL_DIR/stop.sh" ]; then
  "$INSTALL_DIR/stop.sh" >/dev/null 2>&1 || true
fi
if [ -z "$PREFIX" ]; then
  rm -f /etc/systemd/system/sunset-linux-manager-server.service \
        /etc/systemd/system/sunset-linux-manager-agent.service
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload || true
    systemctl reset-failed \
      sunset-linux-manager-server.service \
      sunset-linux-manager-agent.service >/dev/null 2>&1 || true
  fi
fi
rm -rf "$UNIT_DIR"
log "systemd 유닛을 제거했습니다."

# --- 바이너리·실행 스크립트 -------------------------------------------------------
rm -f "$BIN_DEST" "$BIN_DEST.bak" "$INSTALL_DIR"/sunset-linux-manager-*-linux-*
rm -f "$INSTALL_DIR/start.sh" "$INSTALL_DIR/stop.sh" \
      "$INSTALL_DIR/restart.sh" "$INSTALL_DIR/status.sh"
log "바이너리와 실행 스크립트를 제거했습니다: $BIN_DEST"

# 소켓·pid 디렉터리는 휘발성이라 항상 정리합니다.
rm -rf "$RUN_DIR"

if [ "$PURGE" -eq 1 ]; then
  rm -rf "$ETC_DIR" "$DATA_DIR" "$LOG_DIR"
  rm -f "$INSTALL_DIR/SHA256SUMS" "$INSTALL_DIR/config.xml"
  log "설정과 데이터, 로그를 제거했습니다."
  if [ -z "$PREFIX" ]; then
    if id sunset-manager >/dev/null 2>&1; then
      userdel sunset-manager 2>/dev/null || log "전용 계정을 지우지 못했습니다(수동 확인: userdel sunset-manager)."
    fi
    if getent group sunset-manager >/dev/null 2>&1; then
      groupdel sunset-manager 2>/dev/null || log "전용 그룹을 지우지 못했습니다(수동 확인: groupdel sunset-manager)."
    fi
    log "전용 계정·그룹을 제거했습니다."
  fi
  echo "SUNSET Linux Manager를 완전히 제거했습니다. 설치 폴더와 리눅스 사용자 홈은 그대로입니다."
else
  echo "SUNSET Linux Manager 서비스를 제거했습니다."
  echo "남은 것: 설정 $INSTALL_DIR/config.xml, 비밀값 $ETC_DIR, 데이터 $DATA_DIR, 로그 $LOG_DIR, 전용 계정 sunset-manager"
  echo "전부 지우려면: sudo scripts/uninstall.sh --purge"
  echo "다시 설치하면 기존 비밀값과 데이터로 이어서 동작합니다."
fi
