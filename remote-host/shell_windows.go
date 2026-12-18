package main

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

// Discover once per connection. Never resolve the model's Shell in the project directory.
func commandShells() map[string]string {
	programs := os.Getenv("ProgramFiles")
	defaultPS := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	shells := map[string]string{"powershell": defaultPS}
	roots := []string{}
	dirs := append([]string{filepath.Join(programs, "PowerShell", "7")}, filepath.SplitList(os.Getenv("PATH"))...)
	for _, dir := range dirs {
		dir = filepath.Clean(strings.TrimSpace(dir))
		if !filepath.IsAbs(dir) || strings.HasPrefix(dir, `\\`) {
			continue
		}
		if file := filepath.Join(dir, "pwsh.exe"); shells["powershell"] == defaultPS && regularFile(file) {
			shells["powershell"] = file
		}
		switch strings.ToLower(filepath.Base(dir)) {
		case "bin", "cmd":
			parent := filepath.Dir(dir)
			if strings.EqualFold(filepath.Base(parent), "usr") {
				parent = filepath.Dir(parent)
			}
			roots = append(roots, parent)
		}
	}
	roots = append(roots, filepath.Join(programs, "Git"), filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Git"))
	for _, root := range roots {
		if bash := gitBashAt(root); bash != "" {
			shells["bash"] = bash
			return shells
		}
	}
	for _, hive := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		key, err := registry.OpenKey(hive, `SOFTWARE\GitForWindows`, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		root, kind, err := key.GetStringValue("InstallPath")
		key.Close()
		if err != nil || kind != registry.SZ {
			continue
		}
		if bash := gitBashAt(root); bash != "" {
			shells["bash"] = bash
			break
		}
	}
	return shells
}

// System32\bash.exe launches WSL. Only select the Git for Windows launcher on a local drive.
func gitBashAt(root string) string {
	if !filepath.IsAbs(root) || len(filepath.VolumeName(root)) != 2 {
		return ""
	}
	bash := filepath.Join(root, "bin", "bash.exe")
	if regularFile(bash) && regularFile(filepath.Join(root, "cmd", "git.exe")) && regularFile(filepath.Join(root, "usr", "bin", "bash.exe")) {
		return bash
	}
	return ""
}

func regularFile(file string) bool {
	info, err := os.Stat(file)
	return err == nil && info.Mode().IsRegular()
}
