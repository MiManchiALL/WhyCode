//go:build linux

// The helper lives only for its SSH channel. It owns no credentials or project data.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
)

const protocol = 6
const maxTasks = 32

type request struct {
	ID         string          `json:"id"`
	Method     string          `json:"method"`
	Task       string          `json:"task"`
	Command    string          `json:"command"`
	Shell      string          `json:"shell"`
	Executable string          `json:"executable"`
	Args       []string        `json:"args"`
	Cwd        string          `json:"cwd"`
	Data       []byte          `json:"data"`
	PTY        bool            `json:"pty"`
	Cols       uint16          `json:"cols"`
	Rows       uint16          `json:"rows"`
	End        bool            `json:"end"`
	Capture    *captureOptions `json:"capture"`
}
type response struct {
	ID      string            `json:"id,omitempty"`
	Task    string            `json:"task,omitempty"`
	Event   string            `json:"event,omitempty"`
	Data    []byte            `json:"data,omitempty"`
	Stream  string            `json:"stream,omitempty"`
	Code    *int              `json:"code,omitempty"`
	Error   string            `json:"error,omitempty"`
	Version int               `json:"version,omitempty"`
	Shells  map[string]string `json:"shells,omitempty"`
	Capture *captureResult    `json:"capture,omitempty"`
}
type task struct {
	cmd          *exec.Cmd
	input        io.WriteCloser
	tty          *os.File
	done         chan struct{}
	mu           sync.Mutex
	writing      atomic.Bool
	outputSlots  chan struct{}
	cancelOutput chan struct{}
	outputOnce   sync.Once
	capture      *commandCapture
}
type server struct {
	shells   map[string]string
	mu       sync.Mutex
	tasks    map[string]*task
	output   chan response
	control  chan response
	closing  chan struct{}
	lastPing atomic.Int64
}

func commandShells(login string, dirs []string) map[string]string {
	find := func(name string) string {
		if name != "pwsh" && filepath.IsAbs(login) && filepath.Base(login) == name {
			if _, err := exec.LookPath(login); err == nil {
				return login
			}
		}
		for _, dir := range dirs {
			if !filepath.IsAbs(dir) {
				continue
			}
			if file, err := exec.LookPath(filepath.Join(dir, name)); err == nil {
				return file
			}
		}
		return ""
	}
	shells := map[string]string{}
	for _, name := range []string{"bash", "zsh"} {
		if file := find(name); file != "" {
			shells[name] = file
		}
	}
	if len(shells) == 0 {
		shells["sh"] = "/bin/sh"
	}
	if pwsh := find("pwsh"); pwsh != "" {
		shells["powershell"] = pwsh
	}
	return shells
}

func main() {
	if len(os.Args) > 1 {
		if os.Args[1] == "skill-index" {
			if err := writeSkillIndex(os.Args[2:], os.Stdout); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			return
		}
		if os.Args[1] == "read-text" {
			if err := readTextWindow(os.Args[2:], os.Stdout); err != nil {
				if os.IsNotExist(err) {
					os.Exit(3)
				}
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			return
		}
		if len(os.Args) != 4 || os.Args[1] != "copy-scratch" {
			fmt.Fprintln(os.Stderr, "invalid scratch copy arguments")
			os.Exit(2)
		}
		if err := copyScratch(os.Args[2], os.Args[3], os.Stdin); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	dirs := append(filepath.SplitList(os.Getenv("PATH")), "/usr/bin", "/bin")
	s := &server{shells: commandShells(os.Getenv("SHELL"), dirs), tasks: make(map[string]*task), output: make(chan response, 64), control: make(chan response, 64), closing: make(chan struct{})}
	s.lastPing.Store(time.Now().Unix())
	go s.write()
	go func() {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			if time.Now().Unix()-s.lastPing.Load() > 75 {
				s.shutdown()
				os.Exit(1)
			}
		}
	}()
	scan := bufio.NewScanner(os.Stdin)
	scan.Buffer(make([]byte, 4096), 1024*1024)
	for scan.Scan() {
		var r request
		if err := json.Unmarshal(scan.Bytes(), &r); err != nil || r.ID == "" {
			break
		}
		if r.Method == "input" {
			// A full stdin pipe must not block stop or heartbeat messages.
			go s.respond(r)
		} else {
			s.respond(r)
		}
	}
	s.shutdown()
}

func (s *server) respond(r request) {
	result := s.handle(r)
	result.ID = r.ID
	select {
	case s.control <- result:
	case <-s.closing:
	case <-time.After(5 * time.Second):
		s.shutdown()
	}
}

func (s *server) write() {
	encoder := json.NewEncoder(os.Stdout)
	for {
		var message response
		select {
		case message = <-s.control:
		default:
			select {
			case message = <-s.control:
			case message = <-s.output:
			case <-s.closing:
				return
			}
		}
		if encoder.Encode(message) != nil {
			s.shutdown()
			os.Exit(1)
		}
	}
}

func (s *server) handle(r request) response {
	if r.Method == "hello" || r.Method == "ping" {
		s.lastPing.Store(time.Now().Unix())
		if r.Method == "hello" {
			return response{Version: protocol, Shells: s.shells}
		}
		return response{Version: protocol}
	}
	if r.Method == "start" {
		return s.start(r)
	}
	s.mu.Lock()
	t := s.tasks[r.Task]
	s.mu.Unlock()
	if t == nil {
		// The exit event can still be queued. A finished command cannot append more data.
		if r.Method == "streamOnly" {
			return response{}
		}
		return response{Error: "进程不存在或已结束"}
	}
	var err error
	switch r.Method {
	case "input":
		if !t.writing.CompareAndSwap(false, true) {
			return response{Error: "上一条输入尚未完成"}
		}
		defer t.writing.Store(false)
		t.mu.Lock()
		if r.End {
			err = t.input.Close()
		} else {
			_, err = t.input.Write(r.Data)
		}
		t.mu.Unlock()
	case "resize":
		if t.tty == nil || r.Cols < 1 || r.Rows < 1 {
			err = fmt.Errorf("终端尺寸无效")
		} else {
			err = pty.Setsize(t.tty, &pty.Winsize{Cols: r.Cols, Rows: r.Rows})
		}
	case "stop":
		if !stop(t) {
			err = fmt.Errorf("无法确认进程已停止")
		}
	case "streamOnly":
		// The capture mutex may be held while waiting for space in the output window.
		if t.capture == nil || !t.capture.Progress {
			return response{Error: "进程未启用前台输出传输"}
		}
		t.capture.streamOnly.Store(true)
	case "ack":
		select {
		case <-t.outputSlots:
		default:
		}
	default:
		err = fmt.Errorf("未知请求")
	}
	if err != nil {
		return response{Error: err.Error()}
	}
	return response{}
}

func (s *server) start(r request) response {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.closing:
		return response{Error: "连接已关闭"}
	default:
	}
	if r.Task == "" || s.tasks[r.Task] != nil || len(s.tasks) >= maxTasks || r.Cwd == "" || r.Cwd[0] != '/' {
		return response{Error: "进程身份、目录无效或任务数已达上限"}
	}
	var cmd *exec.Cmd
	switch {
	case r.Shell != "":
		file := s.shells[r.Shell]
		if file == "" || r.Executable != "" || r.Command != "" {
			return response{Error: "无效或不可用的命令 Shell"}
		}
		cmd = exec.Command(file, r.Args...)
	case r.Executable != "":
		if r.Executable[0] != '/' || r.PTY {
			return response{Error: "程序路径必须是绝对路径，且不能用于交互终端"}
		}
		cmd = exec.Command(r.Executable, r.Args...)
	default:
		cmd = exec.Command("/bin/sh", "-c", r.Command)
	}
	cmd.Dir = r.Cwd
	cmd.Env = append(os.Environ(), "PAGER=cat", "GIT_PAGER=cat")
	t := &task{cmd: cmd, done: make(chan struct{}), outputSlots: make(chan struct{}, 8), cancelOutput: make(chan struct{})}
	if r.Capture != nil {
		if r.PTY || r.Executable != "" {
			return response{Error: "仅前台命令可收集日志"}
		}
		capture, err := newCapture(*r.Capture, r.Task)
		if err != nil {
			return response{Error: err.Error()}
		}
		t.capture = capture
	}
	var readers []io.ReadCloser
	var writers []*os.File
	var err error
	if r.PTY {
		if r.Cols == 0 {
			r.Cols = 80
		}
		if r.Rows == 0 {
			r.Rows = 24
		}
		cmd.Env = append(cmd.Env, "TERM=xterm-256color")
		t.tty, err = pty.StartWithSize(cmd, &pty.Winsize{Cols: r.Cols, Rows: r.Rows})
		t.input = t.tty
		readers = []io.ReadCloser{t.tty}
	} else {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		t.input, err = cmd.StdinPipe()
		if err == nil {
			var out, writer *os.File
			out, writer, err = os.Pipe()
			if err == nil {
				cmd.Stdout = writer
				readers = append(readers, out)
				writers = append(writers, writer)
			}
		}
		if err == nil {
			var out, writer *os.File
			out, writer, err = os.Pipe()
			if err == nil {
				cmd.Stderr = writer
				readers = append(readers, out)
				writers = append(writers, writer)
			}
		}
		if err == nil {
			err = cmd.Start()
		}
		for _, writer := range writers {
			writer.Close()
		}
	}
	if err != nil {
		if t.input != nil {
			t.input.Close()
		}
		for _, reader := range readers {
			if reader != nil {
				reader.Close()
			}
		}
		return response{Error: err.Error()}
	}
	s.tasks[r.Task] = t
	var outputs sync.WaitGroup
	for index, reader := range readers {
		outputs.Add(1)
		stream := "stdout"
		if index == 1 {
			stream = "stderr"
		}
		go func(reader io.ReadCloser, stream string) {
			defer outputs.Done()
			if t.capture != nil {
				s.readCaptured(r.Task, t, reader)
			} else {
				s.read(r.Task, t, reader, stream)
			}
		}(reader, stream)
	}
	go func() {
		// Wait on the process first; its descendants must not hold the channel open forever.
		err := cmd.Wait()
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		outputs.Wait()
		for _, reader := range readers {
			reader.Close()
		}
		code := 0
		if err != nil {
			code = cmd.ProcessState.ExitCode()
		}
		exit := response{Task: r.Task, Event: "exit", Code: &code}
		if t.capture != nil {
			exit.Capture = t.capture.finish()
		}
		close(t.done)
		s.mu.Lock()
		delete(s.tasks, r.Task)
		s.mu.Unlock()
		// Exit shares the data queue so consumers observe all accepted output first.
		select {
		case s.output <- exit:
		case <-s.closing:
		}
	}()
	return response{Task: r.Task}
}

func (s *server) read(id string, t *task, reader io.Reader, stream string) {
	buffer := make([]byte, 16*1024)
	for {
		n, err := reader.Read(buffer)
		if n > 0 && !s.sendData(id, t, buffer[:n], stream) {
			return
		}
		if err != nil {
			return
		}
	}
}

func (s *server) sendData(id string, t *task, data []byte, stream string) bool {
	select {
	case t.outputSlots <- struct{}{}:
	case <-t.cancelOutput:
		return false
	case <-s.closing:
		return false
	}
	select {
	case s.output <- response{Task: id, Event: "data", Data: append([]byte(nil), data...), Stream: stream}:
		return true
	case <-t.cancelOutput:
		return false
	case <-s.closing:
		return false
	}
}

// Job control can move the foreground job out of the shell's process group.
// Read its group from our PTY before signalling the shell and losing the controlling terminal.
func foregroundGroup(tty *os.File) int {
	if tty == nil {
		return 0
	}
	conn, err := tty.SyscallConn()
	if err != nil {
		return 0
	}
	var group int32
	if err := conn.Control(func(fd uintptr) {
		syscall.Syscall(syscall.SYS_IOCTL, fd, syscall.TIOCGPGRP, uintptr(unsafe.Pointer(&group)))
	}); err != nil {
		return 0
	}
	return int(group)
}

func stop(t *task) bool {
	t.outputOnce.Do(func() { close(t.cancelOutput) })
	select {
	case <-t.done:
		return true
	default:
	}
	leader := t.cmd.Process.Pid
	job := foregroundGroup(t.tty)
	signal := func(sig syscall.Signal) {
		if job > 1 && job != leader {
			syscall.Kill(-job, sig)
		}
		syscall.Kill(-leader, sig)
	}
	signal(syscall.SIGTERM)
	select {
	case <-t.done:
		return true
	case <-time.After(500 * time.Millisecond):
	}
	signal(syscall.SIGKILL)
	select {
	case <-t.done:
		return true
	case <-time.After(time.Second):
		return false
	}
}

func (s *server) shutdown() {
	s.mu.Lock()
	select {
	case <-s.closing:
		s.mu.Unlock()
		return
	default:
		close(s.closing)
	}
	tasks := make([]*task, 0, len(s.tasks))
	for _, t := range s.tasks {
		tasks = append(tasks, t)
	}
	s.mu.Unlock()
	var wait sync.WaitGroup
	for _, t := range tasks {
		wait.Add(1)
		go func(t *task) { defer wait.Done(); stop(t) }(t)
	}
	wait.Wait()
}
