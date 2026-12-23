//go:build linux

package main

import (
	"maps"
	"os"
	"path/filepath"
	"testing"
)

func TestCommandShells(t *testing.T) {
	bin, custom := t.TempDir(), t.TempDir()
	bash := filepath.Join(bin, "bash")
	zsh := filepath.Join(custom, "zsh")
	pwsh := filepath.Join(bin, "pwsh")
	for _, path := range []string{zsh, pwsh, filepath.Join(custom, "fish")} {
		if err := os.Symlink("/bin/sh", path); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(bash, []byte("#!/bin/sh\n"), 0644); err != nil {
		t.Fatal(err)
	}
	t.Chdir(custom)
	check := func(login string, want map[string]string) {
		t.Helper()
		got := commandShells(login, []string{".", bin})
		if !maps.Equal(got, want) {
			t.Fatalf("SHELL=%q: got %v, want %v", login, got, want)
		}
	}
	check("zsh", map[string]string{"sh": "/bin/sh", "powershell": pwsh})
	check(filepath.Join(custom, "fish"), map[string]string{"sh": "/bin/sh", "powershell": pwsh})
	check(zsh, map[string]string{"zsh": zsh, "powershell": pwsh})
	if err := os.Chmod(bash, 0755); err != nil {
		t.Fatal(err)
	}
	check(zsh, map[string]string{"bash": bash, "zsh": zsh, "powershell": pwsh})
}
