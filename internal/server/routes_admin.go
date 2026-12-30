package server

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Node판 routes-admin.ts: 대시보드, 시스템 지표, 감사 로그/CSV, 설정.

func round1(value float64) float64 {
	return math.Round(value*10) / 10
}

type cpuSample struct {
	idle    uint64
	total   uint64
	at      time.Time
	percent float64
}

type netSample struct {
	rx uint64
	tx uint64
	at time.Time
}

// cpuPercent는 이전 호출과의 차이로 CPU 사용률을 계산한다(/proc/stat).
func (a *app) cpuPercent() float64 {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	var idle, total uint64
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)[1:]
		values := make([]uint64, len(fields))
		for i, field := range fields {
			values[i], _ = strconv.ParseUint(field, 10, 64)
		}
		// user, nice, system, idle, iowait, irq, ...
		if len(values) >= 6 {
			idle = values[3]
			total = values[0] + values[1] + values[2] + values[3] + values[5]
		}
		break
	}
	a.metricsMu.Lock()
	defer a.metricsMu.Unlock()
	now := time.Now()
	if a.lastCPUSample == nil {
		a.lastCPUSample = &cpuSample{idle: idle, total: total, at: now, percent: 0}
		return 0
	}
	totalDelta := int64(total) - int64(a.lastCPUSample.total)
	idleDelta := int64(idle) - int64(a.lastCPUSample.idle)
	if now.Sub(a.lastCPUSample.at) < 250*time.Millisecond || totalDelta <= 0 {
		return a.lastCPUSample.percent
	}
	percent := round1((1 - float64(idleDelta)/float64(totalDelta)) * 100)
	if percent < 0 {
		percent = 0
	}
	if percent > 100 {
		percent = 100
	}
	a.lastCPUSample = &cpuSample{idle: idle, total: total, at: now, percent: percent}
	return percent
}

// networkMetrics는 /proc/net/dev 카운터(loopback 제외)를 샘플링한다.
func (a *app) networkMetrics() any {
	raw, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return nil
	}
	var rx, tx uint64
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines[min(2, len(lines)):] {
		ifacePart, dataPart, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		iface := strings.TrimSpace(ifacePart)
		if iface == "" || iface == "lo" {
			continue
		}
		fields := strings.Fields(dataPart)
		if len(fields) > 8 {
			rxValue, _ := strconv.ParseUint(fields[0], 10, 64)
			txValue, _ := strconv.ParseUint(fields[8], 10, 64)
			rx += rxValue
			tx += txValue
		}
	}
	a.metricsMu.Lock()
	defer a.metricsMu.Unlock()
	now := time.Now()
	var rxPerSec, txPerSec any
	if a.lastNetSample != nil && now.After(a.lastNetSample.at) {
		seconds := now.Sub(a.lastNetSample.at).Seconds()
		rxRate := int64(math.Round((float64(rx) - float64(a.lastNetSample.rx)) / seconds))
		txRate := int64(math.Round((float64(tx) - float64(a.lastNetSample.tx)) / seconds))
		if rxRate < 0 {
			rxRate = 0
		}
		if txRate < 0 {
			txRate = 0
		}
		rxPerSec = rxRate
		txPerSec = txRate
	}
	a.lastNetSample = &netSample{rx: rx, tx: tx, at: now}
	return map[string]any{
		"rxBytes": rx, "txBytes": tx,
		"rxBytesPerSec": rxPerSec, "txBytesPerSec": txPerSec,
	}
}

func memoryInfo() (total, free uint64) {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		value, _ := strconv.ParseUint(fields[1], 10, 64)
		switch fields[0] {
		case "MemTotal:":
			total = value * 1024
		case "MemFree:":
			free = value * 1024
		}
	}
	return total, free
}

func loadAverage() [3]float64 {
	var load [3]float64
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return load
	}
	fields := strings.Fields(string(raw))
	for i := 0; i < 3 && i < len(fields); i++ {
		load[i], _ = strconv.ParseFloat(fields[i], 64)
	}
	return load
}

func uptimeSeconds() int64 {
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	value, _ := strconv.ParseFloat(fields[0], 64)
	return int64(value)
}

func nodeArch() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x64"
	case "386":
		return "ia32"
	default:
		return runtime.GOARCH
	}
}

func auditView(row auditRow) map[string]any {
	return map[string]any{
		"id": row.id, "at": row.at, "actor": row.actor, "action": row.action,
		"target": row.target, "detail": row.detail, "ip": row.ip,
	}
}

func (a *app) handleDashboard(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	canAudit := hasPermission(account.role, "audit.read")
	canShare := hasPermission(account.role, "files.share")
	canUsers := hasPermission(account.role, "users.read")
	canGroups := hasPermission(account.role, "groups.read")

	health := a.agent.health(r.Context())
	var linuxUsers, groups any
	if health != nil && health.OK && (canUsers || canGroups) {
		a.countsMu.Lock()
		cached := a.countsCache
		a.countsMu.Unlock()
		if cached != nil && time.Now().Before(cached.expiresAt) {
			if canUsers {
				linuxUsers = cached.linuxUsers
			}
			if canGroups {
				groups = cached.groups
			}
		} else {
			var users struct {
				Items []json.RawMessage `json:"items"`
			}
			var groupList struct {
				Items []json.RawMessage `json:"items"`
			}
			usersErr := a.agent.callJSON(r.Context(), http.MethodGet, "/users", nil, &users)
			groupsErr := a.agent.callJSON(r.Context(), http.MethodGet, "/groups", nil, &groupList)
			if usersErr == nil && groupsErr == nil {
				entry := &countsEntry{
					linuxUsers: int64(len(users.Items)),
					groups:     int64(len(groupList.Items)),
					expiresAt:  time.Now().Add(3 * time.Second),
				}
				a.countsMu.Lock()
				a.countsCache = entry
				a.countsMu.Unlock()
				if canUsers {
					linuxUsers = entry.linuxUsers
				}
				if canGroups {
					groups = entry.groups
				}
			}
		}
	}

	counts := map[string]any{"linuxUsers": linuxUsers, "groups": groups}
	// 권한이 없으면 필드 자체를 생략한다(프론트 계약).
	if canShare {
		var shares int64
		_ = a.db.raw.QueryRow("SELECT COUNT(*) FROM shares").Scan(&shares)
		counts["shares"] = shares
	}
	var recentAudit []map[string]any
	if canAudit {
		now := time.Now()
		todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
		var auditToday int64
		_ = a.db.raw.QueryRow("SELECT COUNT(*) FROM audit WHERE at >= ?",
			formatISO(todayStart)).Scan(&auditToday)
		counts["auditToday"] = auditToday
		rows, err := a.db.raw.Query(
			"SELECT id, at, actor, action, target, detail, ip FROM audit ORDER BY id DESC LIMIT 10")
		if err == nil {
			recentAudit = []map[string]any{}
			for rows.Next() {
				var row auditRow
				if err := rows.Scan(&row.id, &row.at, &row.actor, &row.action,
					&row.target, &row.detail, &row.ip); err == nil {
					recentAudit = append(recentAudit, auditView(row))
				}
			}
			rows.Close()
		}
	}

	hostname, _ := os.Hostname()
	memoryTotal, memoryFree := memoryInfo()
	diskTotal, diskFree, diskUsed, _ := diskUsage(a.cfg.filesRoot)
	load := loadAverage()
	mode, agentOK := "unknown", false
	var version any
	if health != nil {
		mode, agentOK = health.Mode, health.OK
		version = health.Version
	}
	response := map[string]any{
		"system": map[string]any{
			"hostname":  hostname,
			"platform":  runtime.GOOS,
			"release":   kernelRelease(),
			"arch":      nodeArch(),
			"uptimeSec": uptimeSeconds(),
			"loadavg":   []float64{load[0], load[1], load[2]},
			"cpuCount":  runtime.NumCPU(),
			"memory": map[string]any{
				"total": memoryTotal, "free": memoryFree, "used": memoryTotal - memoryFree,
			},
			// 파일 루트 실제 경로는 노출하지 않는다.
			"disk": map[string]any{"total": diskTotal, "free": diskFree, "used": diskUsed},
		},
		"agent":  map[string]any{"mode": mode, "ok": agentOK, "version": version},
		"counts": counts,
	}
	if recentAudit != nil {
		response["recentAudit"] = recentAudit
	}
	writeJSON(w, 200, response)
	return nil
}

func (a *app) handleMetrics(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	memoryTotal, memoryFree := memoryInfo()
	memoryUsed := memoryTotal - memoryFree
	load := loadAverage()
	diskTotal, diskFree, diskUsed, diskPercent := diskUsage(a.cfg.filesRoot)
	hostname, _ := os.Hostname()
	memoryPercent := 0.0
	if memoryTotal > 0 {
		memoryPercent = round1(float64(memoryUsed) / float64(memoryTotal) * 100)
	}
	writeJSON(w, 200, map[string]any{
		"cpuPercent": a.cpuPercent(),
		"cpuCount":   runtime.NumCPU(),
		"loadavg":    []float64{load[0], load[1], load[2]},
		"memory": map[string]any{
			"total": memoryTotal, "free": memoryFree, "used": memoryUsed,
			"usedPercent": memoryPercent,
		},
		"disk": map[string]any{
			"total": diskTotal, "free": diskFree, "used": diskUsed,
			"usedPercent": diskPercent,
		},
		"network":   a.networkMetrics(),
		"uptimeSec": uptimeSeconds(),
		"hostname":  hostname,
		"at":        nowISO(),
	})
	return nil
}

func auditFilter(query map[string][]string) (string, []any) {
	get := func(key string) string {
		if values := query[key]; len(values) > 0 {
			return strings.TrimSpace(values[0])
		}
		return ""
	}
	var clauses []string
	var params []any
	if action := get("action"); action != "" {
		clauses = append(clauses, "action = ?")
		params = append(params, action)
	}
	if actor := get("actor"); actor != "" {
		clauses = append(clauses, "actor = ?")
		params = append(params, actor)
	}
	if from := get("from"); from != "" {
		clauses = append(clauses, "at >= ?")
		params = append(params, from)
	}
	if to := get("to"); to != "" {
		clauses = append(clauses, "at <= ?")
		params = append(params, to)
	}
	if q := get("q"); q != "" {
		escaped := strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(q)
		clauses = append(clauses,
			"(actor LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')")
		pattern := "%" + escaped + "%"
		params = append(params, pattern, pattern, pattern, pattern)
	}
	if len(clauses) == 0 {
		return "", params
	}
	return "WHERE " + strings.Join(clauses, " AND "), params
}

func (a *app) queryAudit(where string, params []any, limit, offset int) ([]auditRow, error) {
	query := "SELECT id, at, actor, action, target, detail, ip FROM audit " + where +
		" ORDER BY id DESC LIMIT ? OFFSET ?"
	args := append(append([]any{}, params...), limit, offset)
	rows, err := a.db.raw.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []auditRow
	for rows.Next() {
		var row auditRow
		if err := rows.Scan(&row.id, &row.at, &row.actor, &row.action,
			&row.target, &row.detail, &row.ip); err != nil {
			return nil, err
		}
		result = append(result, row)
	}
	return result, rows.Err()
}

func (a *app) handleAudit(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	where, params := auditFilter(r.URL.Query())
	page := parsePagination(r.URL.Query())
	var total int64
	if err := a.db.raw.QueryRow("SELECT COUNT(*) FROM audit "+where, params...).Scan(&total); err != nil {
		return err
	}
	rows, err := a.queryAudit(where, params, page.pageSize, page.offset)
	if err != nil {
		return err
	}
	items := []map[string]any{}
	for _, row := range rows {
		items = append(items, auditView(row))
	}
	writeJSON(w, 200, map[string]any{"total": total, "items": items})
	return nil
}

// csvCell은 CSV 셀 이스케이프 + 수식 인젝션(=,+,-,@ 시작) 무력화다.
func csvCell(value string) string {
	cell := value
	if len(cell) > 0 && strings.ContainsRune("=+-@\t\r", rune(cell[0])) {
		cell = "'" + cell
	}
	if strings.ContainsAny(cell, "\",\n\r") {
		cell = "\"" + strings.ReplaceAll(cell, "\"", "\"\"") + "\""
	}
	return cell
}

func (a *app) handleAuditExport(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	where, params := auditFilter(r.URL.Query())
	rows, err := a.queryAudit(where, params, 100000, 0)
	if err != nil {
		return err
	}
	lines := []string{"id,at,actor,action,target,detail,ip"}
	for _, row := range rows {
		lines = append(lines, strings.Join([]string{
			fmt.Sprintf("%d", row.id),
			csvCell(row.at), csvCell(row.actor), csvCell(row.action),
			csvCell(row.target), csvCell(row.detail), csvCell(row.ip),
		}, ","))
	}
	a.auditLog(r, account, "audit.export", "audit", fmt.Sprintf("rows=%d", len(rows)))
	w.Header().Set("content-type", "text/csv; charset=utf-8")
	w.Header().Set("content-disposition", `attachment; filename="audit.csv"`)
	w.WriteHeader(200)
	// 엑셀 한글 깨짐 방지 BOM
	_, _ = w.Write([]byte("\ufeff" + strings.Join(lines, "\r\n") + "\r\n"))
	return nil
}

func (a *app) handleSettingsGet(w http.ResponseWriter, r *http.Request, _ *accountRow, _ map[string]string) error {
	writeJSON(w, 200, map[string]any{"settings": a.settingsView()})
	return nil
}

func (a *app) handleSettingsPut(w http.ResponseWriter, r *http.Request, account *accountRow, _ map[string]string) error {
	var body struct {
		SiteName        *string `json:"siteName"`
		TerminalEnabled *bool   `json:"terminalEnabled"`
		SessionHours    *int    `json:"sessionHours"`
		UploadQuotaMb   *int    `json:"uploadQuotaMb"`
	}
	present, err := decodeBody(r, &body)
	if err != nil {
		return err
	}
	for _, key := range []string{"siteName", "terminalEnabled", "sessionHours", "uploadQuotaMb"} {
		if !present[key] {
			continue
		}
		isNull := (key == "siteName" && body.SiteName == nil) ||
			(key == "terminalEnabled" && body.TerminalEnabled == nil) ||
			(key == "sessionHours" && body.SessionHours == nil) ||
			(key == "uploadQuotaMb" && body.UploadQuotaMb == nil)
		if isNull {
			return badRequest("입력값이 올바르지 않습니다.")
		}
	}
	if body.SiteName != nil {
		if len([]rune(*body.SiteName)) < 1 || len([]rune(*body.SiteName)) > 80 {
			return badRequest("입력값이 올바르지 않습니다.")
		}
		if hasControlChars(*body.SiteName) {
			return badRequest("사이트 이름에 제어문자를 사용할 수 없습니다.")
		}
	}
	if body.SessionHours != nil && (*body.SessionHours < 1 || *body.SessionHours > 24*30) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if body.UploadQuotaMb != nil && (*body.UploadQuotaMb < 0 || *body.UploadQuotaMb > 1024*1024) {
		return badRequest("입력값이 올바르지 않습니다.")
	}
	if body.SiteName != nil {
		_ = a.db.setSetting("siteName", *body.SiteName)
	}
	if body.UploadQuotaMb != nil {
		_ = a.db.setSetting("uploadQuotaMb", strconv.Itoa(*body.UploadQuotaMb))
	}
	if body.SessionHours != nil {
		_ = a.db.setSetting("sessionHours", strconv.Itoa(*body.SessionHours))
		// 기존 세션 만료 시각에도 즉시 반영한다.
		a.applySessionHoursToExisting(*body.SessionHours)
	}
	if body.TerminalEnabled != nil {
		value := "0"
		if *body.TerminalEnabled {
			value = "1"
		}
		_ = a.db.setSetting("terminalEnabled", value)
		if !*body.TerminalEnabled {
			// 끄면 이미 열려 있는 터미널 세션도 모두 종료한다.
			a.closeAllTerminals()
		}
	}
	keys := []string{}
	for _, key := range []string{"siteName", "terminalEnabled", "sessionHours", "uploadQuotaMb"} {
		if present[key] {
			keys = append(keys, strconv.Quote(key))
		}
	}
	a.auditLog(r, account, "settings.update", "settings", "["+strings.Join(keys, ",")+"]")
	writeJSON(w, 200, map[string]any{"settings": a.settingsView()})
	return nil
}
