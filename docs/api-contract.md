# API 계약 (서버/콘솔/에이전트 공통)

기준 주소: 콘솔+API `http://localhost:3300`, API 접두사 `/api`.
인증: `slm_session` httpOnly 쿠키(불투명 세션). 오류 응답: `{ "error": "메시지", "code": "CODE" }`.

서버와 에이전트는 Go 단일 바이너리 `sunset-linux-manager`의
서브커맨드입니다. `serve`가 이 문서의 HTTP API와 내장 콘솔을,
`agent`가 아래 내부 API를 제공합니다. `version`은 버전 출력,
`hash`는 비밀번호 bcrypt 해시 출력입니다.

## 인증/계정

- `POST /api/auth/login` `{username,password}` → `{user}` (user: id, username, displayName, role, linuxUsername, permissions[])
- `POST /api/auth/logout` → `{ok:true}`
- `GET /api/auth/me` → `{user, agent:{mode,ok}, settings:{terminalEnabled,siteName}}`
- `POST /api/auth/password` `{currentPassword,newPassword}` → `{ok:true}`
- `GET /api/accounts` (accounts.write) / `POST /api/accounts` / `PATCH /api/accounts/:id` / `DELETE /api/accounts/:id`

## 대시보드

- `GET /api/dashboard` → `{system:{hostname,platform,release,arch,uptimeSec,loadavg,cpuCount,memory:{total,free,used},disk:{total,free,used,path}}, agent:{mode,ok,version}, counts:{linuxUsers,groups,shares,auditToday}, recentAudit:[...]}`

## 파일 (범위 jail, 경로는 범위 기준 상대경로, ""=루트)

- `GET /api/files?path=&q=&sort=name|size|mtime&order=asc|desc&page=&pageSize=` → `{path,parent,total,items:[{name,path,type:"dir"|"file",size,mtime,ext}]}`
- `GET /api/files/content?path=` → `{path,content,size}` (텍스트, 1MB 제한)
- `PUT /api/files/content` `{path,content}` → `{ok:true}`
- `POST /api/files/mkdir` `{path}` / `POST /api/files/rename` `{from,to}` / `POST /api/files/copy` `{from,to}` / `POST /api/files/move` `{from,to}`
- `DELETE /api/files?path=` → `{ok:true}`
- `POST /api/files/upload?path=` multipart `file` → `{ok:true,name,size}`
- `GET /api/files/download?path=` → 파일 스트림 (폴더는 zip 없이 400)
- `GET /api/files/preview?path=` → 이미지/텍스트 인라인 스트림

## 공유

- `GET /api/shares` → `{items:[{id,path,token,expiresAt,hasPassword,downloads,createdAt,url}]}`
- `POST /api/shares` `{path,expiresInDays?,password?}` / `DELETE /api/shares/:id`
- `GET /s/:token` 공개 다운로드 페이지(HTML), `POST /s/:token/download` `{password?}` → 파일

## 리눅스 사용자/그룹 (에이전트 경유)

- `GET /api/linux-users?q=&page=&pageSize=` → `{total,items:[{username,uid,gid,home,shell,groups[],locked,expiresAt}]}`
- `POST /api/linux-users` `{username,password?,shell,groups[]}` / `PATCH /api/linux-users/:name` `{shell?,groups?,locked?}` / `DELETE /api/linux-users/:name?removeHome=`
- `POST /api/linux-users/:name/password` `{password}`
- `GET /api/linux-groups` → `{items:[{name,gid,members[]}]}` / `POST /api/linux-groups` `{name}` / `DELETE /api/linux-groups/:name`
- `POST /api/linux-groups/:name/members` `{username}` / `DELETE /api/linux-groups/:name/members/:username`

## 터미널 (콘솔 내장 xterm.js + WebSocket, 팝업/iframe/별도 포트 없음)

- `POST /api/terminal/sessions` `{cwd?,cols?,rows?}` → `{id,username,cwd}`
  (본인 linuxUsername으로만, 없으면 400. cwd는 파일 범위 기준 상대경로로
  파일 매니저의 '여기서 터미널 열기' 연동에 쓰입니다)
- `WS /api/terminal/sessions/:id/ws` 쿠키 인증 + 소유자만.
  보냄 `{type:"input",data}` / `{type:"resize",cols,rows}` / `{type:"ping"}`,
  받음 `{type:"ready",username,cwd}` / `{type:"output",data}` /
  `{type:"exit",code}` / `{type:"error",message}` / `{type:"pong"}`
- `DELETE /api/terminal/sessions/:id` → `{ok:true}` (종료 + 감사 로그)
- 멀티 세션 탭, 창 크기 자동 조정, 복사/붙여넣기, 제품 내 전체화면,
  재연결, 스킨 연동 테마를 콘솔이 제공합니다.

## 감사/설정

- `GET /api/audit?q=&action=&page=&pageSize=` → `{total,items:[{id,at,actor,action,target,detail,ip}]}`
- `GET /api/settings` / `PUT /api/settings` `{siteName,terminalEnabled,sessionHours}`

## 헬스

- `GET /api/health` → `{ok:true, agent:{mode,ok,pty}}`
  (`agent.ok`가 false면 에이전트 연결 이상입니다. 스모크 테스트가 검사합니다)

## 2차 고도화 API

- `GET /api/auth/config` → `{demoMode}`
- `GET /api/system/metrics` (dashboard.read) → CPU/메모리/디스크/네트워크/부하
- 파일: `GET /api/files/search?q=&path=`, `POST /api/files/bulk`,
  `POST /api/files/zip`, `POST /api/files/unzip`,
  `GET /api/files/checksum?path=`, `GET /api/files/properties?path=`,
  `POST /api/files/chmod`, 업로드 덮어쓰기는 `?overwrite=1`만 허용(기본 409),
  다운로드 Range/ETag 지원, 폴더 다운로드는 zip 스트림
- 휴지통: `GET /api/trash`, `POST /api/trash/:id/restore`,
  `DELETE /api/trash/:id`, `POST /api/trash/empty` (`DELETE /api/files`는 휴지통 이동)
- 서비스: `GET /api/services`, `POST /api/services/:unit/start|stop|restart`,
  `GET /api/services/:unit/logs?lines=` (services.read/write)
- 프로세스: `GET /api/processes`, `DELETE /api/processes/:pid`
  (processes.read/write)
- 감사: `GET /api/audit/export.csv` (audit.read, 필터 동일)
- 세션: `GET /api/auth/sessions`, `DELETE /api/auth/sessions/others`
- 2단계 인증: `POST /api/auth/totp/setup|enable|disable`,
  로그인 시 필요하면 `401 {code:"TOTP_REQUIRED"}`, 로그인 본문 `totp` 허용

## 에이전트 내부 API (Unix 소켓, `x-agent-token` 헤더)

- `GET /health` `{ok,mode,version}` / `GET /system`
- `GET /users`, `POST /users`, `PATCH /users/:name`, `DELETE /users/:name`, `POST /users/:name/password`
- `GET /groups`, `POST /groups`, `DELETE /groups/:name`, `POST /groups/:name/members`, `DELETE /groups/:name/members/:username`
- `POST /terminal/sessions {username}`, `POST /terminal/sessions/:id/input`, `GET /terminal/sessions/:id/output?since=`, `DELETE /terminal/sessions/:id`
