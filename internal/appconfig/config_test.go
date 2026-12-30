package appconfig

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInitAndLoadDefaults(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.xml")
	created, err := InitFile(path, InitOptions{AgentMode: "mock"})
	if err != nil || !created {
		t.Fatalf("InitFile created=%v err=%v", created, err)
	}
	cfg, err := Load(path, func(string) (string, bool) { return "", false })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerPort != 8282 {
		t.Fatalf("port=%d want 8282", cfg.ServerPort)
	}
	if cfg.DataDir != filepath.Join(dir, "data", "server") {
		t.Fatalf("dataDir=%s", cfg.DataDir)
	}
	// 다시 init해도 덮어쓰지 않는다.
	if err := SetValue(path, "server.port", "9001"); err != nil {
		t.Fatal(err)
	}
	created, err = InitFile(path, InitOptions{})
	if err != nil || created {
		t.Fatalf("second InitFile created=%v err=%v", created, err)
	}
	cfg, err = LoadFile(path)
	if err != nil || cfg.ServerPort != 9001 {
		t.Fatalf("port after preserve=%v err=%v", cfg, err)
	}
	raw, _ := os.ReadFile(path)
	if !strings.Contains(string(raw), "접속 포트") {
		t.Fatal("주석이 보존되지 않았습니다")
	}
}

func TestEnvOverridesFileAndSecretsFromFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.xml")
	if _, err := InitFile(path, InitOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config", "server.env"),
		[]byte("ADMIN_PASSWORD=secret-pass\nAGENT_TOKEN=token-0123456789abcdef\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"SERVER_PORT": "9100"}
	cfg, err := Load(path, func(name string) (string, bool) {
		value, ok := env[name]
		return value, ok
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerPort != 9100 {
		t.Fatalf("env override port=%d", cfg.ServerPort)
	}
	if cfg.AdminPassword != "secret-pass" || cfg.AgentToken != "token-0123456789abcdef" {
		t.Fatal("비밀 파일에서 읽지 못했습니다")
	}
}

func TestInvalidConfigRejected(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		"port-range": `<configuration version="1"><server><port>70000</port></server></configuration>`,
		"port-text":  `<configuration version="1"><server><port>abc</port></server></configuration>`,
		"unknown":    `<configuration version="1"><server><prt>8282</prt></server></configuration>`,
		"malformed":  `<configuration version="1"><server>`,
		"bad-skin":   `<configuration version="1"><ui><defaultSkin>pink</defaultSkin></ui></configuration>`,
		"bad-bool":   `<configuration version="1"><ui><terminalEnabled>maybe</terminalEnabled></ui></configuration>`,
	} {
		path := filepath.Join(dir, name+".xml")
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadFile(path); err == nil {
			t.Fatalf("%s: 잘못된 설정이 통과했습니다", name)
		}
	}
}

func TestImportLegacyEnv(t *testing.T) {
	dir := t.TempDir()
	envPath := filepath.Join(dir, "server.env")
	if err := os.WriteFile(envPath, []byte("SERVER_PORT=3300\nADMIN_USERNAME=ops\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.xml")
	if _, err := InitFile(path, InitOptions{ImportEnvFiles: []string{envPath}}); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerPort != 8282 || cfg.AdminUsername != "ops" {
		t.Fatalf("legacy import port=%d user=%s", cfg.ServerPort, cfg.AdminUsername)
	}
}
