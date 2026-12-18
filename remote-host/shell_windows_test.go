package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGitBashCandidates(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Portable; Apps", "Git")
	for _, file := range []string{`cmd\git.exe`, `bin\bash.exe`, `usr\bin\bash.exe`} {
		path := filepath.Join(root, file)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", `"`+filepath.Join(root, "cmd")+`"`)
	if got := commandShells()["bash"]; got != filepath.Join(root, "bin", "bash.exe") {
		t.Fatalf("quoted PATH resolved to %q", got)
	}
	if err := os.Remove(filepath.Join(root, "usr", "bin", "bash.exe")); err != nil {
		t.Fatal(err)
	}
	if got := gitBashAt(root); got != "" {
		t.Fatalf("accepted incomplete Git installation %q", got)
	}
}
