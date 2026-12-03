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

func remoteScreenshot(ctx context.Context, output, stderr io.Writer, r screenshotRequest) error {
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
	// Screen and region captures have no window state to restore. Run the
	// pixel worker directly and keep the network transfer outside its deadline.
	if r.Target == "screen" {
		captureCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		pixels, err := runPixelWorker(captureCtx, executable, stderr, r)
		if err != nil {
			return err
		}
		_, err = output.Write(pixels)
		return err
	}
	if r.Target != "window" {
		return errors.New("截图目标无效")
	}
	cmd := exec.Command(executable, "screenshot")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	cmd.Stdout, cmd.Stderr = output, stderr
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
	if r.ApplicationPath != "" {
		description, err := launchApplication(ctx, r.ApplicationPath)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"type": "application-start", "description": description})
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	window, err := selectWindow(r)
	if err != nil {
		return err
	}
	restore, err := prepareWindow(ctx, window)
	if err != nil {
		return err
	}
	r.WindowID = window.id()
	pixels, err := runPixelWorker(ctx, executable, os.Stderr, r)
	err = errors.Join(err, restore())
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err = os.Stdout.Write(pixels)
	return err
}

func runPixelWorker(ctx context.Context, executable string, stderr io.Writer, r screenshotRequest) ([]byte, error) {
	data, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	var output limitedScreenshot
	cmd := exec.Command(executable, "capture")
	cmd.Stdin = bytes.NewReader(data)
	cmd.Stdout = &output
	cmd.Stderr = stderr
	if err := runOwned(ctx, cmd); err != nil {
		return nil, err
	}
	return output.buffer.Bytes(), ctx.Err()
}

type limitedScreenshot struct{ buffer bytes.Buffer }

func (b *limitedScreenshot) Write(p []byte) (int, error) {
	if b.buffer.Len()+len(p) > 20_000_000 {
		return 0, errors.New("截图超过 20 MB，请缩小截图范围")
	}
	return b.buffer.Write(p)
}
