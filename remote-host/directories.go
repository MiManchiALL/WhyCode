package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Only fixed descendants of this bundle are ever removed; links are not followed.
func ownedDirectory(root string, parts ...string) (string, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	path := root
	var existing string
	for _, part := range append([]string{""}, parts...) {
		path = filepath.Join(path, part)
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("受管目录不能是文件或链接")
		}
		existing = path
	}
	// EvalSymlinks walks every ancestor. Resolve the deepest existing directory
	// once, including when the remaining directories still need to be created.
	if existing != "" {
		resolved, err := filepath.EvalSymlinks(existing)
		if err != nil {
			return "", err
		}
		if !strings.EqualFold(filepath.Clean(resolved), existing) {
			return "", errors.New("受管目录不能经过链接")
		}
	}
	return path, nil
}

// A fork shares the workspace ID but always owns its own scratch directory.
func sessionDirectories(root string, r request) error {
	if !validID.MatchString(r.ID) || (r.WorkspaceID != "" && !validID.MatchString(r.WorkspaceID)) {
		return errors.New("会话或工作区标识无效")
	}
	scratch, err := ownedDirectory(root, "scratch", r.ID)
	if err != nil {
		return err
	}
	var workspace string
	if r.WorkspaceID != "" {
		workspace, err = ownedDirectory(root, "workspaces", r.WorkspaceID)
		if err != nil {
			return err
		}
	}
	if r.Action == "remove-session" {
		for _, path := range []string{scratch, workspace} {
			if path == "" {
				continue
			}
			if err := os.RemoveAll(path); err != nil {
				return err
			}
			if err := removeEmpty(filepath.Dir(path)); err != nil {
				return err
			}
		}
		return removeEmpty(root)
	}
	if workspace != "" {
		if err := os.MkdirAll(workspace, 0700); err != nil {
			return err
		}
	}
	for _, name := range []string{"Main", "subagents"} {
		child, err := ownedDirectory(scratch, name)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(child, 0700); err != nil {
			return err
		}
	}
	return nil
}

// Rmdir never removes a non-empty directory, even if another session just wrote to it.
func removeEmpty(path string) error {
	err := syscall.Rmdir(path)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ERROR_DIR_NOT_EMPTY) {
		return nil
	}
	return err
}

func cleanData(root string, keepWorkspaces bool) error {
	parts := []string{"scratch"}
	if !keepWorkspaces {
		parts = append(parts, "workspaces")
	}
	for _, part := range parts {
		path, err := ownedDirectory(root, part)
		if err != nil {
			return err
		}
		if err = os.RemoveAll(path); err != nil {
			return err
		}
	}
	return removeEmpty(root)
}
