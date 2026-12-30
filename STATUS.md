# 진행 상태

- [x] 1단계: 새 저장소 생성, 아키텍처·보안 모델·API 계약 확정
- [x] 2단계: 서버/에이전트 코어 (인증·권한·파일 jail·계정·감사)
- [x] 3단계: 콘솔 UI 전 화면 (KO/EN, 스킨)
- [x] 4단계: 배포 경로와 install 원클릭 설치
- [x] 5단계: 내장 웹 터미널 (WebSocket PTY, 멀티탭, resize, 전체화면, 경로 연동)
- [x] 6단계: 테스트·보안 테스트·CI·전 화면 캡쳐 검수·문서 현행화
- [x] 2차 고도화: 서비스·프로세스·휴지통·zip·2FA, 전수 재감사 결함 수정,
      성능 개선, CI 전체 통과 확인

## Go 단일 바이너리 전환

- [x] 서버/에이전트 Go 재작성 (serve/agent/version/hash 서브커맨드,
      콘솔 go:embed), 동등성 검증 후 기존 Node판 제거
- [x] 마무리 검증: go vet 경고 0건, Go 테스트 59건 전부 통과,
      amd64(13,086,880바이트)/arm64(12,255,392바이트) 정적 바이너리 빌드,
      빈 상태 기동→로그인→파일/사용자/서비스/터미널 실제 명령 실측,
      root 실행 거부·데모 계정 부재(401) 확인, 캡쳐 Go 바이너리 기준 확인
- [x] Node판 대비 벤치마크 실측 (같은 VM·mock 모드·파일 1만 개 폴더,
      중앙값): 대시보드 2.7→2.1ms, 파일 목록 이름순 17.8→12.6ms,
      크기순 188.2→62.9ms, 헬스 1.1→0.9ms, 메모리(RSS 합계)
      약 296MB→약 34MB, 배포 크기 Node 운영 의존성 약 135MB+런타임
      → 단일 바이너리 약 13MB
- [x] 배포: scripts/build.sh (콘솔 빌드→embed 복사→CGO_ENABLED=0 정적
      바이너리, amd64/arm64, 버전 ldflags, SHA256SUMS, placeholder 복원)
- [x] 배포: 설치 스크립트 install.sh 단독 부트스트랩(실행 폴더 설치, 전용
      비특권 계정, 디렉터리·권한, systemd 유닛 2개 하드닝, 무작위
      토큰·관리자 비밀번호 env 0600·한 번만 안내, 멱등 재실행·기존
      비밀값 보존, 헬스 체크) + scripts/uninstall.sh (기본 보존/--purge)
- [x] 배포: install.sh 바이너리 방식 전환 (Linux+systemd 호스트 설치,
      로컬 mock 실행, Podman 보조 경로, --demo loopback 강제, --stop/--reset)
- [x] 배포: install.bat은 Windows 체험 전용(Podman)으로 명시
- [x] 배포: Podman 보조 경로 유지 결정, 단일 바이너리 Containerfile로
      교체, compose/Quadlet/Kubernetes 단일 이미지(serve/agent 역할) 반영
- [x] CI: Go vet·테스트, 콘솔 빌드, 바이너리 스모크(빈 상태 기동→헬스→
      로그인, 데모 계정 부재·역할별 차단·root 실행 거부), amd64/arm64
      크로스 빌드, ShellCheck, secret-scan(옛 명칭 0건 포함), Go/npm
      라이선스 검사, 설치·제거 접두사 스모크, 컨테이너 스택 스모크
- [x] 문서: README·architecture·deployment·security·guide·api-contract·
      legacy-analysis를 바이너리 설치 기준으로 현행화, docs/licenses.md에
      Go·npm 의존성 실제 목록 기입(검사 스크립트 출력과 일치 확인)
- [x] 미리 빌드된 바이너리 배포: 태그(v*) 푸시 시 테스트 통과 후
      amd64/arm64+SHA256SUMS를 GitHub Release 자산으로 올리는 릴리스
      워크플로, 기본 설치를 릴리스 다운로드+체크섬 검증으로 전환
      (아키텍처 자동 감지, --version 고정, 불일치 거부), 소스 빌드
      설치(--from-source)도 명시 옵션으로 유지. 두 경로 모두 실측 검증

- [x] 설정 파일 config.xml: 설치 폴더에 주석 포함 생성(기존 파일 보존),
      기본 포트 8282, 전 설정 항목 포함, 우선순위 기본값<config.xml<환경변수,
      비밀값은 0600 파일 분리, 잘못된 설정 기동 거부, start/stop/restart/
      status와 systemd 유닛이 config.xml 참조, 포트·사이트 이름·터미널
      변경 재기동 반영과 재설치 보존 실측

## 미검증 (정직하게)

- 실제 Linux 호스트 계정 변경 (host 모드 useradd/chpasswd/uid 강등)
- 실제 systemd 호스트에서 install.sh 설치·서비스 제어·저널 조회
- 사용자 PC에서 install.sh/.bat 실제 실행
- 실기기(모바일/태블릿) 표시와 터치
- Kubernetes 실클러스터 배포, TLS 종단 구성
- 컨테이너 이미지 실제 빌드·기동 (로컬에 Podman/Docker 없음, CI에서 검증)
