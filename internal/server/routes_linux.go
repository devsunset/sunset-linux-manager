package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Node판 routes-linux.ts + routes-system.ts: 권한·입력 검증·감사만 담당하고
// 실제 실행은 특권 에이전트 허용목록으로만 이뤄진다.

func assertCreatableName(name string) error {
	if problem := validateLinuxName(name); problem != "" {
		return badRequest(problem)
	}
	return nil
}

func assertNameRef(name string) error {
	if !linuxNamePattern.MatchString(name) {
		return badRequest("이름 형식이 올바르지 않습니다.")
	}
	return nil
}

// assertManageableUserRef: 기존 사용자 대상 작업은 시스템/예약 계정을 건드릴 수 없다.
func assertManageableUserRef(name string) error {
	if err := assertNameRef(name); err != nil {
		return err
	}
	if isReservedName(name) {
		return badRequest("시스템 계정은 관리 대상이 아닙니다.")
	}
	return nil
}

func validateLinuxPasswordField(password string) error {
	if len([]rune(password)) > 256 || validatePassword(password, 8) != "" {
		return badRequest("비밀번호 정책에 맞지 않습니다(8자 이상, 제어문자 불가, UTF-8 72바이트 이하).")
	}
	return nil
}

type linuxUserView struct {
	Username  string   `json:"username"`
	Groups    []string `json:"groups"`
	RawFields map[string]json.RawMessage
}

func (a *app) handleLinuxUsers(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	var result struct {
		Items []struct {
			Username string   `json:"username"`
			Groups   []string `json:"groups"`
		} `json:"items"`
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodGet, "/users", nil)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return &apiError{status: 502, code: "AGENT_ERROR", message: "에이전트 응답을 해석할 수 없습니다."}
	}
	var rawResult struct {
		Items []json.RawMessage `json:"items"`
	}
	_ = json.Unmarshal(raw, &rawResult)
	q := strings.ToLower(r.URL.Query().Get("q"))
	var filtered []json.RawMessage
	for i, user := range result.Items {
		if q != "" {
			matched := strings.Contains(strings.ToLower(user.Username), q)
			for _, group := range user.Groups {
				if strings.Contains(strings.ToLower(group), q) {
					matched = true
				}
			}
			if !matched {
				continue
			}
		}
		if i < len(rawResult.Items) {
			filtered = append(filtered, rawResult.Items[i])
		}
	}
	page := parsePagination(r.URL.Query())
	items := slicePage(filtered, page)
	if items == nil {
		items = []json.RawMessage{}
	}
	writeJSON(w, 200, map[string]any{"total": len(filtered), "items": items})
	return nil
}

func (a *app) handleLinuxUserCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Username string   `json:"username"`
		Password *string  `json:"password"`
		Shell    *string  `json:"shell"`
		Groups   []string `json:"groups"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	if body.Password != nil {
		if err := validateLinuxPasswordField(*body.Password); err != nil {
			return err
		}
	}
	shell := "/bin/bash"
	if body.Shell != nil {
		shell = *body.Shell
	}
	if !isAllowedShell(shell) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	groups := body.Groups
	if groups == nil {
		groups = []string{}
	}
	if len(groups) > 64 {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	for _, group := range groups {
		if err := assertNameRef(group); err != nil {
			return err
		}
	}
	if err := assertCreatableName(body.Username); err != nil {
		return err
	}
	payload := map[string]any{
		"username": body.Username,
		"shell":    shell,
		"groups":   groups,
	}
	if present["password"] && body.Password != nil {
		payload["password"] = *body.Password
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPost, "/users", payload)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_users.create", body.Username, "shell="+shell)
	writeRawJSON(w, 201, raw)
	return nil
}

func (a *app) handleLinuxUserPatch(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name := params["name"]
	if err := assertManageableUserRef(name); err != nil {
		return err
	}
	var body struct {
		Shell  *string   `json:"shell"`
		Groups *[]string `json:"groups"`
		Locked *bool     `json:"locked"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	payload := map[string]any{}
	var keys []string
	if present["shell"] {
		if body.Shell == nil || !isAllowedShell(*body.Shell) {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		payload["shell"] = *body.Shell
		keys = append(keys, strconv.Quote("shell"))
	}
	if present["groups"] {
		if body.Groups == nil || len(*body.Groups) > 64 {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		for _, group := range *body.Groups {
			if err := assertNameRef(group); err != nil {
				return err
			}
		}
		payload["groups"] = *body.Groups
		keys = append(keys, strconv.Quote("groups"))
	}
	if present["locked"] {
		if body.Locked == nil {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		payload["locked"] = *body.Locked
		keys = append(keys, strconv.Quote("locked"))
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPatch,
		"/users/"+encodePathSegment(name), payload)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_users.update", name, "["+strings.Join(keys, ",")+"]")
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxUserDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name := params["name"]
	if err := assertManageableUserRef(name); err != nil {
		return err
	}
	removeHome := r.URL.Query().Get("removeHome") == "true"
	raw, _, err := a.agent.call(r.Context(), http.MethodDelete,
		fmt.Sprintf("/users/%s?removeHome=%v", encodePathSegment(name), removeHome), nil)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_users.delete", name, fmt.Sprintf("removeHome=%v", removeHome))
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxUserPassword(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name := params["name"]
	if err := assertManageableUserRef(name); err != nil {
		return err
	}
	var body struct {
		Password string `json:"password"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if err := validateLinuxPasswordField(body.Password); err != nil {
		return err
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPost,
		"/users/"+encodePathSegment(name)+"/password",
		map[string]any{"password": body.Password})
	if err != nil {
		return err
	}
	// 비밀번호 값은 감사 로그에 남기지 않는다.
	a.auditLog(r, account, "linux_users.password", name, "")
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxGroups(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	raw, _, err := a.agent.call(r.Context(), http.MethodGet, "/groups", nil)
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxGroupCreate(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		Name string `json:"name"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if err := assertCreatableName(body.Name); err != nil {
		return err
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPost, "/groups",
		map[string]any{"name": body.Name})
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_groups.create", body.Name, "")
	writeRawJSON(w, 201, raw)
	return nil
}

func (a *app) handleLinuxGroupDelete(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name := params["name"]
	if err := assertNameRef(name); err != nil {
		return err
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodDelete,
		"/groups/"+encodePathSegment(name), nil)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_groups.delete", name, "")
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxGroupMemberAdd(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name := params["name"]
	if err := assertNameRef(name); err != nil {
		return err
	}
	var body struct {
		Username string `json:"username"`
	}
	if _, err := decodeBody(r, &body); err != nil {
		return err
	}
	if err := assertNameRef(body.Username); err != nil {
		return err
	}
	if err := assertManageableUserRef(body.Username); err != nil {
		return err
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodPost,
		"/groups/"+encodePathSegment(name)+"/members",
		map[string]any{"username": body.Username})
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_groups.member_add", name, "username="+body.Username)
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleLinuxGroupMemberRemove(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	name, username := params["name"], params["username"]
	if err := assertNameRef(name); err != nil {
		return err
	}
	if err := assertManageableUserRef(username); err != nil {
		return err
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodDelete,
		"/groups/"+encodePathSegment(name)+"/members/"+encodePathSegment(username), nil)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "linux_groups.member_remove", name, "username="+username)
	writeRawJSON(w, 200, raw)
	return nil
}

// ---- 서비스/프로세스 ----

func (a *app) handleServices(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	page := parsePagination(r.URL.Query())
	params := url.Values{
		"q":        {r.URL.Query().Get("q")},
		"page":     {strconv.Itoa(page.page)},
		"pageSize": {strconv.Itoa(page.pageSize)},
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodGet, "/services?"+params.Encode(), nil)
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) serviceAction(action string) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
		unit := params["unit"]
		if problem := validateServiceUnit(unit); problem != "" {
			return badRequest(problem)
		}
		raw, _, err := a.agent.call(r.Context(), http.MethodPost,
			"/services/"+encodePathSegment(unit)+"/"+action, map[string]any{})
		if err != nil {
			return err
		}
		a.auditLog(r, account, "services."+action, unit, "")
		writeRawJSON(w, 200, raw)
		return nil
	}
}

func (a *app) handleServiceLogs(w http.ResponseWriter, r *http.Request, _ *accountRow, params map[string]string) error {
	unit := params["unit"]
	if problem := validateServiceUnit(unit); problem != "" {
		return badRequest(problem)
	}
	lines := 200
	if raw := r.URL.Query().Get("lines"); raw != "" {
		if parsed, err := strconv.ParseFloat(raw, 64); err == nil {
			lines = int(parsed)
			if lines < 1 {
				lines = 1
			}
			if lines > 1000 {
				lines = 1000
			}
		}
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodGet,
		fmt.Sprintf("/services/%s/logs?lines=%d", encodePathSegment(unit), lines), nil)
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleProcesses(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	sortKey := r.URL.Query().Get("sort")
	if sortKey != "cpu" && sortKey != "memory" && sortKey != "pid" {
		sortKey = "cpu"
	}
	params := url.Values{
		"q":    {r.URL.Query().Get("q")},
		"sort": {sortKey},
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodGet, "/processes?"+params.Encode(), nil)
	if err != nil {
		return err
	}
	writeRawJSON(w, 200, raw)
	return nil
}

func (a *app) handleProcessKill(w http.ResponseWriter, r *http.Request, account *accountRow, params map[string]string) error {
	pid, err := strconv.ParseInt(params["pid"], 10, 64)
	if err != nil || pid <= 1 {
		return badRequest("프로세스 번호가 올바르지 않습니다.")
	}
	raw, _, err := a.agent.call(r.Context(), http.MethodDelete,
		fmt.Sprintf("/processes/%d", pid), nil)
	if err != nil {
		return err
	}
	a.auditLog(r, account, "processes.kill", strconv.FormatInt(pid, 10), "")
	writeRawJSON(w, 200, raw)
	return nil
}
