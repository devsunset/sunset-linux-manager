# 레거시 기존 제품 분석

이 문서는 SUNSET Linux Manager의 전신인 기존 제품을 읽기 전용으로 분석한 기록이다. 목적은 세 가지다. 첫째, 옛
제품이 실제로 무엇을 했는지 소스 근거와 함께 남긴다. 둘째, 전면 재구현을
결정한 보안 결함을 구체적으로 적는다. 셋째, 기존 운영자가 새 제품으로 옮길
때 무엇을 그대로 가져가고 무엇을 새로 만들어야 하는지 안내한다.

분석 방법: `main` 브랜치(커밋 `85ea697`)의 전체 트리 290개 파일을 조회하고,
그중 텍스트 소스 236개 파일(Go·Vue·JavaScript·셸·설정·문서)을 내려받아
정적으로 읽었다. 이미지·폰트·락파일·번들 파일은 목록만 확인했다. 옛 코드는
실행·빌드·설치하지 않았으므로, 동작에 관한 서술은 모두 소스 판독에 근거한다.
실행으로만 확인할 수 있는 사항은 "미확인"으로 표기한다.

## 1. 기존 제품 개요

### 1.1 정체와 기간

| 항목 | 내용 |
|---|---|
| 이름 | 기존 제품 |
| 표방 | Linux File & Account Management Tool (`README.md`) |
| 저장소 | 기존 저장소 (공개), 브랜치 `main`·`init_echo_base` |
| 기간 | 2021년 생성, 마지막 푸시 2023-07-30 |
| 규모 | 파일 290개 (프론트엔드 147, webssh2 29, cmd 28, http 17, 그 외) |
| 버전 표기 | `v1.0.0` (`version/version.go`) |
| 라이선스 | 미지정 (LICENSE 파일 없음, 6장 참조) |

기존 제품은 웹 파일 관리자 filebrowser를 기반으로 삼아, 거기에 리눅스 계정·그룹
관리와 웹 콘솔(webssh2)을 얹은 제품이다. `README.md`가 참조 오픈소스로
filebrowser와 webssh2를 명시한다. 즉 파일 관리 골격은 filebrowser에서
가져오고, 리눅스 계정 연동(`http/users.go`, `groups/groups.go` 등)과 웹 콘솔
연결이 기존 제품 고유의 추가분이다.

핵심 설계 특징은 "웹 계정 = 리눅스 계정"이라는 동일시다. 관리자가 웹에서
사용자를 만들면 BoltDB에 웹 계정이 저장되는 동시에 `useradd`로 실제 리눅스
계정이 만들어지고, 비밀번호도 양쪽에 같은 값으로 설정된다. 사용자의 파일
범위(scope)는 기본 `/home/<사용자명>`이며, 파일 작업 후에는 소유권을 해당
사용자로 되돌리는 `chown`이 뒤따른다. 이 동일시 덕분에 웹 파일 관리·SSH
접속·리눅스 권한이 하나로 묶이지만, 그 대가로 웹서버 전체가 root로 돌아야
하는 구조가 됐다(3장).

### 1.2 기술 스택

| 계층 | 기술 | 근거 |
|---|---|---|
| 백엔드 | Go 1.16, gorilla/mux, cobra/viper CLI | `go.mod`, `main.go`, `cmd/root.go` |
| 인증 토큰 | JWT (dgrijalva/jwt-go v3.2.0), HS256 | `http/auth.go` |
| 비밀번호 해시 | bcrypt (golang.org/x/crypto) | `users/password.go` |
| 데이터베이스 | BoltDB (bbolt) + storm ORM, 단일 파일 기존 DB 파일 | `storage/bolt/bolt.go`, `cmd/root.go` |
| 프론트엔드 | Vue 2.6, Vuex, vue-router, vue-i18n (ko/en), Ace 에디터 | `frontend/package.json`, `frontend/src/` |
| 웹 콘솔 | Node.js + Express + socket.io + ssh2 + xterm (webssh2 0.4.3) | `webssh2/package.json`, `webssh2/server/` |
| 이미지 처리 | 썸네일/프리뷰 리사이즈, 디스크 캐시 | `img/service.go`, `diskcache/` |
| 압축 다운로드 | mholt/archiver (zip/tar/tar.gz/tar.bz2/tar.xz/tar.lz4/tar.sz) | `http/raw.go` |
| 포트 | 웹 8282, webssh2 8383 (시작 스크립트 기준) | `기존 시작 스크립트`, `webssh2/config.json` |

실행 형태는 프로세스 두 개다. Go 바이너리 `기존 CLI`이 정적 프론트엔드와 API를
8282 포트에서 서빙하고, 별도 Node 프로세스 webssh2가 8383 포트에서 SSH
게이트웨이를 맡는다. `기존 빌드 스크립트`가 프론트엔드 빌드, Go 빌드,
webssh2 복사와 `npm install`을 한 번에 수행하고, `기존 시작 스크립트`가 둘을
백그라운드로 띄운다. systemd 유닛이나 컨테이너 정의는 저장소에 없다.

### 1.3 디렉터리별 역할

| 디렉터리 | 파일 수 | 역할 |
|---|---:|---|
| `auth/` | 5 | 인증 방식 3종: JSON(아이디/비밀번호, reCAPTCHA 선택), noauth, proxy 헤더 |
| `cmd/` | 28 | cobra CLI. 서버 기동, config/users/rules/cmds 관리, 해시, 문서 생성, 업그레이드 |
| `diskcache/` | 4 | 이미지 프리뷰 디스크 캐시 (noop 포함) |
| `errors/` | 1 | 공통 오류 정의 |
| `files/` | 4 | 파일 메타데이터, 목록, 정렬, 타입 감지, 체크섬 |
| `fileutils/` | 4 | 파일 복사·이동·디렉터리 유틸리티 |
| `frontend/` | 147 | Vue 2 SPA. 화면·컴포넌트·API 클라이언트·i18n(ko/en)·테마 |
| `groups/` | 1 | 리눅스 그룹 조회(`/etc/group` 파싱)·생성·삭제 |
| `http/` | 17 | API 핸들러 전체. 인증·사용자·그룹·파일·공유·검색·명령·설정 |
| `img/` | 3 | 이미지 썸네일/프리뷰 생성 서비스 |
| `rules/` | 2 | 경로 허용/차단 규칙 (접두사·정규식), 숨김 파일 매칭 |
| `runner/` | 2 | 이벤트 훅 명령 실행, 명령 파싱, 파일 작업 후 chown |
| `scripts/` | 2 | 버전 범프·커밋린트 스크립트 |
| `search/` | 2 | 파일명 검색과 `type:` 조건 파싱 |
| `settings/` | 5 | 전역 설정, 사용자 기본값, 브랜딩, 사용자 디렉터리 생성 |
| `share/` | 2 | 공유 링크 모델과 저장소 |
| `storage/bolt/` | 10 | BoltDB(storm) 백엔드와 구버전 가져오기(importer) |
| `기존 빌드 디렉터리/` | 3 | 빌드·시작·종료 셸 스크립트 |
| `기존 참고 디렉터리/` | 6 | useradd/usermod/userdel/passwd/chage 등 명령 사용법 메모 |
| `users/` | 5 | 사용자 모델, 권한 8종, 비밀번호 해시/힌트, 저장소와 리눅스 계정 동기화 조회 |
| `version/` | 1 | 버전 문자열 |
| `webssh2/` | 29 | 웹 SSH 게이트웨이 전체 (서버·클라이언트·설정) |

## 2. 기능 전수 목록

아래 표의 "근거"는 확인한 소스 파일이다. 화면 이름은 프론트엔드 라우트
(`frontend/src/router/index.js`) 기준이다: 로그인, 파일(`/files/*`),
공유(`/share/*`), 설정 하위의 프로필·공유 관리·전역 설정·사용자·그룹.

### 2.1 파일

| 기능 | 내용 | 근거 |
|---|---|---|
| 목록 조회 | scope 안 디렉터리 목록, 이름/크기/수정일 정렬, 리스트/모자이크 보기, 다중 선택 | `http/resource.go`, `files/listing.go`, `frontend/src/views/files/Listing.vue` |
| 파일 정보 | 크기·수정일·타입·체크섬(md5/sha1/sha256/sha512) 조회 | `files/file.go`, `frontend/src/components/prompts/Info.vue` |
| 업로드 | 파일 업로드(덮어쓰기 확인·이름 변경 옵션), 진행 표시 | `http/resource.go` (POST), `frontend/src/utils/upload.js`, `frontend/src/store/modules/upload.js` |
| 다운로드 | 단일 파일, 다중 선택·폴더는 압축(zip/tar/tar.gz/tar.bz2/tar.xz/tar.lz4/tar.sz) | `http/raw.go`, `frontend/src/components/prompts/Download.vue` |
| 새 폴더/파일 | 폴더·빈 파일 생성 | `http/resource.go` (POST), `frontend/src/components/prompts/NewDir.vue`, `NewFile.vue` |
| 이름 변경·이동 | rename 액션으로 처리, 충돌 시 덮어쓰기/자동 이름 변경 | `http/resource.go` (PATCH), `fileutils/file.go` |
| 복사 | copy 액션, 폴더 재귀 복사 | `http/resource.go` (PATCH), `fileutils/copy.go` |
| 삭제 | 파일·폴더 재귀 삭제, 썸네일 캐시 정리 | `http/resource.go` (DELETE) |
| 편집 | Ace 에디터로 텍스트 편집·저장, 확장자별 문법 모드 | `frontend/src/views/files/Editor.vue`, `http/resource.go` (PUT) |
| 미리보기 | 이미지(썸네일/큰 프리뷰 리사이즈), 오디오, 비디오(자막 감지), PDF | `http/preview.go`, `img/service.go`, `frontend/src/views/files/Preview.vue`, `files/file.go` |
| 검색 | 파일명 부분 일치, `type:image/audio/video/<확장자>`, `case:sensitive` 조건 | `http/search.go`, `search/search.go`, `search/conditions.go`, `frontend/src/components/Search.vue` |
| 공유 | 만료·비밀번호 설정 가능한 공유 링크 생성/조회/삭제, 공개 다운로드 페이지, QR 코드 표시 | `http/share.go`, `http/public.go`, `share/share.go`, `frontend/src/views/Share.vue`, `frontend/src/components/prompts/Share.vue` |
| 소유권 보정 | 업로드·저장·복사·이름변경·폴더생성 후 `chown -R <사용자>:<사용자>` | `runner/runner.go`, `http/resource.go` |

파일 접근 범위는 사용자별 scope를 루트로 하는 `afero.BasePathFs`로 제한되며
(`users/users.go`의 `Clean`), 그 위에 전역 규칙·사용자 규칙·숨김 파일
차단이 겹쳐진다(`http/data.go`의 `Check`). 심볼릭 링크를 통한 범위 탈출
차단 여부는 소스만으로 확정할 수 없어 미확인이다.

### 2.2 사용자 (웹 계정 + 리눅스 계정 동시 관리)

| 기능 | 내용 | 근거 |
|---|---|---|
| 목록/검색 | 관리자 전용. DB 사용자에 리눅스 셸·그룹·잠금 상태를 합쳐 표시, 아이디 검색 | `http/users.go` (`usersGetHandler`), `users/storage.go` (`Gets`), `frontend/src/views/settings/Users.vue` |
| 생성 | 웹 계정 저장 + `useradd -m -d <scope> -s <셸> -e <만료일>`, 보조 그룹 추가(`usermod -a -G`), 비밀번호 설정(`chpasswd`), 비밀번호 만료 정책(`passwd -x/-w`) | `http/users.go` (`userPostHandler`) |
| 조회 | 본인 또는 관리자. `/etc/passwd`·`groups`·`chage -l`·`passwd -S`로 셸·그룹·계정 만료일·비밀번호 만료/경고일·잠금 상태를 실시간 동기화 | `http/users.go` (`userGetHandler`) |
| 수정 | 비밀번호, 셸·계정 만료일(`usermod -s/-e`), 그룹 전체 교체(`gpasswd -d` 후 `-a`), 비밀번호 정책, 계정 잠금/해제(`usermod -L/-U`) | `http/users.go` (`userPutHandler`) |
| 삭제 | DB 삭제 + `userdel <사용자> -r` (홈 디렉터리까지 삭제). 본인 또는 관리자 | `http/users.go` (`userDeleteHandler`) |
| 셸 목록 | `/etc/shells`에서 bash/tcsh/zsh 계열만 추려 제공 | `http/users.go` (`getShells`) |
| 그룹 목록 | `/etc/group` 기반 그룹 목록 (사용자 폼의 선택지) | `http/users.go` (`getGroups`) |
| 홈 정보 | 홈 디렉터리 용량 조회 (`df -h`) | `http/users.go` (`userGetHomeInfoHandler`) |
| 사용자 속성 | scope, 로케일, 보기 모드, 단일 클릭, 권한 8종, 실행 허용 명령, 정렬, 규칙, 숨김 파일, 셸, 그룹, 만료일 등 | `users/users.go`, `frontend/src/components/settings/UserForm.vue` |
| 쿼터 | 폼에 "Quota - 요구사항 Fix 후 진행 예정" 자리만 있고 미구현 | `frontend/src/components/settings/UserForm.vue` |

`admin` 계정은 특별 취급된다. 리눅스 계정 동기화·만료/잠금 검사를 건너뛰고,
파일 작업 후 chown도 하지 않으며, 콘솔 명령은 `sudo -u` 없이 root 그대로
실행된다. 즉 `admin`은 리눅스 계정과 연동되지 않는 순수 웹 관리자다.

### 2.3 그룹

| 기능 | 내용 | 근거 |
|---|---|---|
| 목록 | `/etc/group`에서 GID 1000~65500 그룹만 조회, 기본 그룹 여부와 멤버 표시 | `groups/groups.go`, `http/groups.go`, `frontend/src/views/settings/Groups.vue` |
| 생성 | `groupadd <이름>` (관리자 전용, 중복 검사) | `groups/groups.go` (`Save`) |
| 삭제 | `groupdel <이름>` (관리자 전용) | `groups/groups.go` (`Delete`) |
| 멤버 관리 | 그룹 화면이 아닌 사용자 수정에서 `gpasswd -a/-d`로 처리 | `http/users.go` (`userPutHandler`) |

그룹 정보는 DB에 저장되지 않고 매번 `/etc/passwd`·`/etc/group`을 파싱해
만든다. UID/GID 1000 미만 시스템 계정·그룹은 화면에 나타나지 않는다.

### 2.4 권한과 규칙

| 기능 | 내용 | 근거 |
|---|---|---|
| 사용자 권한 8종 | admin, execute, create, rename, modify, delete, share, download | `users/permissions.go` |
| 권한 검사 지점 | 파일 생성/수정/삭제/복사/이름변경/다운로드/미리보기/공유/명령 실행마다 핸들러에서 검사 | `http/resource.go`, `http/raw.go`, `http/preview.go`, `http/share.go`, `http/commands.go` |
| 관리자 전용 | 사용자 목록·생성, 그룹, 전역 설정, 셸/그룹/홈 정보 조회 | `http/auth.go` (`withAdmin`) |
| 본인 또는 관리자 | 사용자 조회·수정·삭제. 비관리자는 Username/Scope/LockPassword/Perm/Commands/Rules 수정 불가 | `http/users.go` (`withSelfOrAdmin`, `NonModifiableFieldsForNonAdmin`) |
| 경로 규칙 | 전역 규칙 + 사용자 규칙, 허용/차단, 접두사 또는 정규식, 뒤 규칙이 우선 | `rules/rules.go`, `http/data.go` |
| 숨김 파일 | 사용자 설정으로 dotfile 차단 | `rules/rules.go` (`MatchHidden`), `http/data.go` |
| 실행 허용 명령 | 사용자별 정규식 목록으로 콘솔 명령 제한 (단, 기본값에서는 제한 자체가 꺼져 있음. 3장) | `users/users.go` (`CanExecute`), `http/commands.go` |
| 비밀번호 잠금 | lockPassword인 사용자는 본인 비밀번호 변경 불가 | `http/users.go`, `users/users.go` |

### 2.5 콘솔과 웹SSH

콘솔이 두 종류 존재한다.

| 기능 | 내용 | 근거 |
|---|---|---|
| 내장 셸 (Simple Console) | 파일 화면에서 여는 명령 입력창. WebSocket(`/api/command`)으로 명령을 보내고 출력을 받음. 일반 사용자는 `sudo -u <사용자>`, admin은 root로 실행. 작업 디렉터리는 현재 파일 경로 | `http/commands.go`, `frontend/src/components/Shell.vue`, `frontend/src/api/commands.js` |
| 웹 콘솔 (WebSSH2) | 사이드바에서 새 창으로 여는 별도 SSH 터미널. `http://<호스트>:8383/ssh/login?host=...&username=...`로 이동해 SSH 비밀번호를 다시 입력받아 접속. sshd의 `PasswordAuthentication yes` 필요 | `frontend/src/components/Sidebar.vue`, `webssh2/server/app.js`, `webssh2/server/socket.js`, `README.md` |
| SSH 설정 점검 | 로그인 시 `/etc/ssh/sshd_config`의 PermitRootLogin·PasswordAuthentication 값을 읽어 콘솔 사용 가능 여부를 안내 | `http/auth.go` (`sshCheckHandler`), `frontend/src/views/Login.vue` |
| 이벤트 훅 | 파일 업로드/저장/복사/이름변경/삭제 전후에 관리자가 정한 명령 실행. `$FILE`·`$SCOPE`·`$TRIGGER`·`$USERNAME`·`$DESTINATION` 치환, `&`로 비동기 실행 | `runner/runner.go`, `cmd/cmds*.go`, `frontend/src/views/settings/Global.vue` |

### 2.6 설정

| 기능 | 내용 | 근거 |
|---|---|---|
| 전역 설정 (관리자) | 회원가입 허용, 사용자 디렉터리 자동 생성, 전역 규칙, 셸 접두 명령, 브랜딩(이름/테마/커스텀 CSS 디렉터리/외부 링크 차단), 사용자 기본값, 이벤트 훅 명령 | `http/settings.go`, `settings/settings.go`, `frontend/src/views/settings/Global.vue` |
| 프로필 설정 | 숨김 파일, 단일 클릭, 언어, 비밀번호 변경 | `frontend/src/views/settings/Profile.vue` |
| 공유 관리 | 내 공유 목록(관리자는 전체), 삭제 | `frontend/src/views/settings/Shares.vue`, `http/share.go` |
| 서버 설정 | 주소·포트·webssh2 포트·TLS 인증서/키·루트·base URL·로그·Unix 소켓·캐시 디렉터리·이미지 프로세서 수·썸네일/프리뷰/실행 기능 토글 | `cmd/root.go`, `settings/settings.go` |
| 설정 파일 | 기존 설정 파일(JSON/TOML/YAML) (현재 디렉터리, 홈, 기존 설정 디렉터리), `FB_` 접두사 환경 변수, 플래그가 최우선 | `cmd/root.go` |
| 다국어/테마 | 한국어·영어, 다크 테마 CSS | `frontend/src/i18n/ko.json`, `en.json`, `frontend/public/themes/dark.css` |

### 2.7 인증 방식

| 기능 | 내용 | 근거 |
|---|---|---|
| JSON 인증 (기본) | 아이디/비밀번호를 JSON으로 받아 bcrypt 해시와 대조. reCAPTCHA 선택 연동 | `auth/json.go` |
| noauth | 인증 없이 사용자 1번으로 로그인 (빠른 설정 옵션) | `auth/none.go`, `cmd/root.go` |
| proxy 인증 | 지정한 HTTP 헤더의 사용자명을 신뢰 | `auth/proxy.go` |
| 회원가입 | 전역 설정에서 허용한 경우에만. 기본값으로 계정 생성, 홈 디렉터리 생성. 리눅스 계정은 만들지 않음 | `http/auth.go` (`signupHandler`) |
| 토큰 | JWT HS256, 기본 1시간, "로그인 유지" 시 30일. `X-Auth` 헤더·`auth` 쿼리·`auth` 쿠키 중 하나로 전달. 만료 임박·사용자 정보 변경 시 갱신 안내 헤더 | `http/auth.go`, `frontend/src/utils/auth.js` |
| 로그인 시 계정 검사 | admin 외에는 계정 만료일·잠금 상태를 리눅스에서 확인해 만료/잠금이면 로그인 거부 | `http/auth.go` (`loginHandler`) |
| 비밀번호 만료 경고 | `/api/pvc`로 비밀번호 만료·경고 시점을 조회해 만료 시 설정 화면으로 강제 이동 | `http/auth.go` (`passwdValidPeriodCheckHandler`), `frontend/src/router/index.js` |
| 초기 관리자 | DB가 없으면 빠른 설정으로 관리자 자동 생성. 비밀번호 미지정 시 기본값 사용 (3장) | `cmd/root.go` (`quickSetup`) |

### 2.8 CLI 명령

서버 기동이 기본 명령이며, 나머지는 DB를 직접 다루는 관리 도구다. 근거는
`cmd/` 아래 각 파일이다.

| 명령 | 내용 | 근거 |
|---|---|---|
| `기존 CLI` (기본) | 서버 기동. DB가 없으면 빠른 설정(관리자 생성) 후 기동 | `cmd/root.go` |
| `기존 CLI config init/set/cat/export/import` | DB 초기화, 설정 변경·조회·파일로 내보내기/가져오기 | `cmd/config*.go` |
| `기존 CLI users add/ls/find/update/rm/export/import` | 웹 사용자 관리. 비밀번호는 인자로 전달. 리눅스 계정은 건드리지 않음 | `cmd/users*.go` |
| `기존 CLI rules add/ls/rm` | 전역 또는 사용자별 경로 규칙 관리 | `cmd/rules*.go`, `cmd/rule_rm.go` |
| `기존 CLI cmds add/ls/rm` | 이벤트 훅 명령 관리 | `cmd/cmds*.go` |
| `기존 CLI hash <비밀번호>` | bcrypt 해시 출력 | `cmd/hash.go` |
| `기존 CLI docs` | CLI 문서 생성 | `cmd/docs.go` |
| `기존 CLI upgrade` | 구버전 설정/DB 업그레이드 | `cmd/upgrade.go`, `storage/bolt/importer/` |
| `기존 CLI version` | 버전 출력 | `cmd/version.go` |

## 3. 보안 결함 목록

아래는 소스에서 직접 확인한 것만 적는다. 심각도는 "웹 요청 하나로 서버
전체가 넘어가는가"를 기준으로 매겼다.

### 3.1 구조적 결함

| # | 결함 | 근거 | 영향 |
|---|---|---|---|
| 1 | 웹서버 전체를 root로 실행. 시작 스크립트가 `sudo로 기존 실행 파일 ...`로 띄우고, 파일·인증·정적 서빙까지 전부 root 권한 | `기존 시작 스크립트:21` | 어떤 취약점이든 곧바로 root 장악. 파일 scope 제한도 root 앞에서는 무의미 |
| 2 | 임의 명령 실행이 기본 기능. 내장 셸은 명령 문자열을 `sh -c`로 실행하고, admin은 root, 일반 사용자는 `sudo -u <본인>`으로 실행 | `http/commands.go:116-125` | execute 권한이 있는 계정이 탈취되면 곧바로 셸 획득 |
| 3 | 명령 제한이 기본 꺼짐. `--disable-cmd-limit` 플래그 값을 그대로 `EnableCmdLimit`에 넣어, 플래그를 주지 않으면 제한이 없고, 제한을 켜려면 이름과 반대로 "disable" 플래그를 줘야 함 | `cmd/root.go:281`, `http/commands.go:71-88` | 사용자별 허용 명령 목록이 기본 상태에서는 동작하지 않음 |
| 4 | 신규 사용자 기본 권한이 전부 허용. 빠른 설정 기본값이 execute/create/rename/modify/delete/share/download 모두 true | `cmd/root.go:348-356` | 가입·생성된 모든 계정이 처음부터 셸 실행 가능 |

### 3.2 셸 문자열 조립 지점 (`sh -c`)

사용자 입력이 셸 문자열에 그대로 이어 붙는 지점이다. 따옴표·세미콜론·
`$(...)` 등을 넣으면 임의 명령이 root로 실행된다.

| 위치 | 조립 내용 | 주입 가능한 입력 |
|---|---|---|
| `http/users.go:453` | `echo <사용자명>:<비밀번호> \| chpasswd` | 비밀번호 (사용자 생성 시 관리자가 입력, 그러나 비밀번호에 셸 메타문자가 있으면 깨지거나 실행됨) |
| `http/users.go:549` | 위와 동일 (사용자 수정 시) | 비밀번호 |
| `http/commands.go:125` | 명령 전체를 join해 `sh -c` 실행 | 콘솔 입력 전체 (기능 자체가 명령 실행) |
| `http/resource.go:105` | `chown -R <사용자>:<사용자> '<scope+경로>'` | 파일 경로 (작은따옴표 포함 파일명) |
| `runner/runner.go:69` | `chown -R ... '<경로>'` | 업로드·저장·복사·이름변경 경로 |
| `runner/runner.go:79` | `chown -R ... '<scope/첫 디렉터리>'` | 업로드 경로의 첫 디렉터리명 |
| `http/auth.go:127,229` | `chage -l <사용자명> \| grep ...` | 사용자명 |
| `http/users.go:169` | `chage -l <사용자명> \| grep ...` | 사용자명 |

인자 배열로 실행하는 지점도 있다. `useradd`/`usermod`/`userdel -r`/
`gpasswd`/`passwd`/`groups`/`df`(`http/users.go`), `groupadd`/`groupdel`
(`groups/groups.go:191,206`), 이벤트 훅(`runner/runner.go:128`)은 셸을
거치지 않는다. 다만 사용자명·셸·만료일·그룹명·scope에 대한 형식 검증이
없어, `-`로 시작하는 값 등으로 옵션 주입이 가능한지는 미확인이다. 검증
없이 root 명령의 인자가 된다는 사실 자체는 확인된다.

### 3.3 비밀번호 처리

| # | 결함 | 근거 |
|---|---|---|
| 1 | 비밀번호 평문이 `sh -c` 문자열에 포함됨. 프로세스 목록(`ps`)에 그대로 노출되고, 셸 메타문자가 있으면 명령 주입 또는 비밀번호 변형 발생 | `http/users.go:453,549` |
| 2 | 비밀번호 힌트를 저장하고 API로 반환함. 앞 2자 + `*` + 뒤 2자 형태로, 사용자 조회 응답에 `passwordHint`가 포함됨 (비밀번호 해시는 비우지만 힌트는 남음) | `users/password.go` (`HintPwd`), `http/users.go:114,232` |
| 3 | 초기 관리자 기본 비밀번호가 소스에 고정됨. DB가 없을 때 비밀번호를 지정하지 않으면 `admin` 계정이 알려진 기본 비밀번호로 생성됨. 변경 강제 없음 | `cmd/root.go:50-51,394-396` |
| 4 | 본인 비밀번호 변경 경로에서 힌트 문자열을 해시해 저장하는 오류. `Password = HintPwd(...)` 후 그 값을 다시 `HashPwd`하므로, 변경한 비밀번호로는 다시 로그인할 수 없음 (리눅스 비밀번호는 평문으로 정상 변경됨) | `http/users.go:517-518` |
| 5 | 웹SSH 비밀번호를 평문으로 세션에 보관함. `/ssh/auth`가 받은 비밀번호를 express-session에 그대로 저장 | `webssh2/server/app.js` (`/ssh/auth`), `webssh2/server/socket.js:229` |
| 6 | 비밀번호 정책이 없음. 최소 길이·복잡도 검사가 소스에 없음 (힌트 생성 시 7자 미만이면 `INVALID_PASSWORD` 표기만 함) | `users/password.go`, `http/users.go` |

웹 계정 비밀번호 해시 자체는 bcrypt 기본 비용으로 저장되며
(`users/password.go`), 공유 링크 비밀번호도 bcrypt 해시다
(`http/share.go`). 이 부분은 적절하다.

### 3.4 인증·세션·전송

| # | 결함 | 근거 |
|---|---|---|
| 1 | JWT를 쿼리 파라미터(`?auth=`)로도 받음. URL이 로그·브라우저 기록에 남음 | `http/auth.go:57-60` |
| 2 | 토큰 쿠키를 자바스크립트가 설정하며 `HttpOnly`·`Secure`·`SameSite` 속성이 없음. XSS 시 토큰 탈취 가능 | `frontend/src/utils/auth.js:15` |
| 3 | "로그인 유지" 시 토큰 수명 30일, 서버 측 폐기 수단 없음. 사용자 정보가 바뀌면 갱신 안내만 함 | `http/auth.go:20-23,82-88` |
| 4 | JWT 서명 키가 DB에 저장됨. DB 파일이 유출되면 토큰 위조 가능. 키 자체는 512비트 난수로 생성됨 | `settings/settings.go`, `storage/bolt/` |
| 5 | 기본 실행이 평문 HTTP. TLS는 인증서·키를 지정했을 때만 켜지고(TLS 1.2 이상), 시작 스크립트는 지정하지 않음. 호스트 IP에 바인딩해 외부 노출 | `cmd/root.go:164-183`, `기존 시작 스크립트:21` |
| 6 | 로그인 시도 제한이 없음. reCAPTCHA는 선택 사항이며 기본 꺼짐 | `auth/json.go`, `cmd/config.go` |
| 7 | noauth·proxy 인증 방식이 존재함. proxy는 헤더를 무조건 신뢰하므로, 프록시 없이 직접 노출되면 헤더 위조로 임의 사용자 로그인 가능 | `auth/none.go`, `auth/proxy.go` |
| 8 | 회원가입을 켜면 누구나 계정 생성 가능하고, 기본 권한이 전부 허용이라 셸까지 열림. 리눅스 계정은 없어 `sudo -u`는 실패하겠지만 root 프로세스의 파일 접근은 scope 안에서 가능 | `http/auth.go` (`signupHandler`), `cmd/root.go` 기본값 |
| 9 | CORS 설정이 없음. `Access-Control-*` 헤더를 내보내지 않으므로 교차 출처 읽기는 브라우저가 막지만, 이는 의도된 방어가 아니라 부재에 가까움. CSP는 `default-src 'self'`로 설정됨 | `http/http.go:26-31` (전수 검색 결과 CORS 헤더 없음) |
| 10 | 웹SSH 세션 비밀값이 설정 파일에 고정 문자열로 박혀 있고, socket.io origins가 `*:*`, 리스닝이 `0.0.0.0:8383` | `webssh2/config.json` |
| 11 | 웹SSH가 임의 호스트로 SSH 접속을 중계함. 호스트를 URL로 지정할 수 있고 허용 서브넷 기본값이 비어 있어, 내부망 SSH 스캐닝·중계에 악용 가능. 호스트 키 검증 코드가 주석 처리됨 | `webssh2/server/app.js` (`/ssh/host/:host?`), `webssh2/server/socket.js:16,72-99,222` |
| 12 | 웹SSH 기본 인증이 비활성화됨 (`basicAuth` 주석 처리). 기존 제품 로그인과 연동되지 않아 8383 포트는 별도 자격증명만으로 접근 가능 | `webssh2/server/app.js` |

### 3.5 그 외 확인한 결함

| # | 결함 | 근거 |
|---|---|---|
| 1 | 공유 링크 삭제에 소유자 검사가 없음. share 권한이 있는 사용자는 해시만 알면 남의 공유도 삭제 가능 | `http/share.go:71-81` |
| 2 | 공유 해시가 6바이트(48비트) 난수. 비밀번호 없는 공유는 해시 추측이 현실적인 위협 | `http/share.go:95-101` |
| 3 | 사용자 삭제가 본인에게도 허용되고 `userdel -r`로 홈까지 지움. 확인 절차는 화면에만 있음 | `http/users.go:236-265` |
| 4 | 계정 생성·수정 시 DB 저장과 리눅스 명령이 원자적이지 않음. `useradd`가 실패해도 DB 계정은 남고, 반대도 마찬가지. 오류는 로그에만 남음 | `http/users.go:309-466` |
| 5 | `/etc/passwd`·`/etc/group`·`chage`·`passwd -S` 출력을 공백·콜론 분리로 파싱하고 인덱스로 접근함. 형식이 예상과 다르면 패닉 가능 (실행 확인은 미확인) | `groups/groups.go`, `http/auth.go`, `http/users.go`, `users/storage.go` |
| 6 | 종료 스크립트가 `ps`에서 찾은 PID를 `kill -9`로 죽임. 이름이 겹치는 다른 프로세스까지 죽일 수 있음 | `기존 종료 스크립트` |
| 7 | 오래된 의존성. Go 1.16, Vue 2.6, jwt-go v3.2.0(유지보수 중단 계열), express 4.17 등 2021년 전후 버전이 고정됨 | `go.mod`, `frontend/package.json`, `webssh2/package.json` |
| 8 | 감사 로그가 없음. 변경 작업은 일반 로그 파일에 일부만 남고, 누가 무엇을 했는지 추적할 수 없음 | 전수 검색 결과 감사 기능 없음 |
| 9 | 파일 업로드 크기 제한이 소스에 없음. root 프로세스가 디스크를 채울 수 있음 | `http/resource.go` (POST) |

## 4. SUNSET Linux Manager와의 대조

새 제품은 기능을 유지하되 권한 구조를 바꾼다. 콘솔/API는 비특권 전용
계정으로만 돌고(root 실행 거부), root가 필요한 작업만 호스트의 특권
에이전트가 Unix 소켓 + 허용목록 + 입력 검증으로 처리한다. 임의 명령 실행
API는 없고, `sh -c` 문자열 조립은 전면 금지되며, 비밀번호는 표준입력으로만
전달된다. 근거는 `docs/architecture.md`, `docs/security.md`,
`docs/api-contract.md`다.

| 기능 | 기존 제품 | SUNSET Linux Manager | 구분 |
|---|---|---|---|
| 실행 권한 | 웹서버 전체 root (`sudo`) | 콘솔/API 비특권, root 작업은 특권 에이전트만 | 개선 |
| 파일 목록/검색/정렬 | scope 안 목록, 이름 검색, `type:` 조건 | 범위 jail 안 목록, 검색·정렬·페이지네이션 | 유지·개선 |
| 업로드/다운로드 | 업로드, 압축 다운로드 7종 | 업로드, 단일 파일 다운로드 (폴더 압축은 계약에 없음) | 유지 (압축 축소) |
| 이동/복사/이름변경/삭제 | PATCH 액션, 충돌 처리 | rename/copy/move/delete API | 유지 |
| 편집/미리보기 | Ace 에디터, 이미지 썸네일·오디오·비디오·PDF | 텍스트 편집(1MB 제한), 이미지/텍스트 인라인 미리보기 | 유지 (범위 축소) |
| 공유 링크 | 만료·비밀번호, 48비트 해시, 소유자 검사 없는 삭제 | 만료·비밀번호, 다운로드 횟수 기록, 공개 페이지 | 유지·개선 |
| 사용자 관리 | 웹 계정과 리눅스 계정 동시 생성/수정/삭제, 만료·잠금·그룹·셸 | 콘솔 계정과 리눅스 계정을 분리. 리눅스 계정은 에이전트 경유로 생성/수정/삭제·비밀번호·잠금 | 개선 |
| 그룹 관리 | `/etc/group` 파싱, groupadd/groupdel, 멤버는 사용자 수정에서 | 에이전트 경유 목록/생성/삭제/멤버 추가·제거 | 유지·개선 |
| 권한 체계 | 사용자별 권한 8종 불리언 | 역할(admin/operator/viewer) + 권한 코드 12종, 메뉴·라우트·API 통일 | 개선 |
| 경로 규칙 | 전역/사용자 허용·차단 규칙, 숨김 파일 | 범위 jail + 심볼릭 링크 탈출 차단으로 대체 | 제거·대체 |
| 내장 셸 (임의 명령) | `sh -c` 임의 명령, admin은 root | 없음. 임의 명령 실행 API 자체가 없음 | 제거 |
| 웹 콘솔 | 별도 webssh2 프로세스, SSH 비밀번호 재입력, 임의 호스트 중계 | 에이전트 PTY 세션, 본인 리눅스 계정으로만 접속 | 개선 |
| 이벤트 훅 명령 | 파일 작업 전후 임의 명령 실행 | 없음 | 제거 |
| 인증 | JWT (헤더/쿼리/쿠키), noauth/proxy, 회원가입 | 불투명 세션 httpOnly 쿠키, 회원가입 없음, 콘솔 계정은 관리자 관리 | 개선 |
| 비밀번호 | 평문 셸 조립, 힌트 저장·노출, 기본 관리자 비밀번호 고정 | 표준입력 전달, 로그 미기록, 힌트 없음 | 개선 |
| 설정 | 전역 설정·브랜딩·사용자 기본값·셸 접두 명령 | 사이트 이름·터미널 사용 여부·세션 시간 | 축소 |
| 데이터베이스 | BoltDB 단일 파일 | SQLite(WAL) 단일 볼륨 | 교체 |
| 감사 | 없음 | 모든 변경 작업 감사 로그, 조회 화면 | 신규 |
| 대시보드 | 없음 | 호스트 상태·계정/그룹/공유 수·최근 감사 | 신규 |
| CLI 관리 도구 | config/users/rules/cmds 등 다수 | serve/agent/version/hash 서브커맨드만 | 축소 |
| 배포 | 빌드 스크립트 + 수동 실행, systemd 없음 | Go 단일 바이너리 + systemd 설치(기본), Podman/Quadlet/Kubernetes(보조) | 개선 |
| 다국어/테마 | ko/en, 다크 테마 | KO/EN, 다크/라이트/선셋 스킨 | 유지·개선 |
| 데모 모드 | 없음 (실계정만) | mock 에이전트로 가상 계정 체험, 배지 표시 | 신규 |

권한 분리 구조의 핵심 변화는 다음과 같다.

1. 웹 계층이 탈취돼도 root가 되지 않는다. 콘솔/API는 전용 비특권 계정으로
   돌고, 파일 작업은 범위 jail 안에서만 수행된다.
2. root 작업은 허용목록으로만 수행된다. 에이전트는 사용자/그룹/비밀번호/
   소유권/터미널 세션처럼 정해진 작업만 받고, 이름 형식·셸 허용목록·홈
   경로 패턴·소유권 허용 루트를 검증한다. 임의 명령을 받는 통로가 없다.
3. 셸이 사라진다. 외부 명령은 인자 배열로만 실행하고, 비밀번호는
   표준입력으로만 전달하므로 프로세스 목록 노출과 메타문자 주입이 함께
   없어진다.
4. 터미널은 본인 계정으로만 열린다. SSH 비밀번호를 다시 받아 임의
   호스트로 중계하는 대신, 로그인한 콘솔 계정에 연결된 리눅스 계정의
   PTY 세션을 에이전트가 제공한다.

## 5. 마이그레이션 안내

### 5.1 무엇이 어디에 있는가

기존 제품의 데이터는 세 곳에 나뉘어 있다.

| 데이터 | 위치 | 이전 여부 |
|---|---|---|
| 리눅스 계정·그룹·비밀번호·만료/잠금 | 호스트 `/etc/passwd`, `/etc/group`, `/etc/shadow` | 그대로 유지. 새 제품 에이전트가 같은 호스트를 관리하면 즉시 보임 |
| 사용자 파일 | 각 계정 홈 디렉터리 (기본 `/home/<사용자명>`) | 그대로 유지. 파일 범위 설정만 맞추면 됨 |
| 웹 계정·권한·규칙·공유·설정·JWT 키 | BoltDB 파일 기존 DB 파일 | 자동 이전 도구 없음. 아래 방법으로 수동 재구성 |

BoltDB 내용을 직접 옮기는 경로는 제공되지 않는다. 스키마가 다르고(웹
계정과 리눅스 계정의 동일시, 권한 8종 불리언, 경로 규칙 등), 비밀번호
힌트와 JWT 키처럼 옮기면 안 되는 값도 들어 있다. 현실적인 방법은
"호스트 자산은 그대로 두고, 콘솔 계정만 새로 만드는" 것이다.

### 5.2 권장 절차

1. **백업**: 기존 DB 파일, `기존 로그 파일`, webssh2 설정, 그리고 `/etc/passwd`·
   `/etc/group`·`/etc/shadow` 사본을 보관한다. 기존 제품은 종료 스크립트가
   `kill -9`를 쓰므로, DB 파일 복사 전에는 프로세스를 먼저 멈추는 편이
   안전하다.
2. **현황 파악**: 기존 제품 사용자 목록 화면 또는 `기존 CLI users ls`로 웹 계정과
   권한을, `기존 CLI config cat`으로 전역 설정을 기록한다. 공유 링크 목록도
   함께 적어 둔다. 이 CLI는 DB만 읽으며 리눅스 계정을 건드리지 않는다.
3. **새 제품 설치**: 단일 바이너리를 호스트에 설치한다
   (`./install.sh` 또는 `sudo scripts/host-install.sh`). serve는 비특권,
   agent만 root systemd 서비스로 등록되고 `AGENT_MODE=host`가 고정된다.
   파일 범위를 기존 홈 디렉터리 구조에 맞춘다.
4. **콘솔 계정 재생성**: 관리자 계정을 새로 만들고, 기존 사용자는 역할
   (admin/operator/viewer)에 맞춰 콘솔 계정을 다시 만든다. 각 콘솔 계정에
   기존 리눅스 계정명을 연결하면 파일 범위와 터미널이 기존 자산에 닿는다.
   비밀번호는 새로 정하게 한다. 기존 제품의 bcrypt 해시를 옮겨 심는 방법은
   제공되지 않으며, 힌트가 노출됐던 이력이 있어 재사용하지 않는 편이
   낫다.
5. **공유 링크 재발급**: 기존 공유 해시는 이전되지 않는다. 필요한 공유만
   새 제품에서 다시 만들고, 기존 링크는 만료된 것으로 안내한다.
6. **전환과 정리**: 새 제품에서 계정·그룹·파일·터미널이 보이는지 확인한
   뒤 기존 제품 프로세스(8282)와 webssh2(8383)를 내리고, 방화벽에서 두 포트를
   닫는다. 기존 DB 파일 백업은 일정 기간 보관 후 삭제한다.

### 5.3 주의사항

- **기본 관리자 비밀번호**: 기존 제품을 빠른 설정으로 설치하고 비밀번호를 바꾸지
  않았다면, 알려진 기본 비밀번호로 root 웹서버가 열려 있던 셈이다. 전환을
  계기로 호스트 계정 비밀번호를 점검하고, 필요하면 교체한다.
- **비밀번호 힌트 노출**: 사용자 조회 API가 힌트(앞뒤 2자)를 반환했으므로,
  관리자 계정이 탈취된 적이 있다면 전 사용자 비밀번호 교체를 검토한다.
- **sshd 설정**: 웹 콘솔을 위해 `PasswordAuthentication yes`를 켜 두었다면,
  새 제품은 SSH 비밀번호 인증이 필요 없으므로 원래 정책으로 되돌릴 수
  있다. `PermitRootLogin`도 함께 점검한다.
- **admin 계정**: 기존 제품의 `admin`은 리눅스 계정이 아니다. 같은 이름의
  리눅스 계정이 호스트에 따로 있는지 확인하고 혼동하지 않는다.
- **홈 디렉터리 소유권**: 기존 제품은 파일 작업 후 `chown -R`로 소유권을
  맞췄으나, 실패하면 로그만 남겼다. 전환 전에 홈 디렉터리 소유권을
  한 번 점검한다.
- **회원가입 계정**: 회원가입으로 만든 계정은 리눅스 계정이 없을 수
  있다. 콘솔 계정 재생성 대상에서 제외하거나, 리눅스 계정을 새로 만들어
  연결한다.
- **이벤트 훅·경로 규칙**: 새 제품에는 대응 기능이 없다. 훅으로 돌리던
  후처리(백업, 변환 등)가 있다면 cron이나 별도 스크립트로 옮긴다.

## 6. 라이선스 주의

| 대상 | 라이선스 | 비고 |
|---|---|---|
| 기존 제품 자체 (기존 저장소) | 미지정 | LICENSE 파일이 없고 GitHub 라이선스 조회도 404. 저작권자 본인의 저장소이지만, 제3자가 코드를 재사용할 근거는 명시돼 있지 않음 |
| 기반 filebrowser | Apache-2.0 | 기존 제품이 골격을 가져온 프로젝트. Apache-2.0은 저작권·라이선스 고지 유지와 변경 사항 표기를 조건으로 사용·수정·배포를 허용함 |
| 기반 webssh2 | MIT | `webssh2/package.json`은 "SEE LICENSE IN FILE"로 표기하나, 기존 제품 저장소 안에 해당 LICENSE 파일이 없음. 원본 프로젝트는 MIT로 배포됨 |
| SUNSET Linux Manager | Apache-2.0 | 새 저장소의 `LICENSE` 파일 기준 |

주의할 점은 두 가지다.

첫째, 기존 제품 저장소에는 filebrowser(Apache-2.0)와 webssh2(MIT)에서 가져온
코드가 섞여 있는데, 원본 라이선스 파일과 고지가 함께 들어 있지 않다.
기존 제품 코드를 그대로 복사해 재배포하면 원본 라이선스의 고지 유지 의무를
어길 수 있다. 특히 webssh2 디렉터리는 원본 구조가 거의 그대로 남아
있으므로, 통째로 가져다 쓰는 일은 피해야 한다.

둘째, SUNSET Linux Manager는 기존 제품 코드를 복사하지 않고 재구현한다.
Go 단일 바이너리(서버·에이전트 서브커맨드, React 콘솔 내장)로 새로
작성하며, 사용하는 오픈소스는 MIT/Apache-2.0 계열만 허용한다
(`docs/architecture.md`, `docs/licenses.md`). 이 문서가 남기는 것은 기능 목록과 결함 분석이며,
옛 소스의 표현을 옮겨 적지 않는다. 기능 자체(파일 관리, 계정 관리 같은
아이디어)는 라이선스 대상이 아니므로, 같은 기능을 새 코드로 구현하는
것은 문제 되지 않는다.

## 부록. 분석 범위와 한계

- 확인한 것: `main` 브랜치 트리 290개 파일 목록, 텍스트 소스 236개 파일
  전문 판독, 저장소 메타데이터(공개 여부, 브랜치, 언어 구성, 라이선스
  부재).
- 확인하지 않은 것: 실제 실행 동작, `init_echo_base` 브랜치 내용, 이미지·
  폰트·번들 파일 내용, 심볼릭 링크 범위 탈출 여부, 옵션 주입 가능 여부,
  파싱 패닉의 실제 발생 여부. 이들은 실행 검증이 필요한 항목으로, 옛
  코드를 실행하지 않는다는 분석 원칙에 따라 미확인으로 남긴다.
- 줄 번호는 분석 시점 `main`(`85ea697`) 기준이다.
