//go:build linux

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf8"
)

type skillScan struct {
	MaxDepth       int   `json:"maxDepth"`
	MaxDirectories int   `json:"maxDirectories"`
	MaxEntries     int   `json:"maxEntries"`
	MaxFileBytes   int64 `json:"maxFileBytes"`
	MaxBytes       int64 `json:"maxBytes"`
	MaxInlineBytes int64 `json:"maxInlineBytes"`
	MaxReply       int   `json:"maxReply"`
}

type skillFile struct {
	Directory string `json:"directory"`
	Signature string `json:"signature,omitempty"`
	Document  []byte `json:"document,omitempty"`
}

// The index is only a read optimization. A missing root is empty, whereas an
// incomplete root must be read normally by Core, including its diagnostics.
func writeSkillIndex(args []string, out io.Writer) error {
	var scan skillScan
	if len(args) < 2 || json.Unmarshal([]byte(args[0]), &scan) != nil {
		return errors.New("invalid skill index arguments")
	}
	roots := make([][]skillFile, len(args)-1)
	for i, root := range args[1:] {
		files := []skillFile{}
		if err := scan.walk(root, "", 0, &files); err == nil {
			roots[i] = files
		}
	}
	data, err := json.Marshal(roots)
	if err != nil {
		return err
	}
	if len(data) > scan.MaxReply {
		data = []byte("null")
	}
	_, err = out.Write(data)
	return err
}

func (s *skillScan) walk(path, relative string, depth int, files *[]skillFile) error {
	if s.MaxDirectories <= 0 || s.MaxEntries <= 0 {
		return io.ErrShortBuffer
	}
	dir, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if depth == 0 && os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer dir.Close()
	s.MaxDirectories--
	for {
		entries, err := dir.ReadDir(128)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			s.MaxEntries--
			if s.MaxEntries < 0 || !utf8.ValidString(entry.Name()) {
				return io.ErrShortBuffer
			}
			name := entry.Name()
			if entry.IsDir() && depth < s.MaxDepth && name[0] != '.' {
				if err := s.walk(filepath.Join(path, name), filepath.Join(relative, name), depth+1, files); err != nil {
					return err
				}
			} else if depth > 0 && name == "SKILL.md" && entry.Type().IsRegular() {
				file, err := s.readFile(filepath.Join(path, name), relative)
				if err != nil {
					return err
				}
				*files = append(*files, file)
			}
		}
	}
}

func (s *skillScan) readFile(path, relative string) (skillFile, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return skillFile{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return skillFile{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > s.MaxFileBytes || info.Size() > s.MaxBytes {
		return skillFile{}, io.ErrShortBuffer
	}
	s.MaxBytes -= info.Size()
	reader := io.LimitReader(file, info.Size()+1)
	if info.Size() > 0 && info.Size() <= s.MaxInlineBytes {
		data, err := io.ReadAll(reader)
		if err != nil || int64(len(data)) != info.Size() {
			return skillFile{}, io.ErrUnexpectedEOF
		}
		s.MaxInlineBytes -= info.Size()
		return skillFile{Directory: relative, Document: data}, nil
	}
	hash := sha256.New()
	n, err := io.Copy(hash, reader)
	if err != nil || n != info.Size() {
		return skillFile{}, io.ErrUnexpectedEOF
	}
	return skillFile{Directory: relative, Signature: hex.EncodeToString(hash.Sum(nil))}, nil
}
