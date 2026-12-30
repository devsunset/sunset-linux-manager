# 배포 안내

## 1. 원클릭 설치 (데모 모드, 권장 시작점)

```bash
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
./full-setup.sh        # Windows: full-setup.bat
```

- Podman 확인·설치 시도, 머신 시작, compose 탐색, `.env` 비밀값 생성,
  이미지 빌드, 기동, 헬스 체크까지 자동으로 진행하고 실패 시 한 번 자동 복구합니다.
- 접속: <http://localhost:3300>, 관리자 `admin` / `admin1234!`
  (데모 계정 `operator` / `operator1234!`, `viewer` / `viewer1234!`)
- 데모 모드는 가상 리눅스 계정으로 전체 기능을 체험하는 모드입니다.
  실제 호스트 계정과 파일은 건드리지 않습니다. UI 상단에 데모 배지가 표시됩니다.
- 초기화: `./full-setup.sh --reset` (확인 기본값은 취소, `--yes`로 생략 가능)

## 2. 실제 리눅스 호스트 관리 (host 모드)

콘솔+API는 비특권으로, 특권 에이전트만 root로 분리해 설치합니다.

```bash
npm ci && npm run build
sudo ./deploy/systemd/install-agent.sh
```

설치 스크립트가 하는 일:

- 전용 그룹/계정 `sunset-manager` 생성(콘솔+API 실행 계정, 로그인 불가)
- `/opt/sunset-linux-manager`에 빌드 결과 배치
- `/etc/sunset-linux-manager/`에 에이전트 토큰(0640)과 환경 파일 생성
- systemd 유닛 2개(에이전트 root / 서버 비특권) 설치·활성화

접속 포트는 3300입니다. 외부 공개 시에는 nginx 등 앞단에서 TLS를 종료하고
3300 포트는 내부로만 여는 구성을 권장합니다.

### Pod 콘솔 + 호스트 에이전트 조합

콘솔만 Podman으로 돌리고 에이전트는 호스트 서비스로 두는 조합도 가능합니다.
Quadlet 유닛은 `deploy/quadlet/`에 있습니다. 소켓 디렉터리
`/run/sunset-linux-manager`를 컨테이너 `/run/slm`에 마운트하고,
`.env`의 `AGENT_TOKEN`을 호스트 토큰과 같게 맞추세요.

## 3. Kubernetes

`deploy/kubernetes/` 매니페스트는 에이전트를 사이드카(데모 모드)로 붙이는
구성입니다. 실제 노드 계정 관리는 호스트 systemd 에이전트를 쓰세요.

```bash
kubectl create namespace sunset-linux-manager
kubectl -n sunset-linux-manager create secret generic slm-secrets \
  --from-literal=agent-token="$(openssl rand -hex 32)" \
  --from-literal=admin-password='admin1234!'
kubectl apply -k deploy/kubernetes/
```

## 4. 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| CONSOLE_PORT | 3300 | 호스트 접속 포트 |
| ADMIN_USERNAME / ADMIN_PASSWORD | admin / admin1234! | 최초 관리자 시드 |
| SEED_DEMO | true | 데모 콘솔 계정 시드 |
| AGENT_MODE | mock | mock(데모) / host(실제 계정) |
| AGENT_TOKEN | (생성) | 서버-에이전트 공유 토큰 |
| SESSION_HOURS | 12 | 세션 유지 시간 |

## 5. 백업

데이터는 볼륨 `sunset-linux-manager-data` 한 곳에 있습니다(SQLite DB, 파일, 에이전트 상태).
볼륨을 통째로 백업하면 됩니다.

```bash
podman volume export sunset-linux-manager-data -o slm-backup.tar
```
