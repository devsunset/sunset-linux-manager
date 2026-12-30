package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Node판 routes-terminal.ts: 콘솔 내장 xterm.js + WebSocket.
// 브라우저-서버 구간은 WebSocket, 서버-에이전트 구간은 짧은 간격 폴링 브리지다.
// WS 연결 종료 시 세션은 유지되어 재연결할 수 있고, DELETE 시에만 종료된다.

const (
	wsPollInterval  = 50 * time.Millisecond
	wsMaxPayload    = 128 * 1024
	wsMaxInputBytes = 64 * 1024
)

type terminalSocket struct {
	conn *websocket.Conn
	mu   sync.Mutex
}

func (s *terminalSocket) send(ctx context.Context, message map[string]any) {
	raw, err := json.Marshal(message)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_ = s.conn.Write(writeCtx, websocket.MessageText, raw)
}

func (s *terminalSocket) close(code websocket.StatusCode, reason string) {
	_ = s.conn.Close(code, reason)
}

type agentTerminalOutput struct {
	Data         string `json:"data"`
	Next         int64  `json:"next"`
	Alive        bool   `json:"alive"`
	ExitCode     *int   `json:"exitCode"`
	DroppedBytes int64  `json:"droppedBytes"`
}

func (a *app) closeTerminalSession(id string) {
	a.terminalMu.Lock()
	delete(a.terminalSessions, id)
	sockets := a.terminalSockets[id]
	delete(a.terminalSockets, id)
	a.terminalMu.Unlock()
	for socket := range sockets {
		socket.send(context.Background(), map[string]any{"type": "exit", "code": nil})
		socket.close(websocket.StatusNormalClosure, "terminal closed")
	}
	_, _, _ = a.agent.call(context.Background(), http.MethodDelete,
		"/terminal/sessions/"+encodePathSegment(id), nil)
}

// closeTerminalsForAccount는 비밀번호 변경/계정 삭제 시 세션을 무효화한다.
func (a *app) closeTerminalsForAccount(accountID int64) {
	a.terminalMu.Lock()
	var ids []string
	for id, owner := range a.terminalSessions {
		if owner.accountID == accountID {
			ids = append(ids, id)
		}
	}
	a.terminalMu.Unlock()
	for _, id := range ids {
		a.closeTerminalSession(id)
	}
}

// closeAllTerminals는 설정에서 터미널을 끌 때 모든 세션을 종료한다.
func (a *app) closeAllTerminals() {
	a.terminalMu.Lock()
	ids := make([]string, 0, len(a.terminalSessions))
	for id := range a.terminalSessions {
		ids = append(ids, id)
	}
	a.terminalMu.Unlock()
	for _, id := range ids {
		a.closeTerminalSession(id)
	}
}

func (a *app) assertSessionOwner(account *accountRow, id string) (terminalSessionOwner, error) {
	a.terminalMu.Lock()
	defer a.terminalMu.Unlock()
	session, ok := a.terminalSessions[id]
	if !ok || session.accountID != account.id {
		return session, notFound("터미널 세션을 찾을 수 없습니다.")
	}
	return session, nil
}

func (a *app) handleTerminalCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	if value, _ := a.db.getSetting("terminalEnabled"); value == "0" {
		return forbidden("웹 터미널이 설정에서 비활성화되어 있습니다.")
	}
	if !account.linuxUsername.Valid || account.linuxUsername.String == "" {
		return badRequest("연결된 리눅스 계정이 없어 터미널을 열 수 없습니다. 관리자에게 문의하세요.")
	}
	if isReservedName(account.linuxUsername.String) {
		return forbidden("시스템 계정으로는 터미널을 열 수 없습니다.")
	}
	var body struct {
		Cwd  *string `json:"cwd"`
		Cols *int    `json:"cols"`
		Rows *int    `json:"rows"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	cwdRaw := ""
	if body.Cwd != nil {
		if len([]rune(*body.Cwd)) > 1024 {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		cwdRaw = *body.Cwd
	}
	// 파일 범위 jail 검증 (심볼릭 링크 탈출 포함).
	cwd, err := normalizeRelPath(cwdRaw)
	if err != nil {
		return err
	}
	if _, err := resolveInScope(a.scopeRootFor(account), cwd, true); err != nil {
		return err
	}
	cols, rows := clampTerminalSize(body.Cols, body.Rows)
	var result struct {
		ID       string `json:"id"`
		Username string `json:"username"`
		Cwd      string `json:"cwd"`
	}
	if err := a.agent.callJSON(r.Context(), http.MethodPost, "/terminal/sessions",
		map[string]any{
			"username": account.linuxUsername.String,
			"cwd":      cwd,
			"cols":     cols,
			"rows":     rows,
		}, &result); err != nil {
		return err
	}
	sessionCwd := result.Cwd
	if sessionCwd == "" && cwd != "" {
		sessionCwd = cwd
	}
	a.terminalMu.Lock()
	a.terminalSessions[result.ID] = terminalSessionOwner{
		accountID: account.id,
		username:  result.Username,
		cwd:       sessionCwd,
	}
	a.terminalMu.Unlock()
	cwdLabel := sessionCwd
	if cwdLabel == "" {
		cwdLabel = "."
	}
	a.auditLog(r, account, "terminal.open", account.linuxUsername.String, "cwd="+cwdLabel)
	writeJSON(w, 201, map[string]any{
		"id": result.ID, "username": result.Username, "cwd": sessionCwd,
	})
	return nil
}

func (a *app) handleTerminalWS(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	// 쿠키 인증 WS의 교차 출처(CSWSH) 차단: Origin이 있으면 Host와 같아야 한다.
	if origin := r.Header.Get("origin"); origin != "" {
		parsed, err := url.Parse(origin)
		if err != nil || parsed.Host == "" || parsed.Host != r.Host {
			return forbidden("터미널 연결 출처가 올바르지 않습니다.")
		}
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		// 출처 검사는 위에서 Node판 규칙대로 직접 수행했다.
		InsecureSkipVerify: true,
	})
	if err != nil {
		return nil
	}
	conn.SetReadLimit(wsMaxPayload)
	socket := &terminalSocket{conn: conn}
	id := params["id"]
	ctx := r.Context()

	session, ownerErr := a.assertSessionOwner(account, id)
	if ownerErr != nil {
		socket.send(ctx, map[string]any{"type": "error", "message": "터미널 세션을 찾을 수 없습니다."})
		socket.close(websocket.StatusCode(4404), "terminal session not found")
		return nil
	}
	if value, _ := a.db.getSetting("terminalEnabled"); value == "0" {
		socket.send(ctx, map[string]any{"type": "error", "message": "웹 터미널이 설정에서 비활성화되어 있습니다."})
		socket.close(websocket.StatusCode(4403), "terminal disabled")
		return nil
	}

	a.terminalMu.Lock()
	if a.terminalSockets[id] == nil {
		a.terminalSockets[id] = map[*terminalSocket]bool{}
	}
	a.terminalSockets[id][socket] = true
	a.terminalMu.Unlock()
	defer func() {
		a.terminalMu.Lock()
		if sockets := a.terminalSockets[id]; sockets != nil {
			delete(sockets, socket)
			if len(sockets) == 0 {
				delete(a.terminalSockets, id)
			}
		}
		a.terminalMu.Unlock()
		_ = conn.CloseNow()
	}()

	socket.send(ctx, map[string]any{
		"type": "ready", "username": session.username, "cwd": session.cwd,
	})

	done := make(chan struct{})
	var doneOnce sync.Once
	stop := func() { doneOnce.Do(func() { close(done) }) }

	// 에이전트 출력 폴링 브리지
	go func() {
		var offset int64
		poll := func() bool {
			var result agentTerminalOutput
			err := a.agent.callJSON(context.Background(), http.MethodGet,
				"/terminal/sessions/"+encodePathSegment(id)+"/output?since="+
					strconv.FormatInt(offset, 10), nil, &result)
			if err != nil {
				if apiErr, ok := err.(*apiError); ok && apiErr.code == "NOT_FOUND" {
					// 유휴 타임아웃/명시적 종료 등으로 에이전트 세션이 사라진 경우
					socket.send(ctx, map[string]any{"type": "exit", "code": nil})
					socket.close(websocket.StatusNormalClosure, "terminal closed")
				} else {
					message := "터미널 연결에 문제가 발생했습니다. 재연결해 주세요."
					if apiErr, ok := err.(*apiError); ok {
						message = apiErr.message
					}
					socket.send(ctx, map[string]any{"type": "error", "message": message})
					socket.close(websocket.StatusInternalError, "terminal bridge error")
				}
				return false
			}
			offset = result.Next
			if result.Data != "" || result.DroppedBytes > 0 {
				message := map[string]any{"type": "output", "data": result.Data}
				if result.DroppedBytes > 0 {
					message["droppedBytes"] = result.DroppedBytes
				}
				socket.send(ctx, message)
			}
			if !result.Alive {
				var code any
				if result.ExitCode != nil {
					code = *result.ExitCode
				}
				socket.send(ctx, map[string]any{"type": "exit", "code": code})
				socket.close(websocket.StatusNormalClosure, "terminal exited")
				return false
			}
			return true
		}
		if !poll() {
			stop()
			return
		}
		ticker := time.NewTicker(wsPollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if !poll() {
					stop()
					return
				}
			}
		}
	}()

	// 입력은 순서대로 순차 처리한다.
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			stop()
			return nil
		}
		var message struct {
			Type string `json:"type"`
			Data any    `json:"data"`
			Cols any    `json:"cols"`
			Rows any    `json:"rows"`
		}
		if err := json.Unmarshal(raw, &message); err != nil {
			socket.send(ctx, map[string]any{"type": "error", "message": "터미널 메시지를 해석할 수 없습니다."})
			continue
		}
		switch message.Type {
		case "ping":
			socket.send(ctx, map[string]any{"type": "pong"})
		case "input":
			data, ok := message.Data.(string)
			if !ok {
				socket.send(ctx, map[string]any{"type": "error", "message": "터미널 입력이 올바르지 않습니다."})
				continue
			}
			if len(data) > wsMaxInputBytes {
				socket.send(ctx, map[string]any{"type": "error", "message": "터미널 입력 크기가 상한을 초과했습니다."})
				continue
			}
			if _, _, err := a.agent.call(ctx, http.MethodPost,
				"/terminal/sessions/"+encodePathSegment(id)+"/input",
				map[string]any{"data": data}); err != nil {
				socket.send(ctx, map[string]any{"type": "error", "message": terminalErrorMessage(err)})
			}
		case "resize":
			cols, rows := clampTerminalSize(jsonIntPtr(message.Cols), jsonIntPtr(message.Rows))
			if _, _, err := a.agent.call(ctx, http.MethodPost,
				"/terminal/sessions/"+encodePathSegment(id)+"/resize",
				map[string]any{"cols": cols, "rows": rows}); err != nil {
				socket.send(ctx, map[string]any{"type": "error", "message": terminalErrorMessage(err)})
			}
		default:
			socket.send(ctx, map[string]any{"type": "error", "message": "알 수 없는 터미널 메시지입니다."})
		}
	}
}

func jsonIntPtr(value any) *int {
	number, ok := value.(float64)
	if !ok {
		return nil
	}
	integer := int(number)
	return &integer
}

func terminalErrorMessage(err error) string {
	if apiErr, ok := err.(*apiError); ok {
		return apiErr.message
	}
	return "터미널 요청을 처리할 수 없습니다."
}

func (a *app) handleTerminalInput(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	if _, err := a.assertSessionOwner(account, params["id"]); err != nil {
		return err
	}
	var body struct {
		Data string `json:"data"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if len([]rune(body.Data)) > 64*1024 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPost,
		"/terminal/sessions/"+encodePathSegment(params["id"])+"/input",
		map[string]any{"data": body.Data})
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleTerminalOutput(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	if _, err := a.assertSessionOwner(account, params["id"]); err != nil {
		return err
	}
	since := r.URL.Query().Get("since")
	if since == "" {
		since = "0"
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodGet,
		"/terminal/sessions/"+encodePathSegment(params["id"])+"/output?since="+
			encodePathSegment(since), nil)
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleTerminalDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	session, err := a.assertSessionOwner(account, params["id"])
	if err != nil {
		return err
	}
	a.closeTerminalSession(params["id"])
	cwdLabel := session.cwd
	if cwdLabel == "" {
		cwdLabel = "."
	}
	linuxUsername := ""
	if account.linuxUsername.Valid {
		linuxUsername = account.linuxUsername.String
	}
	a.auditLog(r, account, "terminal.close", linuxUsername, "cwd="+cwdLabel)
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}
