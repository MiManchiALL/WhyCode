package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"
)

var screenshotGate = make(chan struct{}, 1)

func remoteScreenshot(ctx context.Context, output, errors io.Writer, r screenshotRequest) error {
	select {
	case screenshotGate <- struct{}{}:
		defer func() { <-screenshotGate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(executable, "screenshot")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	cmd.Stdout, cmd.Stderr = output, errors
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer stdin.Close()
	if err := cmd.Start(); err != nil {
		return err
	}
	// EOF is cancellation. This supervisor survives a lost parent long enough to restore its window lease.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = stdin.Close()
		case <-done:
		}
	}()
	if err := json.NewEncoder(stdin).Encode(r); err != nil {
		_ = stdin.Close()
		_ = cmd.Wait()
		return err
	}
	return cmd.Wait()
}

func screenshotWorker() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	reader := bufio.NewReader(io.LimitReader(os.Stdin, 16*1024))
	line, err := reader.ReadBytes('\n')
	if err != nil {
		return err
	}
	var r screenshotRequest
	if err := json.Unmarshal(line, &r); err != nil {
		return err
	}
	go func() { _, _ = io.Copy(io.Discard, reader); cancel() }()
	release, err := screenshotThread()
	if err != nil {
		return err
	}
	defer release()
	if r.Target == "window" && r.ApplicationPath != "" {
		description, err := launchApplication(ctx, r.ApplicationPath)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"type": "application-start", "description": description})
	}
	var restore func() error
	if r.Target == "window" {
		window, err := selectWindow(r)
		if err != nil {
			return err
		}
		restore, err = prepareWindow(ctx, window)
		if err != nil {
			return err
		}
		r.WindowID = window.id()
	}
	var output limitedScreenshot
	executable, err := os.Executable()
	if err == nil {
		data, marshalError := json.Marshal(r)
		err = marshalError
		if err == nil {
			cmd := exec.Command(executable, "capture")
			cmd.Stdin = bytes.NewReader(data)
			cmd.Stdout = &output
			cmd.Stderr = os.Stderr
			err = runOwned(ctx, cmd)
		}
	}
	if restore != nil {
		err = errors.Join(err, restore())
	}
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err = os.Stdout.Write(output.buffer.Bytes())
	return err
}

type limitedScreenshot struct{ buffer bytes.Buffer }

func (b *limitedScreenshot) Write(p []byte) (int, error) {
	if b.buffer.Len()+len(p) > 20_000_000 {
		return 0, errors.New("截图超过 20 MB，请缩小截图范围")
	}
	return b.buffer.Write(p)
}
