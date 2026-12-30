package agent

// LinuxUser는 사용자 목록 항목이다. JSON 필드는 Node판 계약과 동일하다.
type LinuxUser struct {
	Username  string   `json:"username"`
	UID       int      `json:"uid"`
	GID       int      `json:"gid"`
	Home      string   `json:"home"`
	Shell     string   `json:"shell"`
	Groups    []string `json:"groups"`
	Locked    bool     `json:"locked"`
	ExpiresAt *string  `json:"expiresAt"`
}

// LinuxGroup은 그룹 목록 항목이다.
type LinuxGroup struct {
	Name    string   `json:"name"`
	GID     int      `json:"gid"`
	Members []string `json:"members"`
}

// ServiceInfo는 서비스 목록 항목이다.
type ServiceInfo struct {
	Unit        string `json:"unit"`
	Description string `json:"description"`
	ActiveState string `json:"activeState"`
	SubState    string `json:"subState"`
	Enabled     *bool  `json:"enabled"`
}

// ProcessInfo는 프로세스 목록 항목이다.
type ProcessInfo struct {
	PID         int     `json:"pid"`
	User        string  `json:"user"`
	CPUPercent  float64 `json:"cpuPercent"`
	MemoryBytes int64   `json:"memoryBytes"`
	Command     string  `json:"command"`
}

// createUserInput은 사용자 생성 입력이다. Password가 nil이면 비밀번호 미설정.
type createUserInput struct {
	Username string
	Password *string
	Shell    string
	Groups   []string
}

// patchUserInput은 사용자 수정 입력이다. nil 필드는 변경하지 않는다.
type patchUserInput struct {
	Shell  *string
	Groups []string // nil이면 변경 없음, 빈 슬라이스면 보조 그룹 전부 제거
	Locked *bool
}

// terminalUserInfo는 터미널 세션 대상 사용자 정보다.
type terminalUserInfo struct {
	Username string
	Shell    string
	Home     string
	UID      *int
	GID      *int
	// GroupIDs는 보조 그룹 gid 목록이다. 터미널 자식의 그룹을 정확히
	// 이 목록으로 설정한다.
	GroupIDs []int
	Locked   bool
}

type serviceAction string

const (
	serviceStart   serviceAction = "start"
	serviceStop    serviceAction = "stop"
	serviceRestart serviceAction = "restart"
)

// backend는 에이전트 백엔드(mock/host) 공통 인터페이스다.
// 허용목록 작업만 존재한다. 임의 명령 실행은 이 인터페이스에 없다.
type backend interface {
	Mode() string // "mock" | "host"
	ListUsers() ([]LinuxUser, error)
	CreateUser(input createUserInput) (LinuxUser, error)
	PatchUser(name string, patch patchUserInput) (LinuxUser, error)
	DeleteUser(name string, removeHome bool) error
	SetPassword(name, password string) error
	ListGroups() ([]LinuxGroup, error)
	CreateGroup(name string) (LinuxGroup, error)
	DeleteGroup(name string) error
	AddMember(group, username string) (LinuxGroup, error)
	RemoveMember(group, username string) (LinuxGroup, error)
	TerminalUser(username string) (*terminalUserInfo, error)
	ListServices() ([]ServiceInfo, error)
	ServiceAction(unit string, action serviceAction) (ServiceInfo, error)
	ServiceLogs(unit string, lines int) ([]string, error)
	ListProcesses() ([]ProcessInfo, error)
	KillProcess(pid int) error
}

func boolPtr(v bool) *bool { return &v }
func intPtr(v int) *int    { return &v }
