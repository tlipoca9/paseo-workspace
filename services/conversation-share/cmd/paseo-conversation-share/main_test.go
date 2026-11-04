package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestManagementTokenSurvivesRestart(t *testing.T) {
	t.Setenv("PASEO_CONVERSATION_SHARE_TOKEN", "")
	dir := t.TempDir()
	first, err := loadToken(dir, true)
	if err != nil || len(first) != 43 {
		t.Fatalf("generate token: %v", err)
	}
	second, err := loadToken(dir, true)
	if err != nil || first != second {
		t.Fatalf("token changed on restart: %v", err)
	}
	info, err := os.Stat(filepath.Join(dir, "token"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("token file permissions: %v %v", info, err)
	}
	t.Setenv("PASEO_CONVERSATION_SHARE_TOKEN", "explicit-token-configured-by-operator")
	configured, err := loadToken(dir, false)
	if err != nil || configured != "explicit-token-configured-by-operator" {
		t.Fatalf("environment token ignored: %v", err)
	}
}
