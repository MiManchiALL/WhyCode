package main

import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// The bundle contains the host key and the controller's public key, never its private key.
type configuration struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	HostKey       string `json:"hostKey"`
	ControllerKey string `json:"controllerKey"`
	NetworkSecret string `json:"networkSecret"`
	Relay         string `json:"relay"`
	Port          int    `json:"port"`
	LAN           bool   `json:"lan"`
}

type request struct {
	Action         string            `json:"action"`
	Operation      string            `json:"operation"`
	Args           []string          `json:"args"`
	Cwd            string            `json:"cwd"`
	ID             string            `json:"id"`
	KeepWorkspaces bool              `json:"keepWorkspaces"`
	Screenshot     screenshotRequest `json:"screenshot"`
}

var validID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func main() {
	if len(os.Args) == 4 && os.Args[1] == "pack" {
		if err := pack(os.Args[2], os.Args[3]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "capture" {
		var r screenshotRequest
		err := json.NewDecoder(io.LimitReader(os.Stdin, 16*1024)).Decode(&r)
		if err == nil {
			err = capture(os.Stdout, r)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "screenshot" {
		if err := screenshotWorker(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	directory := filepath.Dir(executable)
	configPath := filepath.Join(directory, "connection.json")
	directory, err = filepath.EvalSymlinks(directory)
	if err != nil {
		return err
	}
	release, err := lockBundle(directory)
	if err != nil {
		return err
	}
	defer release()
	data, err := os.ReadFile(configPath)
	if err != nil {
		return err
	}
	var config configuration
	if err = json.Unmarshal(data, &config); err != nil {
		return err
	}
	if !validID.MatchString(config.ID) || config.Port < 1 || config.Port > 65535 {
		return errors.New("连接包配置无效")
	}
	root := filepath.Join(directory, "data")
	{
		fmt.Printf("WhyCode 远端主机 · %s\n\n", config.Name)
		fmt.Println("允许配对的 WhyCode 读取和修改文件、运行命令及截图。权限与当前 Windows 用户相同。")
		fmt.Println("工作目录和临时文件保存在本连接包的 data 文件夹。不会安装系统服务。")
		fmt.Print("\n输入 CONNECT 开始；输入 CLEAN 清理临时文件；输入 DELETE 清理所有工作文件：")
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		switch strings.TrimSpace(line) {
		case "CLEAN":
			return cleanData(root, true)
		case "DELETE":
			return cleanData(root, false)
		case "CONNECT":
		default:
			return nil
		}
	}
	if err = os.MkdirAll(root, 0700); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	serverKey, err := ssh.ParsePrivateKey([]byte(config.HostKey))
	if err != nil {
		return errors.New("连接包主机密钥无效")
	}
	controllerKey, _, _, _, err := ssh.ParseAuthorizedKey([]byte(config.ControllerKey))
	if err != nil {
		return errors.New("连接包授权密钥无效")
	}
	sshConfig := &ssh.ServerConfig{PublicKeyCallback: func(metadata ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
		if metadata.User() != "whycode" || subtle.ConstantTimeCompare(key.Marshal(), controllerKey.Marshal()) != 1 {
			return nil, errors.New("此控制端未获授权")
		}
		return nil, nil
	}, MaxAuthTries: 2}
	sshConfig.AddHostKey(serverKey)
	address := "127.0.0.1"
	if config.LAN {
		address = "0.0.0.0"
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("%s:%d", address, config.Port))
	if err != nil {
		return err
	}
	defer listener.Close()
	if config.Relay != "" && !config.LAN {
		rpcListener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return err
		}
		rpcAddress := rpcListener.Addr().String()
		_ = rpcListener.Close()
		args := []string{"--no-tun", "--ipv4", "10.238.0.2", "--no-listener", "--peers", config.Relay,
			"--tcp-whitelist", fmt.Sprint(config.Port), "--udp-whitelist", "0", "--relay-network-whitelist", "--rpc-portal", rpcAddress}
		cmd := exec.Command(filepath.Join(directory, "easytier-core.exe"), args...)
		cmd.Env = append(os.Environ(), "ET_NETWORK_NAME=whycode-"+config.ID, "ET_NETWORK_SECRET="+config.NetworkSecret)
		finished := make(chan struct{})
		go func() {
			defer close(finished)
			if err := runOwned(ctx, cmd); err != nil && ctx.Err() == nil {
				fmt.Fprintln(os.Stderr, "组网组件已退出:", err)
			}
			stop()
		}()
		defer func() { stop(); <-finished }()
	}
	var clients sync.WaitGroup
	var resources sync.RWMutex
	go func() { <-ctx.Done(); _ = listener.Close() }()
	fmt.Printf("\n已允许连接，端口 %d。关闭此窗口或按 Ctrl+C 可立即停止。\n", config.Port)
	for {
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			break
		}
		clients.Add(1)
		go func() { defer clients.Done(); serve(ctx, conn, sshConfig, root, config.ID, stop, &resources) }()
	}
	stop()
	clients.Wait()
	return nil
}

func serve(parent context.Context, conn net.Conn, config *ssh.ServerConfig, root, id string, stop context.CancelFunc, resources *sync.RWMutex) {
	defer conn.Close()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	go func() { <-ctx.Done(); _ = conn.Close() }()
	handshake := time.AfterFunc(15*time.Second, func() { _ = conn.Close() })
	client, channels, requests, err := ssh.NewServerConn(heartbeatConnection{conn}, config)
	handshake.Stop()
	if err != nil {
		return
	}
	defer client.Close()
	go func() {
		for r := range requests {
			_ = r.Reply(r.Type == "keepalive@openssh.com", nil)
		}
	}()
	go func() { _ = client.Wait(); cancel() }()
	var sessions sync.WaitGroup
	var operations sync.Map
	for ch := range channels {
		if ch.ChannelType() != "session" {
			_ = ch.Reject(ssh.UnknownChannelType, "仅支持 WhyCode 会话")
			continue
		}
		stream, requests, err := ch.Accept()
		if err != nil {
			continue
		}
		sessions.Add(1)
		go func() {
			defer sessions.Done()
			defer stream.Close()
			session(ctx, stream, requests, root, id, stop, resources, &operations)
		}()
	}
	cancel()
	sessions.Wait()
}

// The controller sends SSH keepalives while idle. A lost network must also end
// the host's owned jobs, even when the OS has not reported a broken TCP socket.
type heartbeatConnection struct{ net.Conn }

func (c heartbeatConnection) Read(p []byte) (int, error) {
	if err := c.SetReadDeadline(time.Now().Add(45 * time.Second)); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

func session(parent context.Context, stream ssh.Channel, requests <-chan *ssh.Request, root, id string, stop context.CancelFunc, resources *sync.RWMutex, operations *sync.Map) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	first, ok := <-requests
	if !ok {
		return
	}
	var payload struct{ Value string }
	if ssh.Unmarshal(first.Payload, &payload) != nil {
		_ = first.Reply(false, nil)
		return
	}
	if first.Type == "subsystem" && payload.Value == "sftp" {
		resources.RLock()
		_ = first.Reply(true, nil)
		go func() {
			for r := range requests {
				_ = r.Reply(false, nil)
			}
		}()
		server, err := sftp.NewServer(stream)
		if err == nil {
			_ = server.Serve()
		}
		resources.RUnlock()
		if server != nil {
			_ = server.Close()
		}
		return
	}
	if first.Type != "exec" || !strings.HasPrefix(payload.Value, "whycode ") {
		_ = first.Reply(false, nil)
		return
	}
	bytes, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(payload.Value, "whycode "))
	var command request
	if err != nil || json.Unmarshal(bytes, &command) != nil || !validID.MatchString(command.Operation) {
		_ = first.Reply(false, nil)
		return
	}
	if command.Action == "cancel" {
		_ = first.Reply(true, nil)
		if cancelOperation, found := operations.Load(command.Operation); found {
			cancelOperation.(context.CancelFunc)()
		}
		_, _ = stream.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
		return
	}
	if _, exists := operations.LoadOrStore(command.Operation, cancel); exists {
		_ = first.Reply(false, nil)
		return
	}
	defer operations.Delete(command.Operation)
	_ = first.Reply(true, nil)
	go func() {
		for r := range requests {
			if r.Type == "signal" {
				cancel()
				_ = r.Reply(true, nil)
			} else {
				_ = r.Reply(false, nil)
			}
		}
		cancel()
	}()
	code := uint32(0)
	if command.Action == "cleanup" {
		if resources.TryLock() {
			err = execute(ctx, stream, command, root, id)
			resources.Unlock()
		} else {
			err = errors.New("远端仍有文件或命令操作，请停止后重试")
		}
	} else {
		resources.RLock()
		err = execute(ctx, stream, command, root, id)
		resources.RUnlock()
	}
	if err != nil {
		code = 1
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = uint32(exit.ExitCode())
		}
		fmt.Fprintln(stream.Stderr(), err)
	}
	_, _ = stream.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
	if err == nil && command.Action == "cleanup" {
		_ = stream.Close()
		stop()
	}
}

func execute(ctx context.Context, stream ssh.Channel, r request, root, id string) error {
	switch r.Action {
	case "hello":
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		return json.NewEncoder(stream).Encode(map[string]any{"version": 1, "id": id, "home": home, "root": root, "platform": "win32"})
	case "realpath":
		if !filepath.IsAbs(r.Cwd) {
			return errors.New("需要绝对路径")
		}
		value, err := filepath.EvalSymlinks(r.Cwd)
		if os.IsNotExist(err) {
			return json.NewEncoder(stream).Encode(map[string]string{"code": "ENOENT"})
		}
		if err != nil {
			return err
		}
		return json.NewEncoder(stream).Encode(map[string]string{"path": value})
	case "workspace", "scratch", "remove-scratch":
		if !validID.MatchString(r.ID) {
			return errors.New("会话标识无效")
		}
		kind := "scratch"
		if r.Action == "workspace" {
			kind = "workspaces"
		}
		directory, err := ownedDirectory(root, kind, r.ID)
		if err != nil {
			return err
		}
		if r.Action == "remove-scratch" {
			return os.RemoveAll(directory)
		}
		if err = os.MkdirAll(directory, 0700); err != nil {
			return err
		}
		return json.NewEncoder(stream).Encode(map[string]string{"path": directory})
	case "cleanup":
		return cleanData(root, r.KeepWorkspaces)
	case "screenshot":
		return remoteScreenshot(ctx, stream, stream.Stderr(), r.Screenshot)
	case "command":
		if !filepath.IsAbs(r.Cwd) {
			return errors.New("工作目录必须是绝对路径")
		}
		cmd := exec.Command("powershell.exe", r.Args...)
		cmd.Dir = r.Cwd
		cmd.Stdout = stream
		cmd.Stderr = stream.Stderr()
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return err
		}
		defer stdin.Close()
		go func() { _, _ = io.Copy(stdin, stream); _ = stdin.Close() }()
		cmd.WaitDelay = 5 * time.Second
		return runOwned(ctx, cmd)
	default:
		return errors.New("未知远端主机操作")
	}
}

// Only fixed descendants of this bundle are ever removed; links are not followed.
func ownedDirectory(root string, parts ...string) (string, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	path := root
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
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil {
			return "", err
		}
		if !strings.EqualFold(filepath.Clean(resolved), path) {
			return "", errors.New("受管目录不能经过链接")
		}
	}
	return path, nil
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
	return nil
}

func pack(directory, destination string) error {
	file, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	z := zip.NewWriter(file)
	err = filepath.WalkDir(directory, func(path string, entry os.DirEntry, failure error) error {
		if failure != nil {
			return failure
		}
		if entry.IsDir() {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return errors.New("连接包不允许链接")
		}
		name, err := filepath.Rel(directory, path)
		if err != nil {
			return err
		}
		target, err := z.Create(filepath.ToSlash(name))
		if err != nil {
			return err
		}
		source, err := os.Open(path)
		if err != nil {
			return err
		}
		defer source.Close()
		_, err = io.Copy(target, source)
		return err
	})
	closeErr := errors.Join(z.Close(), file.Close())
	if err != nil || closeErr != nil {
		_ = os.Remove(destination)
	}
	return errors.Join(err, closeErr)
}
