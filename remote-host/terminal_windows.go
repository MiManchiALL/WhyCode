package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"unsafe"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/windows"
)

var terminalAvailable = windows.NewLazySystemDLL("kernel32.dll").NewProc("CreatePseudoConsole").Find() == nil

// Each model terminal owns a console and a Job. Keep draining its output while
// closing the console, including on Windows versions where ClosePseudoConsole blocks.
func runTerminal(ctx context.Context, stream ssh.Channel, cmd *exec.Cmd) (result error) {
	if !terminalAvailable {
		return errors.New("当前 Windows 主机不支持 ConPTY")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if cmd.Err != nil {
		return cmd.Err
	}
	input, send, err := os.Pipe()
	if err != nil {
		return err
	}
	defer send.Close()
	output, writer, err := os.Pipe()
	if err != nil {
		input.Close()
		return err
	}
	var console windows.Handle
	err = windows.CreatePseudoConsole(windows.Coord{X: 120, Y: 30}, windows.Handle(input.Fd()), windows.Handle(writer.Fd()), 0, &console)
	input.Close()
	writer.Close()
	if err != nil {
		output.Close()
		return err
	}
	drain := make(chan error, 1)
	go func() {
		_, err := io.Copy(stream, output)
		output.Close()
		drain <- err
	}()
	defer func() {
		windows.ClosePseudoConsole(console)
		result = errors.Join(result, <-drain)
	}()
	job, err := newOwnedJob()
	if err != nil {
		return err
	}
	defer windows.CloseHandle(job)
	process, err := startTerminal(cmd, job, console)
	if err != nil {
		return fmt.Errorf("启动 PowerShell 失败（工作目录 %s）：%w", cmd.Dir, err)
	}
	// Console output is merged on stdout. Reserve stderr for the startup acknowledgement and diagnostics.
	if _, err := stream.Stderr().Write([]byte{0}); err != nil {
		process.Release()
		return err
	}
	go func() { _, _ = io.Copy(send, stream); _ = send.Close() }()
	done := make(chan error, 1)
	go func() {
		state, err := process.Wait()
		if err == nil && !state.Success() {
			err = &exec.ExitError{ProcessState: state}
		}
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		if err := windows.TerminateJobObject(job, 1); err != nil {
			return err
		}
		return <-done
	}
}

func startTerminal(cmd *exec.Cmd, job, console windows.Handle) (*os.Process, error) {
	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, err
	}
	defer attributes.Delete()
	if err := attributes.Update(0x2000d /* PROC_THREAD_ATTRIBUTE_JOB_LIST */, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return nil, err
	}
	// PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE takes HPCON itself, not a pointer to the handle.
	hpc := *(*unsafe.Pointer)(unsafe.Pointer(&console))
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, unsafe.Sizeof(console)); err != nil {
		return nil, err
	}
	startup := windows.StartupInfoEx{}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	// Leave the three standard handles empty for ConPTY. Otherwise a host with
	// redirected stdio passes its own pipes to PowerShell even with inherit=false.
	startup.Flags = windows.STARTF_USESTDHANDLES
	startup.ProcThreadAttributeList = attributes.List()
	app, err := windows.UTF16PtrFromString(cmd.Path)
	if err != nil {
		return nil, err
	}
	args, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(cmd.Args))
	if err != nil {
		return nil, err
	}
	cwd, err := windows.UTF16PtrFromString(cmd.Dir)
	if err != nil {
		return nil, err
	}
	var process windows.ProcessInformation
	if err := windows.CreateProcess(app, args, nil, nil, false, windows.EXTENDED_STARTUPINFO_PRESENT, nil, cwd, &startup.StartupInfo, &process); err != nil {
		return nil, err
	}
	defer windows.CloseHandle(process.Process)
	windows.CloseHandle(process.Thread)
	return os.FindProcess(int(process.ProcessId))
}
