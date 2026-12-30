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

## 터미널 (에이전트 세션 프록시, 폴링)

- `POST /api/terminal/sessions` → `{id,username}` (본인 linuxUsername, 없으면 400)
- `POST /api/terminal/sessions/:id/input` `{data}` → `{ok:true}`
- `GET /api/terminal/sessions/:id/output?since=0` → `{data,next,alive}`
- `DELETE /api/terminal/sessions/:id` → `{ok:true}`

## 감사/설정

- `GET /api/audit?q=&action=&page=&pageSize=` → `{total,items:[{id,at,actor,action,target,detail,ip}]}`
- `GET /api/settings` / `PUT /api/settings` `{siteName,terminalEnabled,sessionHours}`

## 에이전트 내부 API (Unix 소켓, `x-agent-token` 헤더)

- `GET /health` `{ok,mode,version}` / `GET /system`
- `GET /users`, `POST /users`, `PATCH /users/:name`, `DELETE /users/:name`, `POST /users/:name/password`
- `GET /groups`, `POST /groups`, `DELETE /groups/:name`, `POST /groups/:name/members`, `DELETE /groups/:name/members/:username`
- `POST /terminal/sessions {username}`, `POST /terminal/sessions/:id/input`, `GET /terminal/sessions/:id/output?since=`, `DELETE /terminal/sessions/:id`
