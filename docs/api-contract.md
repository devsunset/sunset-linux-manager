# API 계약 (서버/콘솔/에이전트 공통)

기준 주소: 콘솔+API `http://localhost:3300`, API 접두사 `/api`.
인증: `slm_session` httpOnly 쿠키(불투명 세션). 오류 응답: `{ "error": "메시지", "code": "CODE" }`.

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

## 에이전트 내부 API (Unix 소켓, `x-agent-token` 헤더)

- `GET /health` `{ok,mode,version}` / `GET /system`
- `GET /users`, `POST /users`, `PATCH /users/:name`, `DELETE /users/:name`, `POST /users/:name/password`
- `GET /groups`, `POST /groups`, `DELETE /groups/:name`, `POST /groups/:name/members`, `DELETE /groups/:name/members/:username`
- `POST /terminal/sessions {username}`, `POST /terminal/sessions/:id/input`, `GET /terminal/sessions/:id/output?since=`, `DELETE /terminal/sessions/:id`
