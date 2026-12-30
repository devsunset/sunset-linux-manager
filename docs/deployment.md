# 배포 안내

기본 설치는 **리눅스 호스트에 Go 단일 바이너리를 직접 설치**하는
방식입니다. Podman/Quadlet/Kubernetes는 Windows/macOS 체험과 평가를
위한 보조 경로입니다.

## 모드 구분 (먼저 읽으세요)

| 구분 | 데모 계정 | 바인딩 | 용도 |
|---|---|---|---|
| 호스트 설치 (`./full-setup.sh` 또는 `sudo scripts/install.sh`) | 없음 (`SEED_DEMO=0` 고정) | loopback 전용 | 실제 리눅스 계정 관리 (기본) |
| 로컬 실행 (`./full-setup.sh --local`) | 없음 (기본) | loopback 전용 | 가상 계정(mock) 평가 |
| 데모 (`./full-setup.sh --demo`) | 있음 (명시적 opt-in) | loopback 강제 | 기능 체험 전용 |
| Podman (`./full-setup.sh --podman`, Windows `full-setup.bat`) | 없음 (기본) | loopback 전용 | Windows/macOS 체험·평가 (보조) |
| Kubernetes | 없음 (`SEED_DEMO=0` 명시) | ClusterIP | 클러스터 내 평가 (보조) |

공통 원칙:

- **기본 비밀번호·기본 에이전트 토큰은 없습니다.** 설치 스크립트가
  CSPRNG로 무작위 생성하고, 관리자 비밀번호는 완료 안내에서 한 번만
  표시합니다. 운영 모드에서 비밀값을 주입하지 않으면 기동이 거부됩니다.
- 데모 계정 비밀번호는 알려진 값입니다. 그래서 데모 모드는
  loopback 바인딩에서만 허용하고, 서버와 설치 스크립트가 이를 강제합니다.
- 외부 공개는 앞단 TLS 리버스 프록시가 전제입니다. 3300 포트를
  평문 HTTP로 외부에 직접 여는 구성은 지원하지 않습니다.

## 1. 설치 (스크립트 두 개, 역할 구분)

| 스크립트 | 역할 | 필요한 것 |
|---|---|---|
| **설치 스크립트** `full-setup.sh` | 파일 하나만 내려받아 실행하면 바이너리를 다운로드해 실행 폴더에 구동 환경을 갖추고 기동 | 없음 (curl/wget만) |
| **빌드 스크립트** `scripts/build.sh` | 소스에서 바이너리 파일만 생성. 설치·기동은 하지 않음 | Go + Node.js |

설치 위치는 **스크립트를 실행한 폴더**입니다. `/usr` 쪽에 복사하지
않습니다. 폴더 하나로 관리·이동·삭제가 되게 전부 그 아래 모입니다.

```
<설치 폴더>/
  sunset-linux-manager        바이너리 (0755)
  SHA256SUMS                  체크섬
  config/{server,agent}.env   설정·비밀값 (0600)
  config/install-mode         systemd|local
  data/server/                DB·파일
  data/agent/                 에이전트 상태
  logs/                       로그
  run/agent.sock, *.pid       소켓·PID 파일
  systemd/*.service           유닛 사본 (등록본은 /etc/systemd/system)
  start.sh stop.sh restart.sh status.sh
```

### 방법 1. 설치 스크립트 하나로 설치 (기본, 권장)

저장소 전체를 클론할 필요가 없습니다.

```bash
mkdir sunset-linux-manager && cd sunset-linux-manager
curl -fsSL https://raw.githubusercontent.com/devsunset/sunset-linux-manager/main/full-setup.sh -o full-setup.sh
bash full-setup.sh                  # 최신 릴리스 다운로드 설치+기동
bash full-setup.sh --version v1.0.0 # 특정 버전 고정 설치
./start.sh    # 시작 (systemd 모드에서는 systemctl 위임)
./stop.sh     # 종료
./restart.sh  # 재시작
./status.sh   # 상태
```

아키텍처(amd64/arm64)를 자동 감지해 GitHub Release 자산
(`sunset-linux-manager-<버전>-linux-<arch>`)과 `SHA256SUMS`를
내려받고, 체크섬이 일치할 때만 설치합니다. 불일치하면 거부합니다.
Linux+systemd 환경에서는 호스트 설치(실제 계정 관리)로 등록되고,
systemd가 없으면 로컬 실행(가상 계정 mock)합니다. 경로에 공백이
있어도 동작합니다. 재실행해도 기존 바이너리·설정·데이터를 보존합니다.

릴리스 자산은 태그(`v*`) 푸시 시 GitHub Actions 릴리스 워크플로가
테스트 통과 후 amd64/arm64 바이너리, 설치 스크립트, SHA256SUMS를
만들어 올립니다. 네트워크가 막혀 다운로드에 실패하면 스크립트가
그 사실을 명확히 알리고 소스 빌드 설치를 안내합니다. 미러를 쓰려면
`SLM_RELEASE_BASE_URL`/`SLM_RELEASE_API_URL` 환경변수로 주소를
바꿀 수 있습니다.

단계별로 하려면(저장소 체크아웃 기준):

```bash
scripts/install.sh --download-only  # 실행 폴더에 다운로드+체크섬 검증만
sudo scripts/install.sh             # 최신 릴리스 다운로드 호스트 설치
sudo scripts/install.sh --version v1.0.0   # 버전 고정
sudo scripts/install.sh --binary ./sunset-linux-manager  # 받은 바이너리 설치
sudo scripts/install.sh --port 3300        # 포트 지정
sudo scripts/install.sh --install-dir /srv/slm  # 설치 폴더 지정
```

### 방법 2. 소스에서 빌드해 설치

Go와 Node.js가 필요합니다. 설치 위치 규칙은 같습니다.

```bash
bash full-setup.sh --from-source    # 소스 빌드 후 설치+기동
                                    # (체크아웃이 없으면 소스를 내려받아 빌드)
# 바이너리만 만들려면 (설치·기동 없음):
scripts/build.sh                    # dist/ 에 바이너리+SHA256SUMS 생성
scripts/build.sh --arch all         # amd64/arm64 동시 빌드
sudo scripts/install.sh --from-source   # 빌드+호스트 설치를 한 번에
```

호스트 설치 스크립트가 하는 일:

- 바이너리를 설치 폴더에 둠 (이전 버전은 `.bak`으로 백업,
  아키텍처 불일치 시 중단)
- 전용 그룹/계정 `sunset-manager` 생성(시스템 계정, 로그인 불가)
- 설치 폴더 아래 디렉터리와 권한 설정 (`config/` 0750,
  환경 파일 0600, `data/server`는 sunset-manager 소유 등)
- 에이전트 토큰·초기 관리자 비밀번호 무작위 생성(기존 값 보존),
  `SEED_DEMO=0`·`DEMO_MODE=0`·`AGENT_MODE=host` 고정,
  수동으로 고친 환경 값 보존(빠진 키만 보완)
- systemd 유닛 2개를 설치 폴더 경로로 렌더링해
  `/etc/systemd/system/`에 등록·활성화·재시작, 헬스 체크와 소켓 확인
  - `sunset-linux-manager-server.service`: 비특권 계정 + 하드닝
  - `sunset-linux-manager-agent.service`: root + 하드닝
    (계정 파일·홈만 쓰기 허용, ssh/sudoers/cron/systemd 경로는 차단)
- `start.sh`·`stop.sh`·`restart.sh`·`status.sh` 생성
  (systemd 모드에서는 systemctl에 위임)

서버는 기본 `127.0.0.1:3300`으로만 열립니다. 접속 후 완료 안내에
한 번만 표시된 관리자 비밀번호로 로그인하고 즉시 변경하세요.
외부 공개 시 nginx 등 앞단에서 TLS를 종료하고 3300 포트는 프록시에서만
닿게 하세요.

재실행은 멱등합니다. 기존 비밀값·데이터와 수동 설정은 보존되고,
새 바이너리와 설정이 반영되도록 서비스를 재시작한 뒤 헬스 체크까지
확인합니다. 업그레이드도 같은 절차입니다(최신 릴리스 다운로드 또는
새 바이너리 빌드 후 재실행). 문제가 생기면 설치 폴더의
`sunset-linux-manager.bak`으로 되돌리고 `./restart.sh`를 실행하세요.
설치 폴더를 옮기면 경로가 바뀌므로, 옮긴 뒤 설치 스크립트를 다시
실행해 유닛·설정 경로를 갱신하세요.

### 제거

```bash
sudo scripts/uninstall.sh            # 설치 폴더에서 실행, 서비스·바이너리만 제거
sudo scripts/uninstall.sh --purge    # 설정·데이터·전용 계정까지 제거 (확인 필요)
```

기본 제거는 되돌릴 수 있게 데이터와 설정(비밀값 포함)을 남깁니다.
다시 설치하면 기존 비밀값과 데이터로 이어서 동작합니다.
리눅스 사용자 홈 디렉터리는 어떤 경우에도 건드리지 않습니다.

## 2. 로컬 실행과 데모 (가상 계정 mock)

systemd 설치 없이 현재 계정으로 serve+agent(mock)를 띄웁니다.
실제 호스트 계정은 건드리지 않습니다.

```bash
bash full-setup.sh --local  # 데모 계정 없음
bash full-setup.sh --demo   # 데모 계정 포함 (loopback 강제)
./stop.sh                   # 종료
bash full-setup.sh --reset --local   # 설정·데이터 삭제 후 재설치
```

- 데이터·설정·로그는 설치 폴더 아래 `data/`·`config/`(환경 파일
  권한 600)·`logs/`에 보관됩니다. 기존 설정 값은 보존합니다.
- 데모 계정 `operator` / `operator1234!`, `viewer` / `viewer1234!`는
  `--demo`로 명시적으로 켠 경우에만 생기고 가상 리눅스 계정으로
  전체 기능을 체험할 수 있습니다. UI 상단에 데모 배지가 표시됩니다.
  운영 전환 시에는 `--reset` 후 데모 없이 설치하세요. 이미 데모 계정이
  생긴 DB에서 `SEED_DEMO`만 끄는 것으로는 계정이 사라지지 않습니다.
- 로컬 실행은 root로 하지 않습니다(서버와 가상 에이전트가 root 실행을
  거부합니다). 실제 관리는 호스트 설치를 쓰세요.

## 3. Podman 스택 (보조 경로)

같은 단일 바이너리 이미지를 serve/agent 두 역할로 실행합니다.
컨테이너 에이전트는 가상 계정(mock) 모드 전용이라 실제 호스트 계정은
관리할 수 없습니다. 그래서 기본 설치가 아니라 Windows/macOS 체험과
평가용 보조 경로로 유지합니다.

```bash
./full-setup.sh --podman            # 비밀값 생성부터 기동·헬스 체크까지 자동
./full-setup.sh --podman --demo     # 데모 계정 명시적 opt-in
./full-setup.sh --stop --podman
podman compose -f deploy/podman/compose.yaml up -d --build
  # 직접 실행 시 AGENT_TOKEN/ADMIN_PASSWORD를 반드시 주입해야 합니다.
```

- 이미지 빌드: `deploy/container/Containerfile` (콘솔 빌드 → Go 바이너리
  빌드 → Alpine 런타임, 비특권 사용자, 헬스체크)
- agent/server 데이터 볼륨 분리, 공유는 소켓 디렉터리뿐입니다.
  loopback 기본 바인딩, `cap_drop: ALL`, 읽기 전용 루트 파일시스템,
  리소스 제한이 적용됩니다.
- 포트·바인딩은 `.env`의 `CONSOLE_PORT`(기본 3300)와
  `BIND_HOST`(기본 127.0.0.1)로 바꾸고 다시 실행하면 반영됩니다.
  데모 모드에서는 loopback 외 바인딩이 거부됩니다.
- 프로젝트명은 체크아웃 경로 해시로 고유화됩니다. 다른 체크아웃의
  볼륨을 건드리거나 지우지 않습니다.

### Windows full-setup.bat

Windows에서는 리눅스 호스트 계정을 관리할 수 없으므로,
`full-setup.bat`은 Podman 스택으로 제품을 체험하는 전용 경로로
유지합니다. 실제 운영은 리눅스 서버에서 호스트 설치를 따르세요.
동작(비밀값 무작위 생성, loopback, 데모 opt-in)은 Podman 스택과 같습니다.

### Pod 콘솔 + 호스트 에이전트 조합 (Quadlet)

콘솔만 컨테이너로 돌리고 에이전트는 호스트 systemd 서비스로 두는
조합도 가능합니다. Quadlet 유닛은 `deploy/quadlet/`에 있습니다.
소켓 디렉터리 `<설치 폴더>/run`을 컨테이너 `/run/slm`에
마운트하고, 서버 환경 파일의 `AGENT_TOKEN`을 호스트 토큰과 같게
맞추세요. 기본 게시 포트는 `127.0.0.1:3300`입니다.

## 4. Kubernetes (보조 경로)

`deploy/kubernetes/` 매니페스트는 같은 이미지를 serve/agent 두
컨테이너로 띄우고 에이전트를 사이드카(데모 모드)로 붙이는 구성입니다.
실제 노드 계정 관리는 호스트 systemd 에이전트를 쓰세요.
데모 계정은 만들지 않으며(`SEED_DEMO=0` 명시), server/agent PVC가
분리되어 있고, `readOnlyRootFilesystem`·seccomp `RuntimeDefault`·
비특권 실행·리소스 제한이 적용됩니다. Service는 ClusterIP 전용이므로
외부 공개는 TLS Ingress를 앞단에 두세요.

```bash
kubectl apply -f deploy/kubernetes/namespace.yaml
kubectl -n sunset-linux-manager create secret generic slm-secrets \
  --from-literal=agent-token="<무작위 토큰>" \
  --from-literal=admin-password="<무작위 비밀번호>"
kubectl apply -k deploy/kubernetes/
```

관리자 비밀번호는 위 명령으로 생성한 값을 따로 보관하세요. 기본값은 없습니다.
이미지 태그는 운영에서 `latest`를 쓰지 말고 `kustomization.yaml`의
`images`로 릴리스 버전 또는 다이제스트를 고정하세요.

## 5. 환경 변수

호스트/로컬 설치에서는 설치 폴더의 `config/server.env`와
`config/agent.env`(모두 0600)에, Podman 실행에서는 `.env`에 기록됩니다.
값을 바꾼 뒤에는 서비스를 재시작하세요
(`sudo systemctl restart sunset-linux-manager-server sunset-linux-manager-agent`).

### serve

| 변수 | 기본값 | 설명 |
|---|---|---|
| SERVER_HOST | 127.0.0.1 | 바인딩 주소. 외부 공개 시 TLS 프록시 필수, 데모 모드는 loopback만 |
| SERVER_PORT | 3300 | 접속 포트 |
| DATA_DIR | <설치 폴더>/data/server | DB·상태 디렉터리 |
| FILES_ROOT | DATA_DIR/files | 파일 범위 루트 |
| AGENT_SOCKET | <설치 폴더>/run/agent.sock | 에이전트 Unix 소켓 |
| AGENT_TCP_URL | (없음) | 에이전트 TCP 연결(loopback http만 허용) |
| AGENT_TOKEN | (없음, 무작위 생성) | 서버-에이전트 공유 토큰. 운영 모드 미주입 시 기동 거부 |
| ADMIN_USERNAME | admin | 최초 관리자 아이디 |
| ADMIN_PASSWORD | (없음, 무작위 생성) | 최초 관리자 비밀번호. 운영 모드 미주입 시 기동 거부 |
| SEED_DEMO | 0 | 1일 때만 데모 계정 생성(loopback 전용) |
| DEMO_MODE | SEED_DEMO와 동일 | 데모 모드 표시·정책 |
| SESSION_HOURS | 12 | 세션 유지 시간 |
| COOKIE_SECURE | 0 | 세션 쿠키 Secure 강제 |
| TRUST_PROXY | 0 | 역방향 프록시(X-Forwarded-*) 신뢰 |
| MAX_UPLOAD_BYTES | 100MiB | 업로드 1건 상한 |
| UPLOAD_QUOTA_BYTES | 2GiB | 계정 파일 범위 쿼터(0=무제한) |
| UNZIP_MAX_BYTES | 1GiB | zip 해제 전개 상한 |
| AUDIT_RETENTION_DAYS | 365 | 감사 로그 보존 일수(0=영구) |
| SECRET_ENCRYPTION_KEY | (없음) | TOTP 비밀 암호화 키(base64 32바이트). 없으면 DB 파일 권한에 의존 |
| BCRYPT_ROUNDS | 10 | 비밀번호 해시 비용 |
| LOG_LEVEL | (기본) | silent면 로그 끔 |
| ALLOW_ROOT | (없음) | 1이면 serve root 실행 허용(개발용, 경고 출력) |

### agent

| 변수 | 기본값 | 설명 |
|---|---|---|
| AGENT_MODE | mock (호스트 설치: host) | mock(가상 계정) / host(실제 계정, root 필요) |
| AGENT_SOCKET | <설치 폴더>/run/agent.sock | Unix 소켓 경로(빈 값이면 소켓 없음) |
| AGENT_TCP_PORT | (없음) | loopback TCP 포트(소켓 대신/병행) |
| AGENT_TOKEN | (없음, 무작위 생성) | 서버-에이전트 공유 토큰. 필수, host 모드는 16자 이상 |
| AGENT_STATE_FILE | <설치 폴더>/data/agent/agent-state.json | mock 상태 파일 |
| AGENT_TERMINAL_CWD | (없음) | 터미널 시작 디렉터리 |
| AGENT_MAX_TERMINALS | (기본) | 동시 터미널 세션 상한 |
| AGENT_ALLOW_ROOT | (없음) | 1이면 mock 에이전트 root 실행 허용(개발용, 경고 출력) |

### 로컬/Podman 실행 전용 (.env)

| 변수 | 기본값 | 설명 |
|---|---|---|
| COMPOSE_PROJECT_NAME | (경로 해시로 생성) | 체크아웃별 볼륨·네트워크 분리 |
| BIND_HOST | 127.0.0.1 | 호스트 바인딩 주소. 외부 공개 시 TLS 프록시 필수 |
| CONSOLE_PORT | 3300 | 호스트 접속 포트(SERVER_PORT와 함께 기록) |

## 6. 백업

운영 백업 대상은 서버 데이터(SQLite DB, 파일)와 설정(비밀값 포함)입니다.

```bash
# 호스트 설치 (설치 폴더에서)
./stop.sh
tar -czf slm-backup.tar.gz config data
./start.sh
```

`config/`에는 토큰과 초기 관리자 비밀번호가 들어
있으므로 백업 파일은 암호화해 보관하세요. 에이전트 상태(`data/agent/`)는 mock 가상 계정 상태라 host 모드
백업 대상이 아닙니다. Podman 스택은 서버 볼륨을 백업하세요.

```bash
podman volume export <프로젝트명>-server-data -o slm-server-backup.tar
```

## 7. 단일 노드 한계

단일 호스트 전용입니다. 다중 호스트 관제·고가용성·분산 세션은 없습니다.
데이터는 SQLite(WAL) 단일 파일이며, 업로드/다운로드는 스트리밍이라
파일 크기와 무관하게 메모리 사용이 일정합니다.
