package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// storedUser는 상태 파일에 저장되는 사용자다. 비밀번호는 해시만 저장하고
// 응답/로그에 절대 포함하지 않는다.
type storedUser struct {
	LinuxUser
	PasswordHash *string `json:"passwordHash"`
}

type storedService struct {
	ServiceInfo
	Logs []string `json:"logs"`
}

type storedState struct {
	Users     []storedUser    `json:"users"`
	Groups    []LinuxGroup    `json:"groups"`
	NextUID   int             `json:"nextUid"`
	NextGID   int             `json:"nextGid"`
	Services  []storedService `json:"services,omitempty"`
	Processes []ProcessInfo   `json:"processes,omitempty"`
}

func seedServices() []storedService {
	make := func(unit, description string, active, enabled bool) storedService {
		activeState, subState := "inactive", "dead"
		verb := "Stopped"
		if active {
			activeState, subState, verb = "active", "running", "Started"
		}
		return storedService{
			ServiceInfo: ServiceInfo{
				Unit: unit, Description: description,
				ActiveState: activeState, SubState: subState, Enabled: boolPtr(enabled),
			},
			Logs: []string{
				fmt.Sprintf("%s: 가상 서비스 로그입니다(mock 모드).", unit),
				fmt.Sprintf("%s: %s %s.", unit, verb, description),
			},
		}
	}
	return []storedService{
		make("ssh.service", "OpenBSD Secure Shell server", true, true),
		make("cron.service", "Regular background program processing daemon", true, true),
		make("nginx.service", "A high performance web server", true, true),
		make("postgresql.service", "PostgreSQL RDBMS", false, true),
		make("docker.service", "Docker Application Container Engine", false, false),
		make("redis-server.service", "Advanced key-value store", true, true),
		make("sunset-linux-manager.service", "SUNSET Linux Manager server", true, true),
		make("backup.timer.service", "Daily backup job", false, false),
	}
}

func seedProcesses() []ProcessInfo {
	return []ProcessInfo{
		{PID: 1, User: "root", CPUPercent: 0.1, MemoryBytes: 12 * 1024 * 1024, Command: "/sbin/init"},
		{PID: 412, User: "root", CPUPercent: 0.4, MemoryBytes: 28 * 1024 * 1024, Command: "/usr/sbin/sshd -D"},
		{PID: 918, User: "demo", CPUPercent: 2.3, MemoryBytes: 180 * 1024 * 1024, Command: "sunset-linux-manager serve"},
		{PID: 1024, User: "operator1", CPUPercent: 0.8, MemoryBytes: 64 * 1024 * 1024, Command: "-bash"},
		{PID: 2048, User: "www-data", CPUPercent: 1.2, MemoryBytes: 96 * 1024 * 1024, Command: "nginx: worker process"},
		{PID: 3072, User: "postgres", CPUPercent: 0.0, MemoryBytes: 140 * 1024 * 1024, Command: "postgres: checkpointer"},
	}
}

func seedState() *storedState {
	users := []storedUser{
		{LinuxUser: LinuxUser{Username: "demo", UID: 1000, GID: 1000, Home: "/home/demo",
			Shell: "/bin/bash", Groups: []string{"demo", "sudo"}}},
		{LinuxUser: LinuxUser{Username: "operator1", UID: 1001, GID: 1001, Home: "/home/operator1",
			Shell: "/bin/bash", Groups: []string{"operator1", "developers"}}},
		{LinuxUser: LinuxUser{Username: "viewer1", UID: 1002, GID: 1002, Home: "/home/viewer1",
			Shell: "/bin/bash", Groups: []string{"viewer1"}}},
	}
	groups := []LinuxGroup{
		{Name: "demo", GID: 1000, Members: []string{"demo"}},
		{Name: "sudo", GID: 27, Members: []string{"demo"}},
		{Name: "operator1", GID: 1001, Members: []string{"operator1"}},
		{Name: "viewer1", GID: 1002, Members: []string{"viewer1"}},
		{Name: "developers", GID: 1003, Members: []string{"operator1"}},
	}
	return &storedState{
		Users: users, Groups: groups, NextUID: 1003, NextGID: 1004,
		Services: seedServices(), Processes: seedProcesses(),
	}
}

func toPublicUser(user storedUser) LinuxUser {
	out := user.LinuxUser
	out.Groups = append([]string{}, user.Groups...)
	if out.Groups == nil {
		out.Groups = []string{}
	}
	return out
}

// mockBackend는 mock 모드다: 가상 리눅스 사용자/그룹을 JSON 파일에 영속한다.
// 실제 호스트 계정은 건드리지 않는다(데모/개발용).
type mockBackend struct {
	mu           sync.Mutex
	state        *storedState
	stateFile    string
	bcryptRounds int
}

func newMockBackend(stateFile string, bcryptRounds int) (*mockBackend, error) {
	if bcryptRounds == 0 {
		bcryptRounds = 10
	}
	b := &mockBackend{stateFile: stateFile, bcryptRounds: bcryptRounds}
	raw, err := os.ReadFile(stateFile)
	switch {
	case err == nil:
		var parsed storedState
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("mock 상태 파일을 해석할 수 없습니다: %w", err)
		}
		if parsed.Services == nil {
			parsed.Services = seedServices()
		}
		if parsed.Processes == nil {
			parsed.Processes = seedProcesses()
		}
		b.state = &parsed
	case os.IsNotExist(err):
		b.state = seedState()
		if err := b.persistLocked(); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	return b, nil
}

func (b *mockBackend) Mode() string { return "mock" }

// persistLocked는 상태를 원자적으로(임시 파일 + rename, 0600) 저장한다.
// 호출자가 b.mu를 잡고 있어야 한다(생성자 제외).
func (b *mockBackend) persistLocked() error {
	if err := os.MkdirAll(filepath.Dir(b.stateFile), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(b.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := b.stateFile + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	// 기존 tmp 파일이 더 넓은 권한으로 남아 있었을 경우를 대비한다.
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, b.stateFile)
}

func (b *mockBackend) findUserLocked(name string) (*storedUser, error) {
	for i := range b.state.Users {
		if b.state.Users[i].Username == name {
			return &b.state.Users[i], nil
		}
	}
	return nil, notFound("리눅스 사용자 '%s'을(를) 찾을 수 없습니다.", name)
}

func (b *mockBackend) findGroupLocked(name string) (*LinuxGroup, error) {
	for i := range b.state.Groups {
		if b.state.Groups[i].Name == name {
			return &b.state.Groups[i], nil
		}
	}
	return nil, notFound("그룹 '%s'을(를) 찾을 수 없습니다.", name)
}

// syncMembershipLocked는 user.groups와 group.members를 양방향으로 맞춘다.
func (b *mockBackend) syncMembershipLocked(username string, desiredGroups []string) {
	desired := make(map[string]bool, len(desiredGroups))
	for _, g := range desiredGroups {
		desired[g] = true
	}
	for i := range b.state.Groups {
		group := &b.state.Groups[i]
		isMember := containsString(group.Members, username)
		switch {
		case desired[group.Name] && !isMember:
			group.Members = append(group.Members, username)
		case !desired[group.Name] && isMember:
			group.Members = removeString(group.Members, username)
		}
		if group.Members == nil {
			group.Members = []string{}
		}
	}
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

func removeString(list []string, value string) []string {
	out := list[:0]
	for _, item := range list {
		if item != value {
			out = append(out, item)
		}
	}
	return out
}

func dedupeStrings(list []string) []string {
	seen := make(map[string]bool, len(list))
	out := make([]string, 0, len(list))
	for _, item := range list {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	return out
}

func (b *mockBackend) ListUsers() ([]LinuxUser, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	users := make([]LinuxUser, 0, len(b.state.Users))
	for _, user := range b.state.Users {
		users = append(users, toPublicUser(user))
	}
	sort.Slice(users, func(i, j int) bool { return users[i].UID < users[j].UID })
	return users, nil
}

func (b *mockBackend) CreateUser(input createUserInput) (LinuxUser, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if input.Password != nil {
		if problem := validatePassword(*input.Password); problem != "" {
			return LinuxUser{}, badRequest("%s", problem)
		}
	}
	for _, user := range b.state.Users {
		if user.Username == input.Username {
			return LinuxUser{}, conflict("이미 존재하는 사용자입니다: %s", input.Username)
		}
	}
	for _, groupName := range input.Groups {
		if _, err := b.findGroupLocked(groupName); err != nil {
			return LinuxUser{}, badRequest("존재하지 않는 그룹입니다: %s", groupName)
		}
	}
	// 비밀번호 해시는 상태 변경 전에 계산한다(실패 시 부분 적용 방지).
	var passwordHash *string
	if input.Password != nil {
		hash, err := bcrypt.GenerateFromPassword([]byte(*input.Password), b.bcryptRounds)
		if err != nil {
			return LinuxUser{}, err
		}
		s := string(hash)
		passwordHash = &s
	}
	uid := b.state.NextUID
	b.state.NextUID++
	var primary *LinuxGroup
	for i := range b.state.Groups {
		if b.state.Groups[i].Name == input.Username {
			primary = &b.state.Groups[i]
			break
		}
	}
	if primary == nil {
		b.state.Groups = append(b.state.Groups, LinuxGroup{
			Name: input.Username, GID: b.state.NextGID, Members: []string{},
		})
		b.state.NextGID++
		primary = &b.state.Groups[len(b.state.Groups)-1]
	}
	groups := dedupeStrings(append([]string{input.Username}, input.Groups...))
	user := storedUser{
		LinuxUser: LinuxUser{
			Username: input.Username, UID: uid, GID: primary.GID,
			Home: homeDirFor(input.Username), Shell: input.Shell, Groups: groups,
		},
		PasswordHash: passwordHash,
	}
	b.state.Users = append(b.state.Users, user)
	b.syncMembershipLocked(user.Username, groups)
	if err := b.persistLocked(); err != nil {
		return LinuxUser{}, err
	}
	return toPublicUser(user), nil
}

func (b *mockBackend) PatchUser(name string, patch patchUserInput) (LinuxUser, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	user, err := b.findUserLocked(name)
	if err != nil {
		return LinuxUser{}, err
	}
	// 부분 적용 방지: 그룹 검증을 먼저 끝낸 뒤 적용한다.
	if patch.Groups != nil {
		for _, groupName := range patch.Groups {
			if _, err := b.findGroupLocked(groupName); err != nil {
				return LinuxUser{}, badRequest("존재하지 않는 그룹입니다: %s", groupName)
			}
		}
	}
	if patch.Shell != nil {
		user.Shell = *patch.Shell
	}
	if patch.Locked != nil {
		user.Locked = *patch.Locked
	}
	if patch.Groups != nil {
		user.Groups = dedupeStrings(append([]string{name}, patch.Groups...))
		b.syncMembershipLocked(name, user.Groups)
	}
	if err := b.persistLocked(); err != nil {
		return LinuxUser{}, err
	}
	return toPublicUser(*user), nil
}

func (b *mockBackend) DeleteUser(name string, _ bool) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	user, err := b.findUserLocked(name)
	if err != nil {
		return err
	}
	gid := user.GID
	users := b.state.Users[:0]
	for _, u := range b.state.Users {
		if u.Username != name {
			users = append(users, u)
		}
	}
	b.state.Users = users
	for i := range b.state.Groups {
		b.state.Groups[i].Members = removeString(b.state.Groups[i].Members, name)
		if b.state.Groups[i].Members == nil {
			b.state.Groups[i].Members = []string{}
		}
	}
	// 비어 있는 개인 그룹은 함께 정리한다.
	groups := b.state.Groups[:0]
	for _, g := range b.state.Groups {
		if !(g.Name == name && g.GID == gid && len(g.Members) == 0) {
			groups = append(groups, g)
		}
	}
	b.state.Groups = groups
	return b.persistLocked()
}

func (b *mockBackend) SetPassword(name, password string) error {
	if problem := validatePassword(password); problem != "" {
		return badRequest("%s", problem)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), b.bcryptRounds)
	if err != nil {
		return err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	user, err := b.findUserLocked(name)
	if err != nil {
		return err
	}
	s := string(hash)
	user.PasswordHash = &s
	return b.persistLocked()
}

func (b *mockBackend) ListGroups() ([]LinuxGroup, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	groups := make([]LinuxGroup, 0, len(b.state.Groups))
	for _, group := range b.state.Groups {
		members := append([]string{}, group.Members...)
		if members == nil {
			members = []string{}
		}
		groups = append(groups, LinuxGroup{Name: group.Name, GID: group.GID, Members: members})
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].GID < groups[j].GID })
	return groups, nil
}

func (b *mockBackend) CreateGroup(name string) (LinuxGroup, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, group := range b.state.Groups {
		if group.Name == name {
			return LinuxGroup{}, conflict("이미 존재하는 그룹입니다: %s", name)
		}
	}
	group := LinuxGroup{Name: name, GID: b.state.NextGID, Members: []string{}}
	b.state.NextGID++
	b.state.Groups = append(b.state.Groups, group)
	if err := b.persistLocked(); err != nil {
		return LinuxGroup{}, err
	}
	return group, nil
}

func (b *mockBackend) DeleteGroup(name string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	group, err := b.findGroupLocked(name)
	if err != nil {
		return err
	}
	for _, user := range b.state.Users {
		if user.GID == group.GID {
			return conflict("사용자의 기본 그룹은 삭제할 수 없습니다.")
		}
	}
	groups := b.state.Groups[:0]
	for _, g := range b.state.Groups {
		if g.Name != name {
			groups = append(groups, g)
		}
	}
	b.state.Groups = groups
	for i := range b.state.Users {
		b.state.Users[i].Groups = removeString(b.state.Users[i].Groups, name)
	}
	return b.persistLocked()
}

func (b *mockBackend) AddMember(groupName, username string) (LinuxGroup, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	group, err := b.findGroupLocked(groupName)
	if err != nil {
		return LinuxGroup{}, err
	}
	user, err := b.findUserLocked(username)
	if err != nil {
		return LinuxGroup{}, err
	}
	if !containsString(group.Members, username) {
		group.Members = append(group.Members, username)
	}
	if !containsString(user.Groups, groupName) {
		user.Groups = append(user.Groups, groupName)
	}
	if err := b.persistLocked(); err != nil {
		return LinuxGroup{}, err
	}
	return LinuxGroup{Name: group.Name, GID: group.GID,
		Members: append([]string{}, group.Members...)}, nil
}

func (b *mockBackend) RemoveMember(groupName, username string) (LinuxGroup, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	group, err := b.findGroupLocked(groupName)
	if err != nil {
		return LinuxGroup{}, err
	}
	user, err := b.findUserLocked(username)
	if err != nil {
		return LinuxGroup{}, err
	}
	if user.GID == group.GID && group.Name == username {
		return LinuxGroup{}, conflict("개인 기본 그룹에서는 제거할 수 없습니다.")
	}
	group.Members = removeString(group.Members, username)
	if group.Members == nil {
		group.Members = []string{}
	}
	user.Groups = removeString(user.Groups, groupName)
	if err := b.persistLocked(); err != nil {
		return LinuxGroup{}, err
	}
	return LinuxGroup{Name: group.Name, GID: group.GID,
		Members: append([]string{}, group.Members...)}, nil
}

func (b *mockBackend) TerminalUser(username string) (*terminalUserInfo, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.state.Users {
		user := &b.state.Users[i]
		if user.Username != username {
			continue
		}
		if user.UID < 1000 || user.UID >= 65534 || isReservedName(username) {
			return nil, forbidden("시스템 계정으로는 터미널을 열 수 없습니다.")
		}
		if user.Locked {
			return nil, forbidden("잠긴 계정으로는 터미널을 열 수 없습니다.")
		}
		return &terminalUserInfo{
			Username: user.Username, Shell: user.Shell, Home: user.Home,
			UID: intPtr(user.UID), GID: intPtr(user.GID), Locked: false,
		}, nil
	}
	return nil, nil
}

// ---- 가상 서비스 ----

func normalizeUnitName(unit string) string {
	if strings.Contains(unit, ".") {
		return unit
	}
	return unit + ".service"
}

func (b *mockBackend) servicesLocked() []storedService {
	if b.state.Services == nil {
		b.state.Services = seedServices()
	}
	return b.state.Services
}

func (b *mockBackend) ListServices() ([]ServiceInfo, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	services := b.servicesLocked()
	out := make([]ServiceInfo, 0, len(services))
	for _, service := range services {
		out = append(out, service.ServiceInfo)
	}
	return out, nil
}

func (b *mockBackend) ServiceAction(unit string, action serviceAction) (ServiceInfo, error) {
	if problem := validateServiceUnit(unit); problem != "" {
		return ServiceInfo{}, badRequest("%s", problem)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	normalized := normalizeUnitName(unit)
	services := b.servicesLocked()
	for i := range services {
		service := &services[i]
		if service.Unit != normalized {
			continue
		}
		at := time.Now().UTC().Format("2006-01-02T15:04:05.000Z07:00")
		if action == serviceStop {
			service.ActiveState = "inactive"
			service.SubState = "dead"
			service.Logs = append(service.Logs,
				fmt.Sprintf("%s %s: Stopped %s.", at, normalized, service.Description))
		} else {
			verb := "Started"
			if action == serviceRestart {
				verb = "Restarted"
			}
			service.ActiveState = "active"
			service.SubState = "running"
			service.Logs = append(service.Logs,
				fmt.Sprintf("%s %s: %s %s.", at, normalized, verb, service.Description))
		}
		if len(service.Logs) > 200 {
			service.Logs = service.Logs[len(service.Logs)-200:]
		}
		if err := b.persistLocked(); err != nil {
			return ServiceInfo{}, err
		}
		return service.ServiceInfo, nil
	}
	return ServiceInfo{}, notFound("서비스 '%s'을(를) 찾을 수 없습니다.", normalized)
}

func (b *mockBackend) ServiceLogs(unit string, lines int) ([]string, error) {
	if problem := validateServiceUnit(unit); problem != "" {
		return nil, badRequest("%s", problem)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	normalized := normalizeUnitName(unit)
	for _, service := range b.servicesLocked() {
		if service.Unit != normalized {
			continue
		}
		clamped := lines
		if clamped <= 0 {
			clamped = 200
		}
		if clamped > 1000 {
			clamped = 1000
		}
		if clamped > len(service.Logs) {
			clamped = len(service.Logs)
		}
		return append([]string{}, service.Logs[len(service.Logs)-clamped:]...), nil
	}
	return nil, notFound("서비스 '%s'을(를) 찾을 수 없습니다.", normalized)
}

// ---- 가상 프로세스 ----

func (b *mockBackend) processesLocked() []ProcessInfo {
	if b.state.Processes == nil {
		b.state.Processes = seedProcesses()
	}
	return b.state.Processes
}

func (b *mockBackend) ListProcesses() ([]ProcessInfo, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]ProcessInfo{}, b.processesLocked()...), nil
}

func (b *mockBackend) KillProcess(pid int) error {
	if pid <= 1 {
		return badRequest("프로세스 번호가 올바르지 않습니다.")
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	processes := b.processesLocked()
	for i, proc := range processes {
		if proc.PID == pid {
			b.state.Processes = append(processes[:i], processes[i+1:]...)
			return b.persistLocked()
		}
	}
	return notFound("프로세스 %d을(를) 찾을 수 없습니다.", pid)
}
