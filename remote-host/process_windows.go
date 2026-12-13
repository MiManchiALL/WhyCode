package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var processJobs sync.Map
var resumeProcess = windows.NewLazySystemDLL("ntdll.dll").NewProc("NtResumeProcess")

func lockBundle(directory string) (func(), error) {
	name, err := windows.UTF16PtrFromString(fmt.Sprintf("Local\\WhyCodeHost-%x", sha256.Sum256([]byte(strings.ToLower(directory)))))
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateMutex(nil, false, name)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		windows.CloseHandle(handle)
		return nil, errors.New("此连接包正在运行，请先关闭原窗口")
	}
	if err != nil {
		return nil, err
	}
	return func() { windows.CloseHandle(handle) }, nil
}

func runOwned(ctx context.Context, cmd *exec.Cmd) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := startOwned(cmd); err != nil {
		return err
	}
	defer stopOwned(cmd)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = stopOwned(cmd)
		case <-done:
		}
	}()
	return cmd.Wait()
}

// Closing the Job also terminates descendants that outlive PowerShell or keep a stream open.
func newOwnedJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

// Assign the suspended process before it can spawn children.
func startOwned(cmd *exec.Cmd) error {
	job, err := newOwnedJob()
	if err != nil {
		return err
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NO_WINDOW}
	if err = cmd.Start(); err != nil {
		windows.CloseHandle(job)
		return err
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE|windows.PROCESS_SUSPEND_RESUME, false, uint32(cmd.Process.Pid))
	if err == nil {
		defer windows.CloseHandle(process)
		err = windows.AssignProcessToJobObject(job, process)
	}
	if err == nil {
		result, _, _ := resumeProcess.Call(uintptr(process))
		if result != 0 {
			err = fmt.Errorf("NtResumeProcess: %x", result)
		}
	}
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		windows.CloseHandle(job)
		return err
	}
	processJobs.Store(cmd, job)
	return nil
}

func stopOwned(cmd *exec.Cmd) error {
	if value, ok := processJobs.LoadAndDelete(cmd); ok {
		return windows.CloseHandle(value.(windows.Handle))
	}
	return nil
}
