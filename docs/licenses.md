# 의존성 라이선스 기록

SUNSET Linux Manager 자체 라이선스는 Apache-2.0입니다(`LICENSE`).
상용 판매에 문제가 없도록, 배포물에 들어가는 오픈소스 의존성은
아래 허용 목록의 라이선스만 사용합니다.

## 정책

- 허용: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD,
  Unlicense, CC0-1.0, BlueOak-1.0.0, Python-2.0
- 허용하지 않음: GPL/LGPL/AGPL 등 카피레프트, 라이선스 미지정,
  상업적 사용 제한이 있는 라이선스
- 라이선스를 확인할 수 없는 의존성은 통과가 아니라 실패로 처리합니다.
- 의존성을 추가·교체할 때는 이 문서의 기록을 함께 갱신합니다.

## 검사 방법

CI가 두 검사를 모두 실행하고, 하나라도 실패하면 빌드가 실패합니다.

| 대상 | 검사 | 기준 |
|---|---|---|
| Go 의존성 (바이너리에 링크되는 모듈) | `scripts/check-go-licenses.sh` | `go list -deps ./...` 모듈의 LICENSE 파일 분류 |
| 콘솔 npm 의존성 (운영 의존성) | `scripts/check-licenses.mjs` | `package-lock.json`의 라이선스 필드 |

개발 전용 의존성(테스트·빌드 도구)은 배포물에 들어가지 않으므로
기록 대상이 아닙니다.

## Go 의존성 기록

바이너리에 링크되는 모듈만 기록합니다. `scripts/check-go-licenses.sh`
출력과 일치해야 합니다.

| 모듈 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| github.com/coder/websocket | v1.8.12 | ISC | 터미널 WebSocket |
| github.com/creack/pty | v1.1.24 | MIT | PTY 세션 |
| github.com/dustin/go-humanize | v1.0.1 | MIT | modernc.org/sqlite 전이 의존성 |
| github.com/google/uuid | v1.6.0 | BSD-3-Clause | modernc.org/sqlite 전이 의존성 |
| github.com/remyoudompheng/bigfft | v0.0.0-20230129092748-24d4a6f8daec | BSD-3-Clause | modernc.org/libc 전이 의존성 |
| golang.org/x/crypto | v0.36.0 | BSD-3-Clause | bcrypt 비밀번호 해시 |
| golang.org/x/sys | v0.31.0 | BSD-3-Clause | 시스템 호출 |
| modernc.org/libc | v1.55.3 | BSD-3-Clause | modernc.org/sqlite 전이 의존성 |
| modernc.org/mathutil | v1.6.0 | BSD-3-Clause | modernc.org/libc 전이 의존성 |
| modernc.org/memory | v1.8.0 | BSD-3-Clause | modernc.org/libc 전이 의존성 |
| modernc.org/sqlite | v1.34.5 | BSD-3-Clause | SQLite 드라이버(CGO 불필요) |

## 콘솔 npm 의존성 기록

콘솔 빌드 산출물에 포함되는 운영 의존성만 기록합니다.
`scripts/check-licenses.mjs` 검사를 통과해야 합니다.

| 패키지 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| react | 19.3.1 | MIT | 콘솔 UI |
| react-dom | 19.3.1 | MIT | 콘솔 UI 렌더링 |
| @xterm/xterm | 6.0.0 | MIT | 내장 웹 터미널 |
| @xterm/addon-fit | 0.11.0 | MIT | 터미널 크기 조정 |
| lucide-react | 1.97.0 | ISC | 아이콘 |
| csstype | 3.2.4 | MIT | react 전이 의존성(타입) |
| scheduler | 0.28.0 | MIT | react-dom 전이 의존성 |

`@types/react`는 타입 전용 개발 의존성이라 배포 산출물에 들어가지
않습니다. 검사 스크립트는 워크스페이스 자체 패키지와 이 항목까지
포함해 9개를 검사합니다.

## 고지

Apache-2.0/BSD 계열 의존성의 저작권·라이선스 고지는 각 모듈의
LICENSE 파일이 원본입니다. 바이너리를 재배포할 때는 이 문서와
함께 각 의존성의 고지를 유지하세요.
