# 아키텍처

## 왜 다시 만들었나

기존 제품은 웹서버 전체를 root로 실행하고, 웹 요청에서 `useradd`/`chpasswd`/`chown` 등을
`sh -c` 문자열 조립으로 직접 실행했습니다. 로그인 우회나 명령 주입 하나면
서버 전체가 root로 넘어가는 구조였습니다. SUNSET Linux Manager는 기능을 유지하되
권한 구조를 처음부터 다시 설계했습니다. 자세한 대조는 [legacy-analysis.md](legacy-analysis.md).

## 구성

```
브라우저 ── HTTPS(프록시)/HTTP 3300 ──▶ 콘솔+API (비특권 전용 계정, Pod)
                                          │  Unix 소켓 + 토큰 + 허용목록
                                          ▼
                                       특권 에이전트 (호스트 systemd, root)
                                          │  인자 배열 실행만 (셸 없음)
                                          ▼
                                useradd/usermod/chpasswd/groupadd/chown, PTY 세션
```

- **콘솔+API** (`apps/server`): Fastify + TypeScript. 정적 콘솔(React SPA)을 함께 서빙합니다.
  root로 시작하면 거부합니다(`ALLOW_ROOT=1`은 개발용 예외이며 경고를 남깁니다).
- **특권 에이전트** (`apps/agent`): 호스트에서만 도는 작은 서비스입니다.
  계정·그룹·비밀번호·소유권·터미널 세션처럼 root가 꼭 필요한 허용목록 작업만 받습니다.
  임의 명령 실행 엔드포인트는 존재하지 않습니다.
- **콘솔 UI** (`apps/console`): React + TypeScript SPA. KO/EN, 다크/라이트/선셋 스킨.
  웹 터미널은 팝업이나 별도 서버 없이 콘솔 화면 안에 xterm.js로 내장되고,
  같은 제품의 WebSocket으로 에이전트 PTY 세션(본인 Linux 계정)에 연결됩니다.
  멀티 세션 탭, resize, 복사/붙여넣기, 제품 내 전체화면, 파일 매니저의
  '여기서 터미널 열기' 경로 연동을 제공합니다.
- **저장소**: SQLite(WAL). 단일 호스트 제품이라 별도 DB 서버 운영 부담을 없앴고,
  옛 BoltDB를 교체했습니다. 서버 데이터와 에이전트 상태는 볼륨을 분리해,
  에이전트가 서버 DB에 접근할 수 없습니다. 공유하는 것은 소켓 디렉터리뿐입니다.

## 모드

- `AGENT_MODE=host`: 실제 리눅스 계정을 관리합니다. 에이전트를 호스트에 설치해야 합니다.
- `AGENT_MODE=mock`: 가상 계정·그룹으로 전체 기능을 체험하는 모드입니다.
  컨테이너 설치의 기본값이며, UI에 데모 모드 배지가 표시됩니다.
  실제 호스트 계정은 건드리지 않습니다.
- `SEED_DEMO`: 데모 콘솔 계정(operator/viewer) 시드 여부입니다.
  기본값은 꺼짐(0)이며, `1`로 명시적으로 켠 경우에만 생깁니다.
  데모 계정이 켜진 상태에서는 loopback 바인딩만 허용합니다.
  기본 관리자 비밀번호·기본 에이전트 토큰은 없습니다.

## 배포

- Podman Compose: 콘솔+API와 에이전트(가상 계정) 컨테이너, 볼륨 분리
  (서버/에이전트/소켓), loopback 기본 바인딩, 리소스 제한·헬스체크.
- 실제 호스트 관리: 콘솔은 Pod 또는 systemd 비특권 서비스, 에이전트만
  호스트 systemd 서비스로 분리합니다. Quadlet/Kubernetes 매니페스트를
  함께 제공합니다. [deployment.md](deployment.md) 참고.
- 외부 공개는 TLS 리버스 프록시 전제입니다. 단일 노드 제품이라
  다중 호스트·고가용성은 제공하지 않습니다.

## 스택 선택 근거

자매 제품 SUNSET CMS/GATEWAY와 같은 TypeScript/Node 24 계열로 통일해
운영·CI·디자인 자산을 공유합니다. 에이전트도 같은 언어로 두되 의존성을 최소화하고,
셸을 거치지 않는 인자 배열 실행만 허용합니다. 오픈소스는 MIT/Apache-2.0만 사용합니다.
