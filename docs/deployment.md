# 배포 안내

## 모드 구분 (먼저 읽으세요)

| 구분 | 데모 계정 | 바인딩 | 용도 |
|---|---|---|---|
| 기본 설치 (`./full-setup.sh`) | 없음 (`SEED_DEMO=0`) | loopback 전용 | 평가·운영 시작점 |
| 데모 (`./full-setup.sh --demo`) | 있음 (명시적 opt-in) | loopback 강제 | 기능 체험 전용 |
| 호스트 설치 (`install-agent.sh`) | 없음 (`SEED_DEMO=0` 고정) | loopback 전용 | 실제 리눅스 계정 관리 |
| Kubernetes | 없음 (`SEED_DEMO=0` 명시) | ClusterIP | 클러스터 내 평가 |

공통 원칙:

- **기본 비밀번호·기본 에이전트 토큰은 없습니다.** 설치 스크립트가
  CSPRNG로 무작위 생성하고, 관리자 비밀번호는 완료 안내에서 한 번만
  표시합니다. 직접 compose를 실행할 때는 `AGENT_TOKEN`/`ADMIN_PASSWORD`를
  주입하지 않으면 기동이 거부됩니다.
- 데모 계정 비밀번호는 알려진 값입니다. 그래서 데모 모드는
  loopback 바인딩에서만 허용하고, 설치 스크립트가 이를 강제합니다.
- 외부 공개는 앞단 TLS 리버스 프록시가 전제입니다. 3300 포트를
  평문 HTTP로 외부에 직접 여는 구성은 지원하지 않습니다.

## 1. 원클릭 설치 (권장 시작점)

```bash
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
./full-setup.sh        # Windows: full-setup.bat
```

- Podman 확인·설치 시도, 머신 시작, compose 탐색, `.env` 비밀값 생성,
  이미지 빌드, 기동, 헬스 체크까지 자동으로 진행하고 실패 시 한 번 자동 복구합니다.
- 접속: <http://localhost:3300>, 관리자 `admin` / 완료 안내에 한 번만
  표시되는 무작위 비밀번호 (이후에는 `.env`에서 확인)
- `.env`는 권한 600(Windows는 현재 사용자 ACL)으로 제한되고 git에 올라가지 않습니다.
- 프로젝트명은 체크아웃 경로 해시로 고유화됩니다. 다른 체크아웃의
  볼륨을 건드리거나 지우지 않습니다. 체크아웃을 옮기면 새 프로젝트로
  인식되어 기존 볼륨이 남습니다(자동 삭제되지 않음).
- 재실행은 멱등합니다. 기존 `.env` 값은 보존하고 빠진 키만 보완합니다.
- 초기화: `./full-setup.sh --reset` (확인 기본값은 취소, `--yes`로 생략 가능).
  볼륨 삭제에 실패하면 중단하고 `.env`를 지우지 않습니다.

### 데모 모드 (명시적 opt-in)

```bash
./full-setup.sh --demo   # Windows: full-setup.bat --demo
```

데모 계정 `operator` / `operator1234!`, `viewer` / `viewer1234!`가 생기고
가상 리눅스 계정으로 전체 기능을 체험할 수 있습니다. loopback으로
고정되며, 실제 호스트 계정과 파일은 건드리지 않습니다. UI 상단에 데모
배지가 표시됩니다. 운영 전환 시에는 `--reset` 후 데모 없이 다시 설치하세요.
이미 데모 계정이 생긴 DB에서 `SEED_DEMO`만 끄는 것으로는 계정이
사라지지 않으니, 계정 관리 화면에서 삭제하거나 초기화하세요.

### 포트·바인딩 변경

`.env`의 `CONSOLE_PORT`(기본 3300)와 `BIND_HOST`(기본 127.0.0.1)를
바꾸고 `./full-setup.sh`를 다시 실행하면 반영됩니다. `BIND_HOST=0.0.0.0`으로
외부에 열 때는 반드시 TLS 리버스 프록시를 앞단에 두세요. 데모 모드에서는
loopback 외 바인딩이 거부됩니다.

### 볼륨 분리 이전 (구버전 사용자)

2차 고도화부터 agent/server 데이터 볼륨이 분리됐습니다
(`<프로젝트명>-server-data`, `<프로젝트명>-agent-data`). 구버전 공유
볼륨 `sunset-linux-manager-data`는 자동 이전되지 않습니다. 기존 데이터를
이어가려면 스택을 내린 뒤 서버 DB·파일을 새 서버 볼륨으로 복사하세요.

```bash
podman volume export sunset-linux-manager-data -o slm-old-data.tar
# 새 스택을 한 번 기동해 볼륨을 만든 뒤, 서버 볼륨에 풀어 넣고 재기동합니다.
podman volume import <프로젝트명>-server-data slm-old-data.tar
```

에이전트 상태(`agent-state.json`)는 데모 가상 계정 상태이므로 이전하지
않아도 됩니다. 확실하지 않으면 백업 후 `--reset`으로 새로 시작하세요.

## 2. 실제 리눅스 호스트 관리 (host 모드)

콘솔+API는 비특권으로, 특권 에이전트만 root로 분리해 설치합니다.

```bash
npm ci && npm run build   # 일반 계정으로 빌드합니다(root 빌드 금지)
sudo ./deploy/systemd/install-agent.sh
```

설치 스크립트가 하는 일:

- Node.js 24 이상 검사, 전용 그룹/계정 `sunset-manager` 생성(로그인 불가)
- 빌드 결과(dist)만 `/opt/sunset-linux-manager`에 배치
  (빌드가 없으면 sudo 호출 계정으로 빌드하고, root로는 빌드하지 않음)
- `/etc/sunset-linux-manager/`에 설정 배치:
  `agent.env` 0600(root 전용), `server.env` 0640(root:sunset-manager),
  토큰 파일 0600
- 에이전트 토큰·초기 관리자 비밀번호 무작위 생성(기존 값 보존),
  `SEED_DEMO=0` 고정, 수동으로 고친 환경 값 보존(빠진 키만 보완)
- systemd 유닛 2개(에이전트 root / 서버 비특권) 설치, 재시작, 헬스 체크

서버는 기본 `127.0.0.1:3300`으로만 열립니다. 외부 공개 시 nginx 등
앞단에서 TLS를 종료하고 3300 포트는 프록시에서만 닿게 하세요.

### Pod 콘솔 + 호스트 에이전트 조합

콘솔만 Podman으로 돌리고 에이전트는 호스트 서비스로 두는 조합도 가능합니다.
Quadlet 유닛은 `deploy/quadlet/`에 있습니다. 소켓 디렉터리
`/run/sunset-linux-manager`를 컨테이너 `/run/slm`에 마운트하고,
서버 환경 파일의 `AGENT_TOKEN`을 호스트 토큰과 같게 맞추세요.
Quadlet 기본 게시 포트는 `127.0.0.1:3300`입니다.

## 3. Kubernetes

`deploy/kubernetes/` 매니페스트는 에이전트를 사이드카(데모 모드)로 붙이는
구성입니다. 실제 노드 계정 관리는 호스트 systemd 에이전트를 쓰세요.
데모 계정은 만들지 않으며(`SEED_DEMO=0` 명시), server/agent PVC가
분리되어 있고, `readOnlyRootFilesystem`·seccomp `RuntimeDefault`·
비특권 실행·리소스 제한이 적용됩니다. Service는 ClusterIP 전용이므로
외부 공개는 TLS Ingress를 앞단에 두세요.

```bash
kubectl apply -f deploy/kubernetes/namespace.yaml
kubectl -n sunset-linux-manager create secret generic slm-secrets \
  --from-literal=agent-token="$(openssl rand -hex 32)" \
  --from-literal=admin-password="$(openssl rand -hex 12)"
kubectl apply -k deploy/kubernetes/
```

관리자 비밀번호는 위 명령으로 생성한 값을 따로 보관하세요. 기본값은 없습니다.
이미지 태그는 운영에서 `latest`를 쓰지 말고 `kustomization.yaml`의
`images`로 릴리스 버전 또는 다이제스트를 고정하세요.

## 4. 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| COMPOSE_PROJECT_NAME | (경로 해시로 생성) | 체크아웃별 볼륨·네트워크 분리 |
| BIND_HOST | 127.0.0.1 | 호스트 바인딩 주소. 외부 공개 시 TLS 프록시 필수 |
| CONSOLE_PORT | 3300 | 호스트 접속 포트 |
| ADMIN_USERNAME | admin | 최초 관리자 아이디 |
| ADMIN_PASSWORD | (없음, 무작위 생성) | 최초 관리자 비밀번호. 미주입 시 기동 거부 |
| SEED_DEMO | 0 | 1일 때만 데모 계정 생성(loopback 전용) |
| AGENT_MODE | mock | mock(가상 계정) / host(실제 계정, systemd 설치) |
| AGENT_TOKEN | (없음, 무작위 생성) | 서버-에이전트 공유 토큰. 미주입 시 기동 거부 |
| SESSION_HOURS | 12 | 세션 유지 시간 |

## 5. 백업

서버 데이터(SQLite DB, 파일)는 서버 볼륨에, 에이전트 상태는 에이전트
볼륨에 분리되어 있습니다. 운영 백업 대상은 서버 볼륨입니다.

```bash
podman volume export <프로젝트명>-server-data -o slm-server-backup.tar
```

호스트 설치에서는 `/var/lib/sunset-linux-manager-server`와
`/etc/sunset-linux-manager/`(비밀값 포함, 암호화 보관)를 백업하세요.

## 6. 단일 노드 한계와 성능

단일 호스트 전용입니다. 다중 호스트 관제·고가용성·분산 세션은 없습니다.
성능 실측(개발 VM, 중앙값): 파일 1만 개 폴더 이름순 목록 78ms, 크기순 652ms,
감사 5만 행 검색 27ms, 대시보드 7.5ms. 업로드/다운로드는 스트리밍입니다.
