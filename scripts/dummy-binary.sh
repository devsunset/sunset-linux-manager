#!/usr/bin/env bash
# 설치 스크립트 테스트용 더미 바이너리입니다. 실제 제품이 아닙니다.
# host-install.sh 접두사 모드가 호출하는 config 명령만 흉내 냅니다.
set -uo pipefail

if [ "${1:-}" = "version" ]; then
  echo "sunset-linux-manager dummy"
  exit 0
fi
[ "${1:-}" = "config" ] || { echo dummy; exit 0; }
action="${2:-}"
shift 2 || true
config="config.xml"
port="8282"
mode="mock"
demo="false"
positional=()
while [ $# -gt 0 ]; do
  case "$1" in
    --config) config="$2"; shift 2 ;;
    --config=*) config="${1#--config=}"; shift ;;
    --port) port="$2"; shift 2 ;;
    --port=*) port="${1#--port=}"; shift ;;
    --agent-mode) mode="$2"; shift 2 ;;
    --agent-mode=*) mode="${1#--agent-mode=}"; shift ;;
    --demo) demo="true"; shift ;;
    --import-env) shift 2 ;;
    --import-env=*) shift ;;
    *) positional+=("$1"); shift ;;
  esac
done

element_for() {
  case "$1" in
    server.host) echo host ;;
    server.port) echo port ;;
    server.adminUsername) echo adminUsername ;;
    server.seedDemo) echo seedDemo ;;
    server.demoMode) echo demoMode ;;
    ui.siteName) echo siteName ;;
    ui.terminalEnabled) echo terminalEnabled ;;
    logging.directory) echo directory ;;
    logging.serverFile) echo serverFile ;;
    logging.agentFile) echo agentFile ;;
    agent.mode) echo mode ;;
    agent.socketPath) echo socketPath ;;
    agent.terminalWorkingDirectory) echo terminalWorkingDirectory ;;
    *) echo "${1##*.}" ;;
  esac
}

case "$action" in
  init)
    if [ ! -f "$config" ]; then
      mkdir -p "$(dirname "$config")"
      cat > "$config" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<configuration version="1">
  <server><host>127.0.0.1</host><port>$port</port><adminUsername>admin</adminUsername><seedDemo>$demo</seedDemo><demoMode>$demo</demoMode></server>
  <ui><siteName>SUNSET Linux Manager</siteName><terminalEnabled>true</terminalEnabled></ui>
  <logging><directory>logs</directory><serverFile>server.log</serverFile><agentFile>agent.log</agentFile></logging>
  <agent><mode>$mode</mode><socketPath>run/agent.sock</socketPath><terminalWorkingDirectory></terminalWorkingDirectory></agent>
</configuration>
EOF
    fi
    ;;
  check)
    [ -f "$config" ] || exit 1
    echo "설정이 올바릅니다: $config"
    ;;
  get)
    element="$(element_for "${positional[0]:-}")"
    value="$(sed -n "s/.*<$element>\\([^<]*\\)<\\/$element>.*/\\1/p" "$config" 2>/dev/null | head -n 1)"
    case "${positional[0]:-}" in
      logging.directory)
        case "$value" in
          /*) echo "$value" ;;
          *) echo "$(cd "$(dirname "$config")" && pwd)/$value" ;;
        esac
        ;;
      agent.socketPath)
        case "$value" in
          /*|'') echo "$value" ;;
          *) echo "$(cd "$(dirname "$config")" && pwd)/$value" ;;
        esac
        ;;
      *) echo "$value" ;;
    esac
    ;;
  set)
    element="$(element_for "${positional[0]:-}")"
    value="${positional[1]:-}"
    sed -i "s|<$element>[^<]*</$element>|<$element>$value</$element>|" "$config"
    ;;
  *)
    echo "dummy config $action"
    ;;
esac
