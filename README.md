# SUNSET Linux Manager

리눅스 서버의 파일·계정·그룹·터미널을 웹으로 안전하게 관리하는 콘솔입니다.
옛 TGM(Thumb Grid Manager)의 전면 리뉴얼로, 기존 저장소 `devsunset/tgm`은 그대로 두고
새 저장소에서 권한 분리 구조로 다시 만들었습니다.

> 구축 진행 중입니다. 아키텍처는 [docs/architecture.md](docs/architecture.md),
> 보안 모델은 [docs/security.md](docs/security.md)를 참고하세요.

## 핵심 차이 (TGM 대비)

- 웹서버 전체를 `sudo` root로 실행하지 않습니다. 콘솔/API는 전용 비특권 계정으로만 돕니다.
- 계정·그룹·소유권처럼 root가 꼭 필요한 작업만 별도 특권 에이전트가
  Unix 소켓 + 허용목록 + 엄격한 입력 검증으로 처리합니다. 임의 명령 실행 API는 없습니다.
- `sh -c` 문자열 조립을 전면 금지하고, 외부 명령은 인자 배열로만 실행합니다.
  비밀번호는 표준입력으로만 전달하고 로그에 남기지 않습니다.
- 파일 작업은 범위(scope) jail 안에서만 수행하며 심볼릭 링크·경로 탈출을 차단합니다.

## 라이선스

Apache-2.0
