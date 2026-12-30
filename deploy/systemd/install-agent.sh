#!/usr/bin/env bash
# SUNSET Linux Manager 호스트 설치 (호환 래퍼)
#
# 실제 설치는 scripts/host-install.sh 가 합니다. 단일 바이너리를
# 스크립트 실행 폴더에 설치하고 systemd 유닛 2개(serve 비특권,
# agent root)를 그 폴더 경로로 등록합니다. 이 파일은 기존 안내 명령
# (sudo ./deploy/systemd/install-agent.sh)이 계속 동작하도록 남긴
# 얇은 래퍼입니다. 인자는 그대로 전달됩니다.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec bash "$ROOT/scripts/host-install.sh" "$@"
