# SUNSET Linux Manager

리눅스 서버의 파일·계정·그룹·터미널을 웹으로 안전하게 관리하는 콘솔입니다.
옛 [TGM(Thumb Grid Manager)](https://github.com/devsunset/tgm)의 전면 리뉴얼로,
기존 저장소는 그대로 두고 새 저장소에서 권한 분리 구조로 다시 만들었습니다.

![대시보드](docs/assets/dashboard.png)

## 왜 다시 만들었나

TGM은 웹서버 전체를 `sudo` root로 실행하고, 웹 요청에서 `useradd`/`chpasswd`/`chown`을
`sh -c` 문자열 조립으로 직접 실행했습니다. 로그인 우회나 명령 주입 하나면
서버 전체가 root로 넘어가는 구조였습니다. SUNSET Linux Manager는 기능은 유지하되
권한 구조를 처음부터 다시 설계했습니다. 전수 분석은 [docs/legacy-tgm.md](docs/legacy-tgm.md).

## 핵심 설계: 권한 분리

```
브라우저 ── 3300 ──▶ 콘솔+API (전용 비특권 계정, Pod)
                        │  Unix 소켓 + 토큰 + 허용목록
                        ▼
                     특권 에이전트 (호스트 systemd, root)
                        │  인자 배열 실행만 (셸 없음)
                        ▼
              useradd/usermod/chpasswd/groupadd/chown, PTY 세션
```

- 웹/API/콘솔은 비특권 계정으로만 돕니다. root로 시작하면 거부합니다.
- 계정·그룹·비밀번호·소유권처럼 root가 꼭 필요한 작업만 별도 특권 에이전트가
  허용목록 + 엄격한 입력 검증으로 처리합니다. 임의 명령 실행 API는 없습니다.
- `sh -c` 문자열 조립 전면 금지. 외부 명령은 인자 배열로만, 비밀번호는
  표준입력으로만 전달하고 로그에 남기지 않습니다.
- 파일 작업은 사용자 범위(scope) jail 안에서만, 심볼릭 링크·경로 탈출 차단.
- 모든 변경은 감사 로그에 남고, 메뉴·라우트·API 권한이 하나의 코드 체계로 통일됩니다.

자세히: [아키텍처](docs/architecture.md) · [보안 모델](docs/security.md) ·
[API 계약](docs/api-contract.md) · [배포](docs/deployment.md) · [사용 가이드](docs/guide.md)

## 기능

- **대시보드**: 호스트·OS·업타임·CPU·메모리·디스크, 계정/그룹/공유/감사 카운트, 최근 감사
- **파일 매니저**: 목록/그리드, 검색·정렬·페이지, 업로드(드래그앤드롭)·다운로드,
  이동·복사·이름변경·삭제, 텍스트 편집, 이미지/텍스트 미리보기, 만료·비밀번호 공유 링크
- **리눅스 사용자/그룹**: 생성·수정·삭제, 셸·그룹·잠금, 비밀번호 재설정, 멤버 관리
- **내장 웹 터미널**: 팝업·별도 webssh2·iframe 없이 콘솔 안에 xterm.js 내장,
  WebSocket PTY 세션(본인 Linux 계정), 멀티 세션 탭, 창 크기 자동 조정,
  복사/붙여넣기, 제품 내 전체화면, 재연결, 파일 매니저 '여기서 터미널 열기' 경로 연동
- **감사 로그**: 검색·액션 필터·페이지네이션
- **설정**: 사이트명, 터미널 토글, 세션 시간, 콘솔 계정·역할·Linux 계정 매핑
- **KO/EN**, 다크/라이트/선셋 스킨, 모바일 반응형

| 파일 매니저 | 내장 터미널 |
|---|---|
| ![파일](docs/assets/files.png) | ![터미널](docs/assets/terminal.png) |
| 리눅스 사용자 | 모바일 |
| ![사용자](docs/assets/users.png) | ![모바일](docs/assets/mobile.png) |

## 원클릭 설치 (데모 모드)

```bash
git clone https://github.com/devsunset/sunset-linux-manager.git
cd sunset-linux-manager
./full-setup.sh        # Windows: full-setup.bat
```

Podman 확인·설치 시도부터 비밀값 생성, 빌드, 기동, 헬스 체크까지 자동 진행하고
실패 시 한 번 자동 복구합니다.

- 접속: <http://localhost:3300>
- 관리자: `admin` / `admin1234!` (로그인 후 즉시 변경하세요)
- 데모 계정: `operator` / `operator1234!`, `viewer` / `viewer1234!`

데모 모드는 가상 리눅스 계정으로 전체 기능을 체험하는 모드입니다.
실제 호스트 계정과 파일은 건드리지 않으며, UI 상단에 데모 배지가 표시됩니다.

## 실제 리눅스 호스트 관리

콘솔+API는 비특권으로, 특권 에이전트만 root로 분리해 설치합니다.

```bash
npm ci && npm run build
sudo ./deploy/systemd/install-agent.sh
```

전용 계정·그룹 생성, 토큰 생성, systemd 유닛 설치·활성화까지 자동입니다.
Podman Compose / Quadlet / Kubernetes 구성은 [docs/deployment.md](docs/deployment.md) 참고.

## 개발

```bash
npm ci
npm run build        # shared -> server/agent/console
npm test             # 단위/통합/보안 테스트
npm run typecheck && npm run lint
```

스택: Node.js 24 + TypeScript, Fastify, React + Vite, xterm.js, SQLite(WAL).
자매 제품 SUNSET CMS/GATEWAY와 같은 계열로 통일했고, 오픈소스는 MIT/Apache-2.0만 사용합니다.

## 검증 상태

- 테스트 43건 통과(권한 매트릭스, 명령 주입·경로 탈출 차단, root 실행 거부,
  비밀번호 로그 미노출, WebSocket PTY 왕복·resize, 공유 만료 등), 소스 경고 0건
- GitHub Actions CI 전체 통과(빌드·테스트·ShellCheck·컨테이너 빌드+스택 스모크)
- 실스택 기동 후 전 화면 캡쳐 검수(데스크톱/모바일, 로그인 상태, 터미널 명령 실행 포함)
- 미검증: 실제 Linux 호스트 계정 변경(host 모드), 사용자 PC full-setup 실행, 실기기 표시

## 라이선스

Apache-2.0. TGM의 코드를 복사하지 않고 재구현했습니다.
