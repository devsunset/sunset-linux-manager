#!/usr/bin/env bash
# SUNSET Linux Manager 설치 스크립트 (단독 부트스트랩)
#
# 이 파일 하나만 내려받아 리눅스에서 실행하면 됩니다. 저장소 전체를
# 클론할 필요가 없습니다. 실행한 폴더에 구동에 필요한 전부가 갖춰집니다.
#   <실행 폴더>/sunset-linux-manager   바이너리 (릴리스 다운로드+체크섬 검증)
#   <실행 폴더>/config.xml             설정 파일 (포트 기본 8282, 주석 포함)
#   <실행 폴더>/config/                비밀값 파일 (0600)
#   <실행 폴더>/data/                  데이터
#   <실행 폴더>/logs/                  로그
#   <실행 폴더>/run/                   소켓·PID 파일
#   <실행 폴더>/start.sh stop.sh restart.sh status.sh   실행/종료 스크립트
#   <실행 폴더>/systemd/               systemd 유닛 사본 (호스트 설치 시)
#
# 역할 구분:
#   - 설치 스크립트(이 파일, install.sh): 바이너리를 내려받아
#     실행 폴더에 구동 환경을 갖추고 기동까지 합니다. Go/Node 불필요.
#   - 빌드 스크립트(scripts/build.sh): 소스에서 바이너리 파일만
#     만듭니다. 설치·기동은 하지 않습니다. Go+Node 필요.
#   소스 빌드 설치를 원하면 --from-source 를 쓰세요. 저장소 체크아웃이
#   없으면 소스를 내려받아 빌드합니다.
#
# 사용법:
#   ./install.sh            기본 설치+기동
#                              Linux+systemd: 호스트 설치(실제 계정 관리, sudo)
#                              Linux(systemd 없음): 로컬 실행(가상 계정 mock)
#   ./install.sh --local    systemd 없이 현재 계정으로 로컬 실행
#   ./install.sh --host     호스트 설치 강제 (systemd 등록)
#   ./install.sh --demo     데모 계정 포함, loopback 전용 (로컬 전용)
#   ./install.sh --version v1.0.0   다운로드할 릴리스 버전 고정
#   ./install.sh --from-source      소스에서 빌드해 설치 (Go+Node 필요)
#   ./install.sh --skip-build       기존 바이너리 재사용
#   ./install.sh --install-dir DIR  설치 폴더 지정 (기본: 실행 경로)
#   ./install.sh --port N   콘솔 포트 지정 (기본 8282, config.xml에 기록)
#   ./install.sh --stop     실행 중지
#   ./install.sh --reset    설정·데이터를 지우고 새로 설치 (확인 필요)
#   ./install.sh --yes      확인 프롬프트 없이 진행 (--reset과 함께)
#   ./install.sh --podman   Podman 스택 (저장소 체크아웃에서만, 보조 경로)
#
# 공통 원칙:
# - 데모 계정은 기본으로 만들지 않습니다(SEED_DEMO=0).
# - 관리자 비밀번호와 에이전트 토큰은 무작위 생성합니다. 기본값은
#   없습니다. 생성된 비밀번호는 완료 안내에서 한 번만 표시됩니다.
# - 포트는 config.xml의 server.port를 참조합니다(기본 8282).
#   config.xml을 고치고 ./restart.sh 하면 반영됩니다.
# - 기본 바인딩은 0.0.0.0(외부 접속 가능)입니다. 데모 모드만 loopback 전용입니다.
#   외부에 여는 만큼 방화벽에서 접속 허용 IP를 제한하세요.
# 여러 번 실행해도 안전합니다(멱등, 기존 비밀값·데이터 보존).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# 저장소 체크아웃 안에서 실행 중인지 판별합니다. 단독 실행이면 비어 있습니다.
REPO=""
if [ -f "$SCRIPT_DIR/scripts/host-install.sh" ] && [ -f "$SCRIPT_DIR/go.mod" ]; then
  REPO="$SCRIPT_DIR"
fi
INSTALL_DIR="${SLM_INSTALL_DIR:-$PWD}"
MODE=""
DEMO=0
STOP=0
RESET=0
ASSUME_YES=0
FROM_SOURCE=0
SKIP_BUILD=0
VERSION="${SLM_VERSION:-}"
PORT=""
NEW_ADMIN_PASSWORD=""
RELEASE_BASE_URL="${SLM_RELEASE_BASE_URL:-https://github.com/devsunset/sunset-linux-manager/releases}"
DEFAULT_VERSION="v1.0.0"
SOURCE_REPO_URL="${SLM_SOURCE_REPO_URL:-https://github.com/devsunset/sunset-linux-manager.git}"

log() { echo "[install] $*"; }
warn() { echo "[install] 주의: $*" >&2; }
die() { echo "[install] 실패: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --local) MODE="local" ;;
    --host) MODE="host" ;;
    --podman) MODE="podman" ;;
    --demo) DEMO=1 ;;
    --stop) STOP=1 ;;
    --reset) RESET=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --from-source) FROM_SOURCE=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --version) [ $# -ge 2 ] || die "--version 값이 필요합니다."; VERSION="$2"; shift ;;
    --version=*) VERSION="${1#--version=}" ;;
    --install-dir) [ $# -ge 2 ] || die "--install-dir 값이 필요합니다."; INSTALL_DIR="$2"; shift ;;
    --install-dir=*) INSTALL_DIR="${1#--install-dir=}" ;;
    --port) [ $# -ge 2 ] || die "--port 값이 필요합니다."; PORT="$2"; shift ;;
    --port=*) PORT="${1#--port=}" ;;
    --help|-h) grep '^# ' "$0" | sed 's/^# //'; exit 0 ;;
    *) die "알 수 없는 옵션입니다: $1 (--help 참고)" ;;
  esac
  shift
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) die "--port 값이 올바르지 않습니다: $PORT" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "--port 범위는 1~65535입니다: $PORT"
  fi
fi
if [ "$FROM_SOURCE" -eq 1 ] && [ -n "$VERSION" ]; then
  die "--from-source 와 --version 은 함께 쓸 수 없습니다."
fi
if [ "$SKIP_BUILD" -eq 1 ] && { [ "$FROM_SOURCE" -eq 1 ] || [ -n "$VERSION" ]; }; then
  die "--skip-build 는 기존 바이너리 재사용이라 --from-source/--version 과 함께 쓸 수 없습니다."
fi

mkdir -p "$INSTALL_DIR" || die "설치 폴더를 만들 수 없습니다: $INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
if [ "${#INSTALL_DIR}" -gt 80 ]; then
  warn "설치 경로가 깁니다. Unix 소켓 경로 제한(약 107자)에 걸릴 수 있습니다: $INSTALL_DIR/run/agent.sock"
fi

host_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo amd64 ;;
    aarch64|arm64) echo arm64 ;;
    *) echo "" ;;
  esac
}

random_secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1";
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; echo; fi
}

read_env_key() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

quote_env_value() {
  case "$1" in
    ''|*" "*|*\"*|*'$'*|*'\'*)
      printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g')"
      ;;
    *) printf '%s' "$1" ;;
  esac
}

set_env_key() {
  # $1=file $2=key $3=value
  local file="$1" key="$2" value
  value="$(quote_env_value "$3")"
  mkdir -p "$(dirname "$file")" || die "설정 폴더를 만들 수 없습니다: $(dirname "$file")"
  touch "$file" || die "설정 파일을 만들 수 없습니다: $file (쓰기 권한을 확인하세요.)"
  if grep -q "^$key=" "$file" 2>/dev/null; then
    SLM_VALUE="$value" awk -v k="$key" '
      BEGIN { v = ENVIRON["SLM_VALUE"] }
      index($0, k "=") == 1 { print k "=" v; next }
      { print }
    ' "$file" > "$file.tmp" || { rm -f "$file.tmp"; die "설정 파일 쓰기에 실패했습니다: $file (디스크 여유 공간을 확인하세요.)"; }
    install_file 0600 "$file.tmp" "$file"
    rm -f "$file.tmp"
  else
    echo "$key=$value" >> "$file" || die "설정 파일 쓰기에 실패했습니다: $file (디스크 여유 공간을 확인하세요.)"
  fi
}


resolve_port() {
  if [ -n "$PORT" ]; then echo "$PORT"; return 0; fi
  if [ -n "${SERVER_PORT:-}" ]; then echo "$SERVER_PORT"; return 0; fi
  local value=""
  if [ -x "$INSTALL_DIR/sunset-linux-manager" ] && [ -f "$INSTALL_DIR/config.xml" ]; then
    value="$("$INSTALL_DIR/sunset-linux-manager" config get --config "$INSTALL_DIR/config.xml" server.port 2>/dev/null || true)"
  fi
  if [ -z "$value" ] && [ -f "$INSTALL_DIR/config.xml" ]; then
    value="$(sed -n 's/.*<port>[[:space:]]*\([0-9][0-9]*\)[[:space:]]*<\/port>.*/\1/p' "$INSTALL_DIR/config.xml" | head -n 1)"
  fi
  echo "${value:-8282}"
}

config_get() {
  # $1=항목 이름 (예: server.port)
  "$INSTALL_DIR/sunset-linux-manager" config get --config "$INSTALL_DIR/config.xml" "$1" 2>/dev/null || true
}
config_set() {
  "$INSTALL_DIR/sunset-linux-manager" config set --config "$INSTALL_DIR/config.xml" "$1" "$2" >/dev/null     || die "config.xml 항목을 바꾸지 못했습니다: $1=$2"
}

fetch_file() {
  # $1=URL $2=저장 경로. 실패하면 0이 아닌 값으로 돌아갑니다.
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 \
      -A "sunset-linux-manager-installer" -o "$dest.tmp" "$url" \
      && mv "$dest.tmp" "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=30 \
      --header="User-Agent: sunset-linux-manager-installer" \
      -O "$dest.tmp" "$url" && mv "$dest.tmp" "$dest"
  else
    die "다운로드에 curl 또는 wget이 필요합니다. 설치한 뒤 다시 실행하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
}

fetch_stdout() {
  # $1=URL. 본문을 표준출력으로 냅니다.
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 \
      -A "sunset-linux-manager-installer" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=30 \
      --header="User-Agent: sunset-linux-manager-installer" -O - "$url"
  else
    die "다운로드에 curl 또는 wget이 필요합니다. 설치한 뒤 다시 실행하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
}

normalize_version() {
  # $1=입력 버전(1.0.0 또는 v1.0.0) -> v1.0.0 형태를 출력합니다.
  local v="$1"
  case "$v" in v*) ;; *) v="v$v" ;; esac
  case "$v" in
    v[0-9]*.[0-9]*.[0-9]*)
      case "$v" in
        *[!0-9A-Za-z.+-]*) die "버전 형식이 올바르지 않습니다: $1 (예: v1.0.0)" ;;
      esac
      ;;
    *) die "버전 형식이 올바르지 않습니다: $1 (예: v1.0.0)" ;;
  esac
  echo "$v"
}

resolve_release_tag() {
  # 버전은 v1.0.0으로 고정합니다. 최신 릴리스 API 조회 없이
  # 바로 내려받으므로 API 호출 제한에 걸리지 않습니다.
  if [ -n "$VERSION" ]; then
    normalize_version "$VERSION"
  else
    echo "$DEFAULT_VERSION"
  fi
}

sha256_of() {
  # $1=파일 -> 소문자 hex 체크섬
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    die "체크섬 검증에 sha256sum/shasum/openssl 중 하나가 필요합니다."
  fi
}

install_file() {
  # $1=모드 $2=원본 $3=대상. 같은 폴더 임시 파일에 복사해 크기를 확인한 뒤
  # rename으로 교체합니다. 복사 실패(디스크 부족·권한 등) 시 잘린 파일로
  # 진행하지 않고 즉시 중단합니다. 기존 대상 파일은 실패해도 그대로입니다.
  local mode="$1" src="$2" dest="$3" tmp_dest src_size dest_size
  tmp_dest="$dest.tmp.$$"
  rm -f "$tmp_dest"
  if ! install -m "$mode" "$src" "$tmp_dest"; then
    rm -f "$tmp_dest"
    die "파일 복사에 실패해 설치를 중단합니다: $src -> $dest (디스크 여유 공간과 쓰기 권한을 확인한 뒤 다시 실행하세요.)"
  fi
  src_size="$(wc -c < "$src" | tr -d ' ')"
  dest_size="$(wc -c < "$tmp_dest" | tr -d ' ')"
  if [ "$src_size" != "$dest_size" ]; then
    rm -f "$tmp_dest"
    die "복사된 파일 크기가 원본과 달라 설치를 중단합니다: $dest (원본 ${src_size}바이트, 복사본 ${dest_size}바이트. 디스크 여유 공간을 확인하세요.)"
  fi
  if ! mv "$tmp_dest" "$dest"; then
    rm -f "$tmp_dest"
    die "파일 교체에 실패해 설치를 중단합니다: $dest (쓰기 권한을 확인한 뒤 다시 실행하세요.)"
  fi
}

# 릴리스 바이너리를 $1 디렉터리에 내려받아 검증하고,
# DOWNLOADED_BINARY에 설치된 바이너리 경로를 넣습니다.
# 설치 폴더에는 고정 이름 바이너리 하나만 둡니다(버전 이름 복사본 없음).
DOWNLOADED_BINARY=""
download_release_binary() {
  local dest_dir="$1" arch tag asset base tmp expected actual
  arch="$(host_arch)"
  [ -n "$arch" ] || die "지원하지 않는 아키텍처입니다: $(uname -m) (amd64/arm64만 릴리스 바이너리를 제공합니다). --from-source 로 소스 빌드 설치를 쓰세요."
  tag="$(resolve_release_tag)" || die "릴리스 버전을 확인할 수 없습니다."
  [ -n "$tag" ] || die "릴리스 버전을 확인할 수 없습니다."
  asset="sunset-linux-manager-$tag-linux-$arch"
  base="${RELEASE_BASE_URL%/}/download/$tag"
  tmp="$(mktemp -d)"
  log "릴리스 바이너리를 내려받습니다: $asset ($tag)"
  if ! fetch_file "$base/$asset" "$tmp/$asset"; then
    rm -rf "$tmp"
    die "릴리스 바이너리 다운로드에 실패했습니다: $base/$asset 네트워크·프록시를 확인하거나, --version 으로 다른 버전을 지정하거나, --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  if ! fetch_file "$base/SHA256SUMS" "$tmp/SHA256SUMS"; then
    rm -rf "$tmp"
    die "체크섬 파일 다운로드에 실패했습니다: $base/SHA256SUMS 체크섬을 검증할 수 없어 설치를 중단합니다. 네트워크를 확인하거나 --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  expected="$(awk -v n="$asset" '$2 == n || $2 == "*" n {print $1; exit}' "$tmp/SHA256SUMS")"
  if [ -z "$expected" ]; then
    rm -rf "$tmp"
    die "SHA256SUMS에 $asset 항목이 없습니다. 설치를 거부합니다."
  fi
  actual="$(sha256_of "$tmp/$asset")"
  if [ "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" != "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" ]; then
    rm -rf "$tmp"
    die "체크섬이 일치하지 않아 설치를 거부합니다: $asset (기대 $expected, 실제 $actual). 다시 내려받거나 --from-source 로 소스 빌드 설치를 쓰세요."
  fi
  log "체크섬 검증 통과: $asset"
  mkdir -p "$dest_dir" || { rm -rf "$tmp"; die "설치 폴더를 만들 수 없습니다: $dest_dir (쓰기 권한을 확인하세요.)"; }
  install_file 0755 "$tmp/$asset" "$dest_dir/sunset-linux-manager"
  install_file 0644 "$tmp/SHA256SUMS" "$dest_dir/SHA256SUMS"
  # 설치 폴더에 실제로 놓인 바이너리도 체크섬을 다시 확인합니다.
  actual="$(sha256_of "$dest_dir/sunset-linux-manager")"
  if [ "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" != "$(printf '%s' "$actual" | tr 'A-F' 'a-f')" ]; then
    rm -rf "$tmp"
    die "설치된 바이너리 체크섬이 일치하지 않아 설치를 중단합니다: $dest_dir/sunset-linux-manager (디스크 상태를 확인한 뒤 다시 실행하세요.)"
  fi
  # 옛 설치가 남긴 버전 이름 복사본(각 약 12MB)을 정리합니다.
  local stale
  for stale in "$dest_dir"/sunset-linux-manager-v*-linux-*; do
    [ -e "$stale" ] && rm -f "$stale"
  done
  rm -rf "$tmp"
  DOWNLOADED_BINARY="$dest_dir/sunset-linux-manager"
}

# --- 실패 진단: 원인 로그·포트 점유·서비스 상태를 그 자리에서 출력합니다 ---
port_listeners() {
  # $1=포트
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$1 )" 2>/dev/null | tail -n +2
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | tail -n +2
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tlnp 2>/dev/null | grep -E "[:.]${1}[[:space:]]" || true
  fi
}
port_listener_pids() {
  # $1=포트
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$1 )" 2>/dev/null \
      | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u
  elif command -v lsof >/dev/null 2>&1; then
    lsof -t -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u
  fi
}
port_held_by_us() {
  # $1=포트. 포트를 잡은 프로세스가 우리 서버인지 봅니다.
  local pid cmd main_pid
  for pid in $(port_listener_pids "$1"); do
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in *sunset-linux-manager*) return 0 ;; esac
    if [ -f "$INSTALL_DIR/run/server.pid" ] \
       && [ "$(cat "$INSTALL_DIR/run/server.pid" 2>/dev/null)" = "$pid" ]; then
      return 0
    fi
  done
  if command -v systemctl >/dev/null 2>&1; then
    main_pid="$(systemctl show -p MainPID --value \
      sunset-linux-manager-server.service 2>/dev/null || true)"
    if [ -n "$main_pid" ] && [ "$main_pid" != "0" ]; then
      for pid in $(port_listener_pids "$1"); do
        [ "$pid" = "$main_pid" ] && return 0
      done
      if [ -z "$(port_listener_pids "$1")" ] \
         && systemctl is-active --quiet sunset-linux-manager-server.service 2>/dev/null; then
        return 0
      fi
    fi
  fi
  return 1
}
check_port_available() {
  # $1=포트. 다른 프로세스가 잡고 있으면 소유자를 알려주고 1을 반환합니다.
  local listeners pid
  listeners="$(port_listeners "$1")"
  [ -n "$listeners" ] || return 0
  port_held_by_us "$1" && return 0
  echo "[install] 포트 $1 를 다른 프로세스가 이미 사용 중입니다:" >&2
  echo "$listeners" >&2
  for pid in $(port_listener_pids "$1"); do
    echo "  pid $pid: $(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || echo '명령 확인 불가')" >&2
  done
  echo "[install] 그 프로세스를 종료하거나, config.xml의 <port>를 다른 값으로 바꾸고(또는 --port N) 다시 실행하세요." >&2
  return 1
}
diagnose_failure() {
  # $1=포트 $2=상황 설명. 원인 분류와 실제 로그를 출력합니다.
  local port="$1" journal_text="" log_text="" all_text="" f listeners
  echo "" >&2
  echo "===== 실패 진단: $2 =====" >&2
  if command -v journalctl >/dev/null 2>&1 \
     && [ -f /etc/systemd/system/sunset-linux-manager-server.service ]; then
    journal_text="$(journalctl -u sunset-linux-manager-server \
      -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    if [ -z "$journal_text" ] && [ "$(id -u)" -ne 0 ]; then
      journal_text="$(sudo journalctl -u sunset-linux-manager-server \
        -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    fi
  fi
  for f in "$INSTALL_DIR/logs/server.log" "$INSTALL_DIR/logs/agent.log"; do
    if [ -f "$f" ]; then
      log_text="$log_text
--- $f (최근 30줄) ---
$(tail -n 30 "$f" 2>/dev/null || sudo tail -n 30 "$f" 2>/dev/null || echo '(읽을 수 없음)')"
    fi
  done
  all_text="$journal_text
$log_text"
  echo "[원인 추정]" >&2
  if printf '%s' "$all_text" | grep -qiE 'address already in use|bind: |listen tcp.*bind'; then
    echo "포트 $port 가 이미 사용 중입니다. 아래 포트 점유 상태를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'permission denied|operation not permitted|read-only file system'; then
    echo "권한 문제입니다. 설치 폴더 소유권/권한이 잘못됐을 수 있습니다." >&2
    echo "install.sh를 다시 실행하면 소유권을 자동으로 복구합니다." >&2
  elif printf '%s' "$all_text" | grep -qiE 'config\.xml|설정.*올바르지|invalid config'; then
    echo "설정 파일(config.xml) 오류입니다. 아래 설정 검사 결과를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'agent.*(socket|connect)|에이전트.*(소켓|연결)|dial unix'; then
    echo "에이전트 기동/연결 실패입니다. 에이전트 로그와 run/agent.sock을 확인하세요." >&2
  else
    echo "로그에서 흔한 원인을 특정하지 못했습니다. 아래 실제 로그를 확인하세요." >&2
  fi
  echo "" >&2
  echo "[포트 $port 점유 상태]" >&2
  listeners="$(port_listeners "$port")"
  if [ -n "$listeners" ]; then echo "$listeners" >&2; else echo "(리스닝 중인 프로세스 없음)" >&2; fi
  if command -v systemctl >/dev/null 2>&1 \
     && [ -f /etc/systemd/system/sunset-linux-manager-server.service ]; then
    echo "" >&2
    echo "[서비스 상태]" >&2
    systemctl --no-pager --full status \
      sunset-linux-manager-agent.service \
      sunset-linux-manager-server.service >&2 2>&1 || true
  fi
  echo "" >&2
  echo "[설정 검사]" >&2
  if [ -x "$INSTALL_DIR/sunset-linux-manager" ]; then
    "$INSTALL_DIR/sunset-linux-manager" config check \
      --config "$INSTALL_DIR/config.xml" >&2 2>&1 || true
  fi
  echo "" >&2
  echo "[설치 폴더 권한]" >&2
  ls -ld "$INSTALL_DIR" "$INSTALL_DIR/config" "$INSTALL_DIR/data/server" \
    "$INSTALL_DIR/run" "$INSTALL_DIR/logs" >&2 2>&1 || true
  if [ -n "$journal_text" ]; then
    echo "" >&2
    echo "[systemd 저널 최근 로그]" >&2
    echo "$journal_text" >&2
  fi
  if [ -n "$log_text" ]; then
    echo "" >&2
    echo "[로그 파일]" >&2
    echo "$log_text" >&2
  fi
  echo "===== 진단 끝 =====" >&2
  return 0
}

run_as_user() {
  # $1=계정, 나머지=명령. root에서는 runuser를 씁니다(sudo -u는
  # NoNewPrivileges 환경에서 막힐 수 있습니다).
  local user="$1"; shift
  if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
    runuser -u "$user" -- "$@"
  else
    sudo -u "$user" "$@"
  fi
}
# sudo로 설치해도 설치 폴더 소유권이 원래 사용자에게 돌아가게 하고,
# systemd 서비스 계정(sunset-manager)이 폴더에 접근할 수 있게 보장합니다.
# 소유권이 잘못된 기존 설치를 다시 설치하면 이 함수가 자동 복구합니다.
fix_host_ownership() {
  local target_user="" target_group="" parent
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] \
     && id "$SUDO_USER" >/dev/null 2>&1; then
    target_user="$SUDO_USER"
  else
    local dir_owner
    dir_owner="$(stat -c %U "$INSTALL_DIR" 2>/dev/null || true)"
    if [ -n "$dir_owner" ] && [ "$dir_owner" != "root" ] \
       && id "$dir_owner" >/dev/null 2>&1; then
      target_user="$dir_owner"
    fi
  fi
  if [ -n "$target_user" ]; then
    target_group="$(id -gn "$target_user")"
    # 원래 사용자가 로그와 실행 폴더를 볼 수 있게 전용 그룹에 넣습니다.
    usermod -aG sunset-manager "$target_user" 2>/dev/null || true
  fi
  # 상위 폴더를 서비스 계정이 통과할 수 있게 합니다(홈이 750인 경우 등).
  parent="$(dirname "$INSTALL_DIR")"
  while [ "$parent" != "/" ] && [ -n "$parent" ]; do
    if ! run_as_user sunset-manager test -x "$parent" 2>/dev/null; then
      if command -v setfacl >/dev/null 2>&1; then
        setfacl -m u:sunset-manager:--x "$parent" 2>/dev/null || chmod o+x "$parent" 2>/dev/null || true
      else
        chmod o+x "$parent" 2>/dev/null || true
      fi
      log "서비스 계정이 통과할 수 있게 상위 폴더 권한을 조정했습니다: $parent"
    fi
    parent="$(dirname "$parent")"
  done
  # 설치 폴더 자체와 사용자가 다루는 파일은 원래 사용자 소유로 되돌립니다.
  if [ -n "$target_user" ]; then
    chown "$target_user:sunset-manager" "$INSTALL_DIR" \
      || die "설치 폴더 소유권 설정에 실패했습니다: $INSTALL_DIR"
    local f
    for f in sunset-linux-manager config.xml .install-mode SHA256SUMS \
             start.sh stop.sh restart.sh status.sh install.sh; do
      [ -e "$INSTALL_DIR/$f" ] && chown "$target_user:$target_group" "$INSTALL_DIR/$f" 2>/dev/null || true
    done
    [ -d "$INSTALL_DIR/systemd" ] \
      && chown -R "$target_user:$target_group" "$INSTALL_DIR/systemd" 2>/dev/null || true
    log "설치 폴더 소유권을 $target_user 계정으로 되돌렸습니다: $INSTALL_DIR"
  else
    chgrp sunset-manager "$INSTALL_DIR" 2>/dev/null || true
  fi
  chmod 2750 "$INSTALL_DIR" || die "설치 폴더 권한 설정에 실패했습니다: $INSTALL_DIR"
  # 서비스가 쓰는 폴더는 서비스 계정 소유/그룹 쓰기를 보장합니다.
  chown root:sunset-manager "$INSTALL_DIR/data" 2>/dev/null || true
  chmod 2750 "$INSTALL_DIR/data" 2>/dev/null || true
  chown -R sunset-manager:sunset-manager "$INSTALL_DIR/data/server" \
    || die "데이터 폴더 소유자 설정에 실패했습니다: $INSTALL_DIR/data/server"
  chown -R root:sunset-manager "$INSTALL_DIR/data/agent" \
    "$INSTALL_DIR/run" "$INSTALL_DIR/logs" \
    || die "에이전트 폴더 소유자 설정에 실패했습니다: $INSTALL_DIR"
  chmod 0750 "$INSTALL_DIR/data/server" "$INSTALL_DIR/data/agent" \
    || die "데이터 폴더 권한 설정에 실패했습니다: $INSTALL_DIR/data"
  chmod 2770 "$INSTALL_DIR/run" "$INSTALL_DIR/logs" \
    || die "실행 폴더 권한 설정에 실패했습니다: $INSTALL_DIR"
  # 비밀 파일 폴더: root 전용이되 원래 사용자가 모드 파일을 읽을 수 있게
  # ACL을 주고, ACL이 없으면 통과만 허용합니다(비밀 파일은 0600 유지).
  chown root:sunset-manager "$INSTALL_DIR/config" 2>/dev/null || true
  chmod 0750 "$INSTALL_DIR/config" \
    || die "설정 폴더 권한 설정에 실패했습니다: $INSTALL_DIR/config"
  if [ -n "$target_user" ] && command -v setfacl >/dev/null 2>&1; then
    setfacl -m "u:$target_user:r-x" "$INSTALL_DIR/config" 2>/dev/null || true
    setfacl -m "u:$target_user:r-x" "$INSTALL_DIR/logs" "$INSTALL_DIR/run" 2>/dev/null || true
    setfacl -d -m "u:$target_user:r-x" "$INSTALL_DIR/logs" 2>/dev/null || true
  elif [ -n "$target_user" ]; then
    chmod 0751 "$INSTALL_DIR/config" 2>/dev/null || true
  fi
  chown root:root "$INSTALL_DIR/config/server.env" \
    "$INSTALL_DIR/config/agent.env" 2>/dev/null || true
  chmod 600 "$INSTALL_DIR/config/server.env" \
    "$INSTALL_DIR/config/agent.env" 2>/dev/null || true
  # 서비스 계정 접근을 실제로 검증합니다.
  if ! run_as_user sunset-manager test -x "$INSTALL_DIR/sunset-linux-manager" \
     || ! run_as_user sunset-manager test -r "$INSTALL_DIR/config.xml" \
     || ! run_as_user sunset-manager test -w "$INSTALL_DIR/data/server" \
     || ! run_as_user sunset-manager test -w "$INSTALL_DIR/run" \
     || ! run_as_user sunset-manager test -w "$INSTALL_DIR/logs"; then
    diagnose_failure "$(resolve_port 2>/dev/null || echo 8282)" \
      "서비스 계정(sunset-manager)이 설치 폴더에 접근할 수 없습니다"
    die "서비스 계정(sunset-manager)이 설치 폴더에 접근할 수 없습니다: $INSTALL_DIR (위 진단의 권한 상태를 확인하세요.)"
  fi
  if [ -n "$target_user" ]; then
    if ! run_as_user "$target_user" test -w "$INSTALL_DIR" \
       || ! run_as_user "$target_user" test -r "$INSTALL_DIR/.install-mode" \
       || ! run_as_user "$target_user" test -x "$INSTALL_DIR/start.sh"; then
      die "원래 사용자($target_user)가 설치 폴더를 쓸 수 없습니다: $INSTALL_DIR"
    fi
  fi
}

# --- 실행/종료 스크립트 생성 ----------------------------------------------------
# 설치 폴더 안에 start/stop/restart/status.sh를 만듭니다.
# 두 프로세스(서버 비특권, 에이전트)를 함께 다루고 PID 파일로
# 중복 실행을 막습니다. 로그는 설치 폴더/logs/ 에 남습니다.
generate_control_scripts() {
  local dir="$1" mode="$2"
  mkdir -p "$dir/config" "$dir/run" "$dir/logs" \
    || die "설치 폴더를 만들 수 없습니다: $dir (쓰기 권한을 확인하세요.)"
  printf '%s\n' "$mode" > "$dir/config/install-mode" \
    || die "설치 모드 기록에 실패했습니다: $dir/config/install-mode"
  # 모드는 설치 폴더 최상위에도 둡니다. config/는 root 전용이라 일반
  # 계정이 읽지 못하면 start.sh가 로컬 모드로 오인하기 때문입니다.
  printf '%s\n' "$mode" > "$dir/.install-mode" \
    || die "설치 모드 기록에 실패했습니다: $dir/.install-mode"
  chmod 0644 "$dir/.install-mode" 2>/dev/null || true
  cat > "$dir/start.sh" <<'EOS_START_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 시작 (설치 폴더 config.xml을 참조합니다)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/.install-mode" 2>/dev/null || cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
BIN="$DIR/sunset-linux-manager"
CONFIG="$DIR/config.xml"
# 설정이 잘못됐으면 어느 항목이 문제인지 보여주고 기동을 거부합니다.
if ! "$BIN" config check --config "$CONFIG" >/dev/null; then
  "$BIN" config check --config "$CONFIG" >&2 || true
  echo "설정 파일이 올바르지 않아 기동하지 않습니다: $CONFIG" >&2
  exit 1
fi
PORT="$("$BIN" config get --config "$CONFIG" server.port)"
HOST="$("$BIN" config get --config "$CONFIG" server.host 2>/dev/null || echo 0.0.0.0)"
LOG_DIR="$("$BIN" config get --config "$CONFIG" logging.directory)"
SERVER_LOG="$("$BIN" config get --config "$CONFIG" logging.serverFile)"
AGENT_LOG="$("$BIN" config get --config "$CONFIG" logging.agentFile)"
LOG_DIR="${LOG_DIR:-$DIR/logs}"
SERVER_LOG="${SERVER_LOG:-server.log}"
AGENT_LOG="${AGENT_LOG:-agent.log}"

health_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null
  else
    return 2
  fi
}
wait_health() {
  # 헬스가 실제로 응답할 때만 성공(0). curl/wget이 없으면 2.
  local _
  for _ in $(seq 1 30); do
    health_ok && return 0
    [ $? -eq 2 ] && return 2
    sleep 1
  done
  return 1
}
access_hint() {
  case "$HOST" in
    0.0.0.0|"")
      echo "접속: http://<이 서버 IP 또는 도메인>:$PORT (서버 안에서는 http://127.0.0.1:$PORT)"
      echo "주의: 외부에 열린 상태입니다. 방화벽에서 접속 허용 IP를 제한하세요." ;;
    127.0.0.1|localhost|::1)
      echo "접속: http://127.0.0.1:$PORT (loopback 전용이라 외부에서는 접속할 수 없습니다."
      echo "      외부 접속이 필요하면 config.xml의 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요.)" ;;
    *) echo "접속: http://$HOST:$PORT" ;;
  esac
}
# --- 실패 진단: 원인 로그·포트 점유·서비스 상태를 그 자리에서 출력합니다 ---
port_listeners() {
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$PORT )" 2>/dev/null | tail -n +2
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tlnp 2>/dev/null | grep -E "[:.]${PORT}[[:space:]]" || true
  fi
}
port_listener_pids() {
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$PORT )" 2>/dev/null \
      | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u
  elif command -v lsof >/dev/null 2>&1; then
    lsof -t -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u
  fi
}
port_held_by_us() {
  # 포트를 잡은 프로세스가 우리 서버(바이너리/서비스/PID 파일)인지 봅니다.
  local pid cmd main_pid
  for pid in $(port_listener_pids); do
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in *sunset-linux-manager*) return 0 ;; esac
    if [ -f "$DIR/run/server.pid" ] \
       && [ "$(cat "$DIR/run/server.pid" 2>/dev/null)" = "$pid" ]; then
      return 0
    fi
  done
  if [ "$MODE" = "systemd" ] && command -v systemctl >/dev/null 2>&1; then
    main_pid="$(systemctl show -p MainPID --value \
      sunset-linux-manager-server.service 2>/dev/null || true)"
    if [ -n "$main_pid" ] && [ "$main_pid" != "0" ]; then
      for pid in $(port_listener_pids); do
        [ "$pid" = "$main_pid" ] && return 0
      done
      # PID를 못 읽는 경우(다른 계정 프로세스)에는 서비스가 살아 있으면
      # 우리 것으로 봅니다.
      if [ -z "$(port_listener_pids)" ] \
         && systemctl is-active --quiet sunset-linux-manager-server.service 2>/dev/null; then
        return 0
      fi
    fi
  fi
  return 1
}
check_port_available() {
  # 다른 프로세스가 포트를 잡고 있으면 소유자를 알려주고 1을 반환합니다.
  local listeners
  listeners="$(port_listeners)"
  [ -n "$listeners" ] || return 0
  port_held_by_us && return 0
  # 일반 계정에서는 ss에 다른 계정 프로세스 pid가 안 보일 수 있습니다.
  # 헬스 엔드포인트가 우리 형식으로 응답하면 우리 서버로 봅니다.
  if command -v curl >/dev/null 2>&1 \
     && curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null \
        | grep -q '"agent"'; then
    return 0
  fi
  echo "포트 $PORT 를 다른 프로세스가 이미 사용 중입니다:" >&2
  echo "$listeners" >&2
  local pid
  for pid in $(port_listener_pids); do
    echo "  pid $pid: $(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || echo '명령 확인 불가')" >&2
  done
  echo "그 프로세스를 종료하거나, config.xml의 <port>를 다른 값으로 바꾸고 다시 실행하세요." >&2
  return 1
}
diagnose_failure() {
  # $1=상황 설명. 원인 분류와 실제 로그를 출력합니다.
  echo "" >&2
  echo "===== 실패 진단: $1 =====" >&2
  local journal_text="" log_text="" all_text=""
  if [ "$MODE" = "systemd" ] && command -v journalctl >/dev/null 2>&1; then
    journal_text="$(journalctl -u sunset-linux-manager-server \
      -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    if [ -z "$journal_text" ] && [ "$(id -u)" -ne 0 ]; then
      journal_text="$(sudo journalctl -u sunset-linux-manager-server \
        -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    fi
  fi
  local f
  for f in "${LOG_DIR:-$DIR/logs}/${SERVER_LOG:-server.log}" \
           "${LOG_DIR:-$DIR/logs}/${AGENT_LOG:-agent.log}"; do
    if [ -f "$f" ]; then
      log_text="$log_text
--- $f (최근 30줄) ---
$(tail -n 30 "$f" 2>/dev/null || sudo tail -n 30 "$f" 2>/dev/null || echo '(읽을 수 없음)')"
    fi
  done
  all_text="$journal_text
$log_text"
  echo "[원인 추정]" >&2
  if printf '%s' "$all_text" | grep -qiE 'address already in use|bind: |listen tcp.*bind'; then
    echo "포트 $PORT 가 이미 사용 중입니다. 아래 포트 점유 상태를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'permission denied|operation not permitted|read-only file system'; then
    echo "권한 문제입니다. 설치 폴더 소유권/권한이 잘못됐을 수 있습니다." >&2
    echo "install.sh를 다시 실행하면 소유권을 자동으로 복구합니다: ./install.sh" >&2
  elif printf '%s' "$all_text" | grep -qiE 'config\.xml|설정.*올바르지|invalid config'; then
    echo "설정 파일(config.xml) 오류입니다. 아래 설정 검사 결과를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'agent.*(socket|connect)|에이전트.*(소켓|연결)|dial unix'; then
    echo "에이전트 기동/연결 실패입니다. 에이전트 로그와 run/agent.sock을 확인하세요." >&2
  else
    echo "로그에서 흔한 원인을 특정하지 못했습니다. 아래 실제 로그를 확인하세요." >&2
  fi
  echo "" >&2
  echo "[포트 $PORT 점유 상태]" >&2
  local listeners
  listeners="$(port_listeners)"
  if [ -n "$listeners" ]; then echo "$listeners" >&2; else echo "(리스닝 중인 프로세스 없음)" >&2; fi
  if [ "$MODE" = "systemd" ] && command -v systemctl >/dev/null 2>&1; then
    echo "" >&2
    echo "[서비스 상태]" >&2
    systemctl --no-pager --full status \
      sunset-linux-manager-agent.service \
      sunset-linux-manager-server.service >&2 2>&1 || true
  else
    echo "" >&2
    echo "[프로세스 상태]" >&2
    local name pid
    for name in agent server; do
      pid="$(cat "$DIR/run/$name.pid" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        echo "$name: 실행 중 (pid $pid)" >&2
      else
        echo "$name: 중지됨" >&2
      fi
    done
  fi
  echo "" >&2
  echo "[설정 검사]" >&2
  "$BIN" config check --config "$CONFIG" >&2 2>&1 || true
  echo "" >&2
  echo "[설치 폴더 권한]" >&2
  ls -ld "$DIR" "$DIR/config" "$DIR/data/server" "$DIR/run" \
    "${LOG_DIR:-$DIR/logs}" >&2 2>&1 || true
  if [ -n "$journal_text" ]; then
    echo "" >&2
    echo "[systemd 저널 최근 로그]" >&2
    echo "$journal_text" >&2
  fi
  if [ -n "$log_text" ]; then
    echo "" >&2
    echo "[로그 파일]" >&2
    echo "$log_text" >&2
  fi
  echo "===== 진단 끝 =====" >&2
}

if [ "$MODE" = "systemd" ]; then
  # 유닛이 실제로 등록돼 있을 때만 systemd로 시작합니다. 등록이 없으면
  # 시작했다고 거짓 보고하지 않고 재설치 방법을 안내합니다.
  if ! command -v systemctl >/dev/null 2>&1 \
     || { [ ! -f /etc/systemd/system/sunset-linux-manager-server.service ] \
          && ! systemctl cat sunset-linux-manager-server.service >/dev/null 2>&1; }; then
    echo "systemd 유닛이 등록돼 있지 않아 시작할 수 없습니다." >&2
    echo "호스트 설치를 다시 하세요: sudo ./install.sh --host" >&2
    echo "systemd 없이 쓰려면: ./install.sh --local" >&2
    exit 1
  fi
  if health_ok; then
    echo "이미 실행 중입니다(systemd). 설정: $CONFIG"
    access_hint
    exit 0
  fi
  if ! check_port_available; then
    diagnose_failure "포트 $PORT 점유로 시작할 수 없습니다"
    exit 1
  fi
  if [ "$(id -u)" -eq 0 ]; then
    systemctl start sunset-linux-manager-agent.service sunset-linux-manager-server.service
  else
    sudo systemctl start sunset-linux-manager-agent.service sunset-linux-manager-server.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 시작에 실패했습니다." >&2
    diagnose_failure "systemd 서비스 시작 실패"
    exit 1
  fi
  wait_health; health_rc=$?
  if [ "$health_rc" -eq 1 ]; then
    echo "서비스는 시작했지만 헬스 응답이 없습니다." >&2
    diagnose_failure "헬스 체크 실패 (http://127.0.0.1:$PORT/api/health)"
    exit 1
  fi
  echo "시작했습니다(systemd). 설정: $CONFIG"
  access_hint
  exit 0
fi

# 로컬 모드: 에이전트(mock)+서버를 현재 계정으로 띄웁니다.
# sudo로 실행하면 설치 폴더 소유권을 원래 사용자로 되돌리고 그 계정으로
# 다시 실행합니다(root 소유 로그/런 폴더 때문에 못 뜨는 문제 자가 복구).
if [ "$(id -u)" -eq 0 ]; then
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
    owner_group="$(id -gn "$SUDO_USER")"
    chown -R "$SUDO_USER:$owner_group" "$DIR" 2>/dev/null || true
    echo "설치 폴더 소유권을 $SUDO_USER 계정으로 되돌리고 그 계정으로 시작합니다."
    exec sudo -u "$SUDO_USER" "$DIR/start.sh"
  fi
  echo "로컬 모드는 root로 실행하지 않습니다. 일반 계정으로 ./start.sh 를 실행하세요." >&2
  exit 1
fi
if ! mkdir -p "$DIR/run" "$LOG_DIR" 2>/dev/null \
   || [ ! -w "$DIR/run" ] || [ ! -w "$LOG_DIR" ] \
   || { [ -e "$LOG_DIR/$SERVER_LOG" ] && [ ! -w "$LOG_DIR/$SERVER_LOG" ]; } \
   || { [ -e "$LOG_DIR/$AGENT_LOG" ] && [ ! -w "$LOG_DIR/$AGENT_LOG" ]; } \
   || { [ -e "$DIR/run/server.pid" ] && [ ! -w "$DIR/run/server.pid" ]; } \
   || { [ -e "$DIR/run/agent.pid" ] && [ ! -w "$DIR/run/agent.pid" ]; }; then
  echo "설치 폴더 소유권이 잘못돼 있어 자동으로 복구합니다: $DIR" >&2
  if sudo chown -R "$(id -un):$(id -gn)" "$DIR" \
     && mkdir -p "$DIR/run" "$LOG_DIR" 2>/dev/null \
     && [ -w "$DIR/run" ] && [ -w "$LOG_DIR" ]; then
    echo "소유권을 $(id -un) 계정으로 되돌렸습니다. 다시 시작합니다." >&2
    exec "$DIR/start.sh"
  fi
  echo "설치 폴더에 쓸 수 없어 시작하지 못했습니다: $DIR" >&2
  diagnose_failure "설치 폴더 쓰기 권한 없음"
  exit 1
fi
alive() {
  local pidfile="$DIR/run/$1.pid" pid
  [ -f "$pidfile" ] || return 1
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}
if alive server && alive agent; then
  echo "이미 실행 중입니다. (상태: ./status.sh)"
  access_hint
  exit 0
fi
if ! check_port_available; then
  diagnose_failure "포트 $PORT 점유로 시작할 수 없습니다"
  exit 1
fi
# 남은 pid 파일 정리 후 시작합니다.
"$DIR/stop.sh" >/dev/null 2>&1 || true

# 비밀값은 바이너리가 config.xml의 <secrets> 파일을 직접 읽습니다.
# 환경변수를 설정한 경우에만 config.xml보다 우선합니다.
if [ -z "$("$BIN" config get --config "$CONFIG" agent.terminalWorkingDirectory)" ]; then
  export AGENT_TERMINAL_CWD="${AGENT_TERMINAL_CWD:-$HOME}"
fi

nohup "$BIN" agent --config "$CONFIG" >> "$LOG_DIR/$AGENT_LOG" 2>&1 &
echo $! > "$DIR/run/agent.pid"
nohup "$BIN" serve --config "$CONFIG" >> "$LOG_DIR/$SERVER_LOG" 2>&1 &
echo $! > "$DIR/run/server.pid"

wait_health; health_rc=$?
if [ "$health_rc" -eq 1 ]; then
  echo "기동에 실패했습니다." >&2
  diagnose_failure "헬스 체크 실패 (http://127.0.0.1:$PORT/api/health)"
  exit 1
fi
echo "시작했습니다. 설정: $CONFIG"
access_hint
echo "종료: ./stop.sh  상태: ./status.sh  로그: $LOG_DIR/"
EOS_START_SH
  chmod 0755 "$dir/start.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/start.sh"
  cat > "$dir/stop.sh" <<'EOS_STOP_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 종료
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/.install-mode" 2>/dev/null || cat "$DIR/config/install-mode" 2>/dev/null || echo local)"

if [ "$MODE" = "systemd" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
  else
    sudo systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 종료에 실패했습니다. systemctl status sunset-linux-manager-server 로 확인하세요." >&2
    exit 1
  fi
  echo "종료했습니다(systemd)."
  exit 0
fi

stopped=0
for name in server agent; do
  pidfile="$DIR/run/$name.pid"
  [ -f "$pidfile" ] || continue
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    stopped=1
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$pidfile"
done
SOCKET="$("$DIR/sunset-linux-manager" config get --config "$DIR/config.xml" agent.socketPath 2>/dev/null || echo "$DIR/run/agent.sock")"
[ -n "$SOCKET" ] && rm -f "$SOCKET"
if [ "$stopped" -eq 1 ]; then
  echo "종료했습니다."
else
  echo "실행 중인 프로세스가 없습니다."
fi
EOS_STOP_SH
  chmod 0755 "$dir/stop.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/stop.sh"
  cat > "$dir/restart.sh" <<'EOS_RESTART_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 재시작 (config.xml을 다시 읽습니다)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/.install-mode" 2>/dev/null || cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
BIN="$DIR/sunset-linux-manager"
CONFIG="$DIR/config.xml"
PORT="$("$BIN" config get --config "$CONFIG" server.port 2>/dev/null || echo 8282)"
LOG_DIR="$("$BIN" config get --config "$CONFIG" logging.directory 2>/dev/null || echo "$DIR/logs")"
SERVER_LOG="$("$BIN" config get --config "$CONFIG" logging.serverFile 2>/dev/null || echo server.log)"
AGENT_LOG="$("$BIN" config get --config "$CONFIG" logging.agentFile 2>/dev/null || echo agent.log)"
# --- 실패 진단: 원인 로그·포트 점유·서비스 상태를 그 자리에서 출력합니다 ---
port_listeners() {
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$PORT )" 2>/dev/null | tail -n +2
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tlnp 2>/dev/null | grep -E "[:.]${PORT}[[:space:]]" || true
  fi
}
port_listener_pids() {
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "( sport = :$PORT )" 2>/dev/null \
      | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u
  elif command -v lsof >/dev/null 2>&1; then
    lsof -t -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u
  fi
}
port_held_by_us() {
  # 포트를 잡은 프로세스가 우리 서버(바이너리/서비스/PID 파일)인지 봅니다.
  local pid cmd main_pid
  for pid in $(port_listener_pids); do
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in *sunset-linux-manager*) return 0 ;; esac
    if [ -f "$DIR/run/server.pid" ] \
       && [ "$(cat "$DIR/run/server.pid" 2>/dev/null)" = "$pid" ]; then
      return 0
    fi
  done
  if [ "$MODE" = "systemd" ] && command -v systemctl >/dev/null 2>&1; then
    main_pid="$(systemctl show -p MainPID --value \
      sunset-linux-manager-server.service 2>/dev/null || true)"
    if [ -n "$main_pid" ] && [ "$main_pid" != "0" ]; then
      for pid in $(port_listener_pids); do
        [ "$pid" = "$main_pid" ] && return 0
      done
      # PID를 못 읽는 경우(다른 계정 프로세스)에는 서비스가 살아 있으면
      # 우리 것으로 봅니다.
      if [ -z "$(port_listener_pids)" ] \
         && systemctl is-active --quiet sunset-linux-manager-server.service 2>/dev/null; then
        return 0
      fi
    fi
  fi
  return 1
}
check_port_available() {
  # 다른 프로세스가 포트를 잡고 있으면 소유자를 알려주고 1을 반환합니다.
  local listeners
  listeners="$(port_listeners)"
  [ -n "$listeners" ] || return 0
  port_held_by_us && return 0
  # 일반 계정에서는 ss에 다른 계정 프로세스 pid가 안 보일 수 있습니다.
  # 헬스 엔드포인트가 우리 형식으로 응답하면 우리 서버로 봅니다.
  if command -v curl >/dev/null 2>&1 \
     && curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null \
        | grep -q '"agent"'; then
    return 0
  fi
  echo "포트 $PORT 를 다른 프로세스가 이미 사용 중입니다:" >&2
  echo "$listeners" >&2
  local pid
  for pid in $(port_listener_pids); do
    echo "  pid $pid: $(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || echo '명령 확인 불가')" >&2
  done
  echo "그 프로세스를 종료하거나, config.xml의 <port>를 다른 값으로 바꾸고 다시 실행하세요." >&2
  return 1
}
diagnose_failure() {
  # $1=상황 설명. 원인 분류와 실제 로그를 출력합니다.
  echo "" >&2
  echo "===== 실패 진단: $1 =====" >&2
  local journal_text="" log_text="" all_text=""
  if [ "$MODE" = "systemd" ] && command -v journalctl >/dev/null 2>&1; then
    journal_text="$(journalctl -u sunset-linux-manager-server \
      -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    if [ -z "$journal_text" ] && [ "$(id -u)" -ne 0 ]; then
      journal_text="$(sudo journalctl -u sunset-linux-manager-server \
        -u sunset-linux-manager-agent -n 60 --no-pager 2>/dev/null || true)"
    fi
  fi
  local f
  for f in "${LOG_DIR:-$DIR/logs}/${SERVER_LOG:-server.log}" \
           "${LOG_DIR:-$DIR/logs}/${AGENT_LOG:-agent.log}"; do
    if [ -f "$f" ]; then
      log_text="$log_text
--- $f (최근 30줄) ---
$(tail -n 30 "$f" 2>/dev/null || sudo tail -n 30 "$f" 2>/dev/null || echo '(읽을 수 없음)')"
    fi
  done
  all_text="$journal_text
$log_text"
  echo "[원인 추정]" >&2
  if printf '%s' "$all_text" | grep -qiE 'address already in use|bind: |listen tcp.*bind'; then
    echo "포트 $PORT 가 이미 사용 중입니다. 아래 포트 점유 상태를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'permission denied|operation not permitted|read-only file system'; then
    echo "권한 문제입니다. 설치 폴더 소유권/권한이 잘못됐을 수 있습니다." >&2
    echo "install.sh를 다시 실행하면 소유권을 자동으로 복구합니다: ./install.sh" >&2
  elif printf '%s' "$all_text" | grep -qiE 'config\.xml|설정.*올바르지|invalid config'; then
    echo "설정 파일(config.xml) 오류입니다. 아래 설정 검사 결과를 확인하세요." >&2
  elif printf '%s' "$all_text" | grep -qiE 'agent.*(socket|connect)|에이전트.*(소켓|연결)|dial unix'; then
    echo "에이전트 기동/연결 실패입니다. 에이전트 로그와 run/agent.sock을 확인하세요." >&2
  else
    echo "로그에서 흔한 원인을 특정하지 못했습니다. 아래 실제 로그를 확인하세요." >&2
  fi
  echo "" >&2
  echo "[포트 $PORT 점유 상태]" >&2
  local listeners
  listeners="$(port_listeners)"
  if [ -n "$listeners" ]; then echo "$listeners" >&2; else echo "(리스닝 중인 프로세스 없음)" >&2; fi
  if [ "$MODE" = "systemd" ] && command -v systemctl >/dev/null 2>&1; then
    echo "" >&2
    echo "[서비스 상태]" >&2
    systemctl --no-pager --full status \
      sunset-linux-manager-agent.service \
      sunset-linux-manager-server.service >&2 2>&1 || true
  else
    echo "" >&2
    echo "[프로세스 상태]" >&2
    local name pid
    for name in agent server; do
      pid="$(cat "$DIR/run/$name.pid" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        echo "$name: 실행 중 (pid $pid)" >&2
      else
        echo "$name: 중지됨" >&2
      fi
    done
  fi
  echo "" >&2
  echo "[설정 검사]" >&2
  "$BIN" config check --config "$CONFIG" >&2 2>&1 || true
  echo "" >&2
  echo "[설치 폴더 권한]" >&2
  ls -ld "$DIR" "$DIR/config" "$DIR/data/server" "$DIR/run" \
    "${LOG_DIR:-$DIR/logs}" >&2 2>&1 || true
  if [ -n "$journal_text" ]; then
    echo "" >&2
    echo "[systemd 저널 최근 로그]" >&2
    echo "$journal_text" >&2
  fi
  if [ -n "$log_text" ]; then
    echo "" >&2
    echo "[로그 파일]" >&2
    echo "$log_text" >&2
  fi
  echo "===== 진단 끝 =====" >&2
}
if ! "$DIR/sunset-linux-manager" config check --config "$DIR/config.xml" >/dev/null; then
  "$DIR/sunset-linux-manager" config check --config "$DIR/config.xml" >&2 || true
  echo "설정 파일이 올바르지 않아 재기동하지 않습니다: $DIR/config.xml" >&2
  exit 1
fi
if [ "$MODE" = "systemd" ]; then
  if ! command -v systemctl >/dev/null 2>&1 \
     || { [ ! -f /etc/systemd/system/sunset-linux-manager-server.service ] \
          && ! systemctl cat sunset-linux-manager-server.service >/dev/null 2>&1; }; then
    echo "systemd 유닛이 등록돼 있지 않아 재시작할 수 없습니다. sudo ./install.sh --host 로 다시 설치하세요." >&2
    exit 1
  fi
  if ! systemctl is-active --quiet sunset-linux-manager-server.service 2>/dev/null \
     && ! check_port_available; then
    diagnose_failure "포트 $PORT 점유로 재시작할 수 없습니다"
    exit 1
  fi
  if [ "$(id -u)" -eq 0 ]; then
    systemctl restart sunset-linux-manager-agent.service sunset-linux-manager-server.service
  else
    sudo systemctl restart sunset-linux-manager-agent.service sunset-linux-manager-server.service
  fi
  if [ $? -ne 0 ]; then
    echo "systemd 서비스 재시작에 실패했습니다." >&2
    diagnose_failure "systemd 서비스 재시작 실패"
    exit 1
  fi
  healthy=0
  for _ in $(seq 1 30); do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && { healthy=1; break; }
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null && { healthy=1; break; }
    else
      healthy=1; break
    fi
    sleep 1
  done
  if [ "$healthy" -ne 1 ]; then
    echo "재시작했지만 헬스 응답이 없습니다." >&2
    diagnose_failure "재시작 후 헬스 체크 실패 (http://127.0.0.1:$PORT/api/health)"
    exit 1
  fi
  echo "재시작했습니다(systemd). 접속: http://127.0.0.1:$PORT"
  exit 0
fi
"$DIR/stop.sh"
exec "$DIR/start.sh"
EOS_RESTART_SH
  chmod 0755 "$dir/restart.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/restart.sh"
  cat > "$dir/status.sh" <<'EOS_STATUS_SH'
#!/usr/bin/env bash
# SUNSET Linux Manager 상태 (config.xml 기준)
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$(cat "$DIR/.install-mode" 2>/dev/null || cat "$DIR/config/install-mode" 2>/dev/null || echo local)"
CONFIG="$DIR/config.xml"
echo "설치 폴더: $DIR"
echo "모드: $MODE"
echo "설정 파일: $CONFIG"
if [ -x "$DIR/sunset-linux-manager" ]; then
  echo "바이너리: $("$DIR/sunset-linux-manager" version 2>/dev/null || echo '버전 확인 불가')"
else
  echo "바이너리: 없음 ($DIR/sunset-linux-manager)"
fi
PORT="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" server.port 2>/dev/null || echo 8282)"
LOG_DIR="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" logging.directory 2>/dev/null || echo "$DIR/logs")"
echo "설정 포트: $PORT"
HOST="$("$DIR/sunset-linux-manager" config get --config "$CONFIG" server.host 2>/dev/null || echo 0.0.0.0)"
echo "바인딩 주소: $HOST"
case "$HOST" in
  127.0.0.1|localhost|::1)
    echo "주의: loopback 전용이라 외부에서는 접속할 수 없습니다. 외부 접속은 config.xml의 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요." ;;
esac
if "$DIR/sunset-linux-manager" config check --config "$CONFIG" >/dev/null 2>&1; then
  echo "설정 검사: 정상"
else
  echo "설정 검사: 오류 (아래 항목을 확인하세요)"
  "$DIR/sunset-linux-manager" config check --config "$CONFIG" >&2 || true
fi
if [ "$MODE" = "systemd" ]; then
  systemctl --no-pager --full status \
    sunset-linux-manager-agent.service sunset-linux-manager-server.service || true
else
  for name in agent server; do
    pidfile="$DIR/run/$name.pid"
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "$name: 실행 중 (pid $pid)"
    else
      echo "$name: 중지됨"
    fi
  done
fi
if command -v curl >/dev/null 2>&1; then
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "헬스: 정상 (http://127.0.0.1:$PORT)"
  else
    echo "헬스: 응답 없음 (http://127.0.0.1:$PORT)"
    if command -v ss >/dev/null 2>&1; then
      listeners="$(ss -tlnp "( sport = :$PORT )" 2>/dev/null | tail -n +2)"
      if [ -n "$listeners" ]; then
        echo "포트 $PORT 점유 상태:"
        echo "$listeners"
      else
        echo "포트 $PORT 를 리스닝 중인 프로세스가 없습니다(서비스 중지 상태)."
      fi
    fi
  fi
fi
echo "로그: $LOG_DIR/"
EOS_STATUS_SH
  chmod 0755 "$dir/status.sh" || die "실행 스크립트 권한 설정에 실패했습니다: $dir/status.sh"
}

render_unit() {
  # @INSTALL_DIR@ 자리표시자를 실제 설치 폴더로 바꿉니다(공백 경로 포함).
  local esc
  esc="$(printf '%s' "$INSTALL_DIR" | sed -e 's/\\/\\\\/g' -e 's/[&|]/\\&/g')"
  # EnvironmentFile은 따옴표를 지원하지 않아(경로가 상대 경로로 무시됨)
  # 공백을 \x20으로 이스케이프합니다.
  sed "s|@INSTALL_DIR@|$esc|g" | sed '/^EnvironmentFile=/ s/ /\\x20/g'
}
write_unit() {
  # $1=유닛 이름. 설치 폴더/systemd/ 에 사본을 만듭니다.
  local unit="$1" dest="$UNIT_DIR/$1"
  if [ -f "$ROOT/deploy/systemd/$unit" ]; then
    render_unit < "$ROOT/deploy/systemd/$unit" > "$dest.tmp" \
      || die "systemd 유닛 생성에 실패했습니다: $dest"
    install_file 0644 "$dest.tmp" "$dest"
    rm -f "$dest.tmp"
    return 0
  fi
  case "$unit" in
    sunset-linux-manager-server.service)
      render_unit > "$dest" <<'UNIT_SERVER'
[Unit]
# 이 파일은 템플릿입니다. 설치 스크립트가 @INSTALL_DIR@를
# 실제 설치 폴더(스크립트 실행 경로)로 바꿔 등록합니다.
Description=SUNSET Linux Manager console+API (non-privileged)
Documentation=https://github.com/devsunset/sunset-linux-manager
After=network-online.target sunset-linux-manager-agent.service
Wants=network-online.target sunset-linux-manager-agent.service

[Service]
Type=simple
# 콘솔+API는 전용 비특권 계정으로만 돕니다. root로 바꾸지 마세요.
# 바이너리 자체도 root 실행을 거부합니다.
User=sunset-manager
Group=sunset-manager
# server.env는 0600(root 전용)입니다. systemd가 root로 읽어 주입하므로
# 비특권 계정으로 실행해도 동작하고, 비밀값이 계정에 노출되지 않습니다.
EnvironmentFile=@INSTALL_DIR@/config/server.env
WorkingDirectory=@INSTALL_DIR@
ExecStart="@INSTALL_DIR@/sunset-linux-manager" serve --config "@INSTALL_DIR@/config.xml"
Restart=on-failure
RestartSec=3
UMask=0027
LimitNOFILE=8192
# 하드닝: 상태 디렉터리만 쓰기 허용, 나머지는 읽기 전용입니다.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths="@INSTALL_DIR@/data/server" "@INSTALL_DIR@/run" "@INSTALL_DIR@/logs"
# 설치 폴더가 홈 아래일 수 있어 ProtectHome은 켜지 않습니다.
ProtectHome=false
PrivateTmp=true
PrivateDevices=true
ProtectHostname=true
ProtectClock=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=
SystemCallArchitectures=native
LockPersonality=true
MemoryMax=1G
CPUQuota=200%
TasksMax=512

[Install]
WantedBy=multi-user.target
UNIT_SERVER
      ;;
    sunset-linux-manager-agent.service)
      render_unit > "$dest" <<'UNIT_AGENT'
[Unit]
# 이 파일은 템플릿입니다. 설치 스크립트가 @INSTALL_DIR@를
# 실제 설치 폴더(스크립트 실행 경로)로 바꿔 등록합니다.
Description=SUNSET Linux Manager privileged agent (allowlist only)
Documentation=https://github.com/devsunset/sunset-linux-manager
After=network.target

[Service]
Type=simple
# 에이전트만 root로 돕니다. 콘솔+API는 절대 root로 돌리지 마세요.
User=root
Group=sunset-manager
# agent.env는 root 전용(0600)입니다. 토큰을 서버 외에 노출하지 마세요.
EnvironmentFile=@INSTALL_DIR@/config/agent.env
WorkingDirectory=@INSTALL_DIR@
ExecStart="@INSTALL_DIR@/sunset-linux-manager" agent --config "@INSTALL_DIR@/config.xml"
Restart=on-failure
RestartSec=3
UMask=0007
LimitNOFILE=8192
# 하드닝: 계정 파일과 홈 디렉터리는 써야 하므로 그 범위만 엽니다.
# /etc 전체를 여는 이유: useradd/usermod/chpasswd가 임시 파일을 만들고
# rename으로 교체하므로, 파일 단위 bind mount만으로는 동작하지 않습니다.
# 대신 에이전트와 무관한 민감 경로는 InaccessiblePaths로 다시 닫습니다.
# NoNewPrivileges는 켜지 않습니다. 터미널 세션이 본인 계정으로 강등한 뒤
# sudo 같은 setuid 명령을 쓸 수 있어야 하기 때문입니다.
ProtectSystem=strict
ReadWritePaths=/etc /home "@INSTALL_DIR@/data/agent" "@INSTALL_DIR@/run" "@INSTALL_DIR@/logs"
# '-' 접두사: 없는 경로는 무시합니다(없으면 226/NAMESPACE로 기동 실패).
InaccessiblePaths=-/etc/ssh -/etc/sudoers -/etc/sudoers.d -/etc/cron.d -/etc/cron.daily -/etc/cron.hourly -/etc/cron.weekly -/etc/cron.monthly -/etc/systemd/system
ProtectHome=false
PrivateTmp=true
ProtectHostname=true
ProtectClock=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=false
LockPersonality=true
MemoryMax=512M
CPUQuota=100%
TasksMax=256

[Install]
WantedBy=multi-user.target
UNIT_AGENT
      ;;
    *) die "알 수 없는 유닛입니다: $unit" ;;
  esac
  chmod 0644 "$dest" || die "systemd 유닛 권한 설정에 실패했습니다: $dest"
}

# --- 바이너리 확보: 다운로드(기본) / 소스 빌드(--from-source) / 재사용 -----------
obtain_binary() {
  if [ "$SKIP_BUILD" -eq 1 ]; then
    [ -x "$INSTALL_DIR/sunset-linux-manager" ] \
      || die "--skip-build 인데 $INSTALL_DIR/sunset-linux-manager 가 없습니다."
    log "기존 바이너리를 재사용합니다: $("$INSTALL_DIR/sunset-linux-manager" version 2>/dev/null || echo '버전 확인 불가')"
    return 0
  fi
  if [ "$FROM_SOURCE" -eq 1 ]; then
    local src="$REPO"
    if [ -z "$src" ]; then
      # 단독 실행: 소스를 내려받아 빌드합니다(빌드 스크립트 사용).
      command -v git >/dev/null 2>&1 \
        || die "소스 빌드 설치에는 git이 필요합니다. git을 설치하거나, 옵션 없이 실행해 릴리스 바이너리를 내려받으세요."
      src="$INSTALL_DIR/.source"
      if [ -d "$src/.git" ]; then
        log "소스를 갱신합니다: $src"
        git -C "$src" pull --ff-only || die "소스 갱신에 실패했습니다: $src"
      else
        log "소스를 내려받습니다: $SOURCE_REPO_URL"
        git clone --depth 1 "$SOURCE_REPO_URL" "$src" \
          || die "소스 다운로드에 실패했습니다. 네트워크를 확인하거나, 옵션 없이 실행해 릴리스 바이너리를 내려받으세요."
      fi
    fi
    log "빌드 스크립트로 소스를 빌드합니다: $src/scripts/build.sh"
    bash "$src/scripts/build.sh" \
      || die "소스 빌드에 실패했습니다. Go와 Node.js가 설치돼 있는지 확인하세요. 빌드 없이 설치하려면 옵션 없이 실행하세요."
    install_file 0755 "$src/dist/sunset-linux-manager" "$INSTALL_DIR/sunset-linux-manager"
    if [ -f "$src/dist/SHA256SUMS" ]; then
      install_file 0644 "$src/dist/SHA256SUMS" "$INSTALL_DIR/SHA256SUMS"
    fi
    log "빌드한 바이너리를 설치 폴더에 뒀습니다: $INSTALL_DIR/sunset-linux-manager"
    return 0
  fi
  log "미리 빌드된 릴리스 바이너리를 설치 폴더에 내려받습니다(체크섬 검증 포함)..."
  download_release_binary "$INSTALL_DIR"
  log "다운로드 완료: $DOWNLOADED_BINARY"
}

# --- 설정 생성 (기존 비밀값·데이터 보존) ------------------------------------------
# $1=agent 모드 (mock|host)
ensure_config() {
  local agent_mode="$1"
  local config_dir="$INSTALL_DIR/config"
  local server_env="$config_dir/server.env"
  local agent_env="$config_dir/agent.env"
  mkdir -p "$config_dir" "$INSTALL_DIR/data/server/files" \
    "$INSTALL_DIR/data/agent" "$INSTALL_DIR/run" "$INSTALL_DIR/logs" \
    || die "설치 폴더를 만들 수 없습니다: $INSTALL_DIR (쓰기 권한을 확인하세요.)"
  touch "$server_env" "$agent_env" \
    || die "설정 파일을 만들 수 없습니다: $config_dir (쓰기 권한을 확인하세요.)"

  local token admin_pw
  token="$(read_env_key "$agent_env" AGENT_TOKEN)"
  [ -n "$token" ] || token="$(read_env_key "$server_env" AGENT_TOKEN)"
  if [ "${#token}" -lt 16 ]; then
    token="$(random_secret 32)"
    log "에이전트 토큰을 새로 생성했습니다."
  fi
  admin_pw="$(read_env_key "$server_env" ADMIN_PASSWORD)"
  if [ -z "$admin_pw" ]; then
    NEW_ADMIN_PASSWORD="$(random_secret 12)"
    admin_pw="$NEW_ADMIN_PASSWORD"
    log "초기 관리자 비밀번호를 무작위로 생성했습니다."
  fi

  # config.xml 생성(없을 때만). 이미 있으면 보존하고, 설치 옵션으로
  # 명시한 값만 바꿉니다. 옛 환경 파일의 비밀이 아닌 값은 이어받되
  # 옛 기본 포트 3300은 새 기본 8282로 바뀝니다.
  local init_args=(config init --config "$INSTALL_DIR/config.xml" --agent-mode "$agent_mode"
    --import-env "$server_env" --import-env "$agent_env")
  [ -n "$PORT" ] && init_args+=(--port "$PORT")
  [ "$DEMO" -eq 1 ] && init_args+=(--demo)
  "$INSTALL_DIR/sunset-linux-manager" "${init_args[@]}" >/dev/null \
    || die "config.xml을 만들거나 검사하지 못했습니다: $INSTALL_DIR/config.xml (바이너리가 최신인지, 기존 config.xml 항목이 올바른지 확인하세요.)"
  config_set agent.mode "$agent_mode"
  if [ -n "$PORT" ]; then
    config_set server.port "$PORT"
  fi
  if [ "$DEMO" -eq 1 ]; then
    config_set server.seedDemo true
    config_set server.demoMode true
    config_set server.host 127.0.0.1
    warn "데모 모드입니다. 데모 계정이 생기며 loopback(127.0.0.1)으로만 열립니다."
  elif [ "$agent_mode" = "host" ]; then
    # 호스트 설치에서는 데모 계정을 만들지 않습니다.
    config_set server.seedDemo false
    config_set server.demoMode false
  fi
  chmod 0644 "$INSTALL_DIR/config.xml" || die "config.xml 권한 설정에 실패했습니다: $INSTALL_DIR/config.xml"
  log "설정 파일: $INSTALL_DIR/config.xml (포트 $(resolve_port))"

  # 비밀 파일에는 비밀값만 남깁니다. 나머지 설정은 config.xml이 기준입니다.
  local secret_key
  secret_key="$(read_env_key "$server_env" SECRET_ENCRYPTION_KEY)"
  : > "$server_env" || die "비밀 파일을 만들 수 없습니다: $server_env"
  : > "$agent_env" || die "비밀 파일을 만들 수 없습니다: $agent_env"
  set_env_key "$server_env" ADMIN_PASSWORD "$admin_pw"
  set_env_key "$server_env" AGENT_TOKEN "$token"
  [ -n "$secret_key" ] && set_env_key "$server_env" SECRET_ENCRYPTION_KEY "$secret_key"
  set_env_key "$agent_env" AGENT_TOKEN "$token"
  chmod 600 "$server_env" "$agent_env" || die "비밀 파일 권한(0600) 설정에 실패했습니다: $config_dir"
}

print_banner() {
  local port admin_user seed host
  port="$(resolve_port)"
  host="$(config_get server.host)"
  host="${host:-0.0.0.0}"
  admin_user="$(config_get server.adminUsername)"
  admin_user="${admin_user:-admin}"
  seed="$(config_get server.seedDemo)"
  echo ""
  echo "============================================================"
  echo " SUNSET Linux Manager 설치 완료 ($1)"
  echo " 설치 폴더: $INSTALL_DIR"
  case "$host" in
    0.0.0.0|"")
      echo " 접속:     http://<이 서버 IP 또는 도메인>:$port (서버 안에서는 http://127.0.0.1:$port)"
      echo " 주의:     외부에 열린 상태입니다. 방화벽에서 접속 허용 IP를 제한하세요." ;;
    127.0.0.1|localhost|::1)
      echo " 접속:     http://127.0.0.1:$port (loopback 전용, 외부 접속 불가)"
      echo "           외부 접속이 필요하면 config.xml의 <host>를 0.0.0.0으로 바꾸고 ./restart.sh 하세요." ;;
    *) echo " 접속:     http://$host:$port" ;;
  esac
  if [ -n "$NEW_ADMIN_PASSWORD" ]; then
    echo " 관리자:   $admin_user / $NEW_ADMIN_PASSWORD"
    echo " 이 비밀번호는 지금 한 번만 표시됩니다. 로그인 후 즉시 변경하세요."
  else
    echo " 관리자:   $admin_user (비밀번호는 기존 값 유지)"
  fi
  if [ "$seed" = "true" ]; then
    echo " 데모 계정: operator / operator1234! , viewer / viewer1234!"
    echo " 데모 모드입니다. loopback으로만 열리며 실제 호스트 계정은"
    echo " 건드리지 않습니다. 운영 전환 시 --reset 후 데모 없이 설치하세요."
  else
    echo " 데모 계정은 만들지 않았습니다."
  fi
  echo " 설정:     $INSTALL_DIR/config.xml (고친 뒤 ./restart.sh)"
  echo " 시작/종료: ./start.sh , ./stop.sh (restart.sh/status.sh도 있음)"
  echo " 로그:     $INSTALL_DIR/logs/"
  echo "============================================================"
}

confirm_reset() {
  if [ "$ASSUME_YES" -ne 1 ]; then
    printf "설치 폴더(%s)의 설정·데이터·로그를 모두 지우고 새로 설치합니다. 계속하시겠습니까? [y/N] " "$INSTALL_DIR"
    read -r answer
    case "$answer" in y|Y|yes|YES) ;; *) log "취소했습니다."; exit 0 ;; esac
  fi
}

do_reset() {
  confirm_reset
  if [ -x "$INSTALL_DIR/stop.sh" ]; then
    "$INSTALL_DIR/stop.sh" >/dev/null 2>&1 || true
  fi
  rm -rf "$INSTALL_DIR/config" "$INSTALL_DIR/data" \
    "$INSTALL_DIR/logs" "$INSTALL_DIR/run"
  rm -f "$INSTALL_DIR/config.xml"
  log "설정·데이터·로그를 지웠습니다(바이너리는 유지)."
}

# --- 로컬 실행 (가상 계정 mock, 현재 계정) ---------------------------------------
run_local() {
  [ "$(uname -s)" = "Linux" ] \
    || die "로컬 실행은 리눅스 전용입니다. Windows 체험은 install.bat(Podman)을 쓰세요."
  if [ "$(id -u)" -eq 0 ]; then
    # sudo로 로컬 설치를 실행하면 설치 폴더가 root 소유가 돼 이후 일반
    # 계정으로 시작할 수 없습니다. 소유권을 원래 사용자로 되돌리고 그
    # 계정으로 다시 실행합니다.
    if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
      chown -R "$SUDO_USER:$(id -gn "$SUDO_USER")" "$INSTALL_DIR" 2>/dev/null || true
      log "로컬 설치는 일반 계정으로 합니다. $SUDO_USER 계정으로 다시 실행합니다."
      local reexec_args=(--local --install-dir "$INSTALL_DIR")
      [ "$DEMO" -eq 1 ] && reexec_args+=(--demo)
      [ "$RESET" -eq 1 ] && reexec_args+=(--reset)
      [ "$ASSUME_YES" -eq 1 ] && reexec_args+=(--yes)
      [ "$FROM_SOURCE" -eq 1 ] && reexec_args+=(--from-source)
      [ "$SKIP_BUILD" -eq 1 ] && reexec_args+=(--skip-build)
      [ -n "$VERSION" ] && reexec_args+=(--version "$VERSION")
      [ -n "$PORT" ] && reexec_args+=(--port "$PORT")
      exec sudo -u "$SUDO_USER" env \
        SLM_RELEASE_BASE_URL="$RELEASE_BASE_URL" \
        SLM_SOURCE_REPO_URL="$SOURCE_REPO_URL" \
        bash "$0" "${reexec_args[@]}"
    fi
    die "로컬 실행은 root로 하지 않습니다(서버/가상 에이전트가 root 실행을 거부합니다). 일반 계정으로 실행하거나 --host 로 설치하세요."
  fi
  if [ ! -w "$INSTALL_DIR" ] \
     || { [ -d "$INSTALL_DIR/config" ] && [ ! -w "$INSTALL_DIR/config" ]; } \
     || { [ -d "$INSTALL_DIR/data" ] && [ ! -w "$INSTALL_DIR/data" ]; } \
     || { [ -d "$INSTALL_DIR/run" ] && [ ! -w "$INSTALL_DIR/run" ]; } \
     || { [ -d "$INSTALL_DIR/logs" ] && [ ! -w "$INSTALL_DIR/logs" ]; }; then
    log "설치 폴더 소유권이 잘못돼 있어 자동으로 복구합니다: $INSTALL_DIR"
    sudo chown -R "$(id -un):$(id -gn)" "$INSTALL_DIR" \
      || die "설치 폴더 소유권 복구에 실패했습니다: $INSTALL_DIR"
    [ -w "$INSTALL_DIR" ] \
      || die "설치 폴더에 여전히 쓸 수 없습니다: $INSTALL_DIR"
    log "소유권을 $(id -un) 계정으로 되돌렸습니다."
  fi
  if [ "$STOP" -eq 1 ]; then
    [ -x "$INSTALL_DIR/stop.sh" ] && "$INSTALL_DIR/stop.sh" || log "실행 중인 프로세스가 없습니다."
    return 0
  fi
  [ "$RESET" -eq 1 ] && do_reset
  obtain_binary
  ensure_config mock
  generate_control_scripts "$INSTALL_DIR" local
  log "실행/종료 스크립트를 만들었습니다: $INSTALL_DIR/{start,stop,restart,status}.sh"
  "$INSTALL_DIR/start.sh" || die "기동에 실패했습니다. 위 진단 출력을 확인하세요."
  print_banner "로컬 실행, 가상 계정 mock"
  echo " 실제 호스트 계정 관리는 sudo ./install.sh --host 로 설치하세요."
}

# --- 호스트 설치 (systemd 등록, 실제 계정 관리) ----------------------------------
UNIT_DIR=""
ROOT=""
run_host() {
  [ "$(uname -s)" = "Linux" ] || die "호스트 설치는 리눅스 전용입니다."
  [ -d /run/systemd/system ] \
    || die "systemd가 실행 중이 아닙니다. --local 로 로컬 실행하세요."
  [ "$DEMO" -eq 0 ] \
    || die "데모 계정은 호스트 설치에 만들지 않습니다. 체험은 --demo --local 로 하세요."
  if [ "$STOP" -eq 1 ]; then
    if [ "$(id -u)" -eq 0 ]; then
      systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
    else
      sudo systemctl stop sunset-linux-manager-server.service sunset-linux-manager-agent.service
    fi
    log "호스트 서비스를 중지했습니다."
    return 0
  fi
  [ "$RESET" -eq 1 ] && do_reset

  # 저장소 체크아웃이면 scripts/host-install.sh에 위임합니다(같은 규칙).
  if [ -n "$REPO" ] && [ -f "$REPO/scripts/host-install.sh" ]; then
    if [ "$(id -u)" -eq 0 ]; then
      if [ "$SKIP_BUILD" -eq 1 ]; then
        obtain_binary
        bash "$REPO/scripts/host-install.sh" --install-dir "$INSTALL_DIR" \
          --binary "$INSTALL_DIR/sunset-linux-manager" ${PORT:+--port "$PORT"}
      elif [ "$FROM_SOURCE" -eq 1 ]; then
        bash "$REPO/scripts/host-install.sh" --install-dir "$INSTALL_DIR" \
          --from-source ${PORT:+--port "$PORT"}
      elif [ -n "$VERSION" ]; then
        bash "$REPO/scripts/host-install.sh" --install-dir "$INSTALL_DIR" \
          --version "$VERSION" ${PORT:+--port "$PORT"}
      else
        bash "$REPO/scripts/host-install.sh" --install-dir "$INSTALL_DIR" \
          ${PORT:+--port "$PORT"}
      fi
    else
      obtain_binary
      log "호스트에 설치합니다(sudo)..."
      sudo bash "$REPO/scripts/host-install.sh" --install-dir "$INSTALL_DIR" \
        --binary "$INSTALL_DIR/sunset-linux-manager" ${PORT:+--port "$PORT"}
    fi
    return 0
  fi

  # 단독 실행: 이 스크립트만으로 호스트 설치까지 합니다.
  if [ "$(id -u)" -ne 0 ]; then
    obtain_binary
    log "호스트 설치를 위해 sudo로 다시 실행합니다..."
    exec sudo SLM_INSTALL_DIR="$INSTALL_DIR" \
      ${VERSION:+SLM_VERSION="$VERSION"} \
      bash "$0" --host --skip-build ${PORT:+--port "$PORT"}
  fi
  obtain_binary
  ensure_config host
  generate_control_scripts "$INSTALL_DIR" systemd

  getent group sunset-manager >/dev/null 2>&1 || groupadd --system sunset-manager \
    || die "전용 그룹 sunset-manager 생성에 실패했습니다."
  if ! id sunset-manager >/dev/null 2>&1; then
    local nologin="/usr/sbin/nologin"
    [ -x "$nologin" ] || nologin="/sbin/nologin"
    [ -x "$nologin" ] || nologin="/bin/false"
    useradd --system --gid sunset-manager \
      --home-dir "$INSTALL_DIR/data/server" --shell "$nologin" sunset-manager \
      || die "전용 계정 sunset-manager 생성에 실패했습니다."
    log "전용 계정 sunset-manager를 생성했습니다(로그인 불가)."
  fi
  chmod 0644 "$INSTALL_DIR/config.xml" || die "config.xml 권한 설정에 실패했습니다: $INSTALL_DIR/config.xml"

  UNIT_DIR="$INSTALL_DIR/systemd"
  mkdir -p "$UNIT_DIR" || die "systemd 유닛 폴더를 만들 수 없습니다: $UNIT_DIR"
  write_unit sunset-linux-manager-agent.service
  write_unit sunset-linux-manager-server.service
  install_file 0644 "$UNIT_DIR/sunset-linux-manager-agent.service" \
    /etc/systemd/system/sunset-linux-manager-agent.service
  install_file 0644 "$UNIT_DIR/sunset-linux-manager-server.service" \
    /etc/systemd/system/sunset-linux-manager-server.service
  systemctl daemon-reload || die "systemctl daemon-reload에 실패했습니다."
  systemctl enable sunset-linux-manager-agent.service \
    sunset-linux-manager-server.service >/dev/null \
    || die "systemd 서비스 활성화(enable)에 실패했습니다."
  # sudo 설치 후에도 폴더 소유권이 원래 사용자에게 돌아가고 서비스
  # 계정이 접근할 수 있게 보장합니다(기존 잘못된 설치도 자동 복구).
  fix_host_ownership
  local port healthy=0
  port="$(resolve_port)"
  if ! systemctl is-active --quiet sunset-linux-manager-server.service 2>/dev/null \
     && ! check_port_available "$port"; then
    diagnose_failure "$port" "포트 $port 점유로 기동할 수 없습니다"
    die "포트 $port 를 다른 프로세스가 사용 중이라 기동하지 못했습니다. 위 진단을 확인하세요."
  fi
  if ! systemctl restart sunset-linux-manager-agent.service; then
    diagnose_failure "$port" "에이전트 서비스 기동 실패"
    die "에이전트 서비스 기동에 실패했습니다. 위 진단을 확인하세요."
  fi
  if ! systemctl restart sunset-linux-manager-server.service; then
    diagnose_failure "$port" "서버 서비스 기동 실패"
    die "서버 서비스 기동에 실패했습니다. 위 진단을 확인하세요."
  fi
  log "헬스 체크를 기다립니다: http://127.0.0.1:$port/api/health"
  for _ in $(seq 1 30); do
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && { healthy=1; break; }
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O /dev/null "http://127.0.0.1:$port/api/health" 2>/dev/null && { healthy=1; break; }
    else
      warn "curl/wget이 없어 헬스 체크를 건너뜁니다."
      healthy=1; break
    fi
    sleep 2
  done
  if [ "$healthy" -ne 1 ]; then
    diagnose_failure "$port" "헬스 체크 실패 (http://127.0.0.1:$port/api/health)"
    die "헬스 체크에 실패했습니다. 위 진단의 원인 로그를 확인하세요."
  fi
  # 서버만 뜨고 에이전트가 죽은 상태를 성공으로 보고하지 않습니다.
  local socket_path
  socket_path="$(config_get agent.socketPath)"
  socket_path="${socket_path:-$INSTALL_DIR/run/agent.sock}"
  if [ ! -S "$socket_path" ]; then
    diagnose_failure "$port" "에이전트 소켓 없음: $socket_path"
    die "서버는 떴지만 에이전트가 기동하지 못했습니다. 위 진단을 확인하세요."
  fi
  log "헬스 체크 통과 (에이전트 소켓 확인)."
  print_banner "호스트 설치, 실제 계정 관리"
}

# --- Podman 보조 경로 (저장소 체크아웃에서만) --------------------------------------
run_podman() {
  [ -n "$REPO" ] && [ -f "$REPO/deploy/podman/compose.yaml" ] \
    || die "Podman 경로는 저장소 체크아웃이 필요합니다. 단독 설치는 옵션 없이 실행하세요(다운로드 설치), Windows 체험은 install.bat을 쓰세요."
  command -v podman >/dev/null 2>&1 \
    || die "Podman이 없습니다. https://podman.io/docs/installation 에서 설치한 뒤 다시 실행하세요."
  local compose=()
  if podman compose version >/dev/null 2>&1; then
    compose=(podman compose)
  elif command -v podman-compose >/dev/null 2>&1; then
    compose=(podman-compose)
  else
    die "compose 제공자가 없습니다. Podman 4.7 이상 또는 podman-compose를 설치하세요."
  fi
  local env_file="$REPO/.env"
  if [ "$STOP" -eq 1 ]; then
    [ -f "$env_file" ] || { log "실행 중인 Podman 스택이 없습니다."; return 0; }
    "${compose[@]}" -f "$REPO/deploy/podman/compose.yaml" --env-file "$env_file" down
    log "Podman 스택을 중지했습니다(데이터 볼륨은 유지)."
    return 0
  fi
  if [ ! -f "$env_file" ]; then
    NEW_ADMIN_PASSWORD="$(random_secret 12)"
    umask 077
    cat > "$env_file" <<EOF
COMPOSE_PROJECT_NAME=sunset-linux-manager
CONSOLE_PORT=$(resolve_port)
SERVER_PORT=$(resolve_port)
BIND_HOST=127.0.0.1
AGENT_MODE=mock
AGENT_TOKEN=$(random_secret 32)
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$NEW_ADMIN_PASSWORD
SEED_DEMO=$DEMO
DEMO_MODE=$DEMO
SESSION_HOURS=12
EOF
    chmod 600 "$env_file" || die ".env 권한(0600) 설정에 실패했습니다: $env_file"
  else
    set_env_key "$env_file" SEED_DEMO "$DEMO"
    set_env_key "$env_file" DEMO_MODE "$DEMO"
    [ "$DEMO" -eq 1 ] && set_env_key "$env_file" BIND_HOST 127.0.0.1
  fi
  log "Podman 스택을 기동합니다(보조 경로, 가상 계정 mock)..."
  "${compose[@]}" -f "$REPO/deploy/podman/compose.yaml" --env-file "$env_file" up -d --build \
    || die "Podman 스택 기동에 실패했습니다. podman compose logs 로 확인하세요."
  echo "접속: http://localhost:$(resolve_port) (관리자 비밀번호는 .env 또는 완료 안내 참고)"
  [ -n "$NEW_ADMIN_PASSWORD" ] && echo "관리자: admin / $NEW_ADMIN_PASSWORD (지금 한 번만 표시됩니다)"
}

# --- 모드 결정 ---------------------------------------------------------------------
if [ -z "$MODE" ]; then
  if [ "$DEMO" -eq 1 ]; then
    MODE="local"
  elif [ "$(uname -s)" = "Linux" ] && [ -d /run/systemd/system ]; then
    MODE="host"
  elif [ "$(uname -s)" = "Linux" ]; then
    MODE="local"
  else
    die "이 환경에서는 자동 설치를 지원하지 않습니다. 리눅스에서 실행하거나 Windows install.bat(Podman 체험)을 쓰세요."
  fi
  log "실행 모드: $MODE (바꾸려면 --host/--local/--podman)"
fi
log "설치 폴더: $INSTALL_DIR"

case "$MODE" in
  host) run_host ;;
  local) run_local ;;
  podman) run_podman ;;
esac
