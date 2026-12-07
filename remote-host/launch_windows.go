package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Window hooks and the message pump run on the screenshot supervisor's locked OS thread.
func launchApplication(ctx context.Context, path string) (description string, failure error) {
	if !filepath.IsAbs(path) || !strings.EqualFold(filepath.Ext(path), ".exe") {
		return "", errors.New("application_path 必须是 .exe 绝对路径")
	}
	executable, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	stat, err := os.Stat(executable)
	if err != nil {
		return "", err
	}
	if !stat.Mode().IsRegular() {
		return "", errors.New("指定路径不是应用程序")
	}
	var existing, similar []windowInfo
	for _, w := range listWindows(nil) {
		if sameExecutable(w.executable, executable) {
			existing = append(existing, w)
		} else if w.executable != "" && strings.EqualFold(filepath.Base(w.executable), filepath.Base(executable)) {
			similar = append(similar, w)
		}
	}
	if len(existing) > 0 {
		return launchDescription("应用已在运行，本次未重复启动", existing), nil
	}
	if len(similar) > 0 {
		return "", fmt.Errorf("存在同名程序，但进程路径不同；请核对路径或用 window_id 截图：\n%s", describeWindows(similar, "", true))
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(job)
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return "", err
	}
	owns := func(pid uint32) bool {
		process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			return false
		}
		defer windows.CloseHandle(process)
		var member int32
		ok, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("IsProcessInJob").Call(uintptr(process), uintptr(job), uintptr(unsafe.Pointer(&member)))
		return ok != 0 && member != 0
	}
	appearances := make(map[uintptr]*appearance)
	defer func() {
		if failure != nil {
			for _, a := range appearances {
				failure = errors.Join(failure, a.restore())
			}
		}
	}()
	lastActivity := time.Now()
	lastForeground := valueCall("GetForegroundWindow")
	var hookError error
	minimize := func(handle uintptr) bool {
		root := valueCall("GetAncestor", handle, 2)
		if root == 0 || valueCall("GetAncestor", root, 1) != valueCall("GetDesktopWindow") || !owns(windowPID(root)) {
			return false
		}
		if !boolCall("IsWindowVisible", root) {
			return true
		}
		a := appearances[root]
		if a == nil {
			a, err = preserveAppearance(windowInfo{handle: root, pid: windowPID(root)})
			if err != nil {
				hookError = err
				return false
			}
			appearances[root] = a
			lastActivity = time.Now()
		}
		if err := a.conceal(); err != nil {
			hookError = err
			return false
		}
		active := valueCall("GetForegroundWindow") == root
		if !boolCall("IsIconic", root) || active {
			lastActivity = time.Now()
			show := uintptr(7)
			if active {
				show = 6
			}
			if err := requireCall("ShowWindowAsync", root, show); err != nil {
				hookError = err
			}
		}
		return true
	}
	foregroundChanged := func() {
		handle := valueCall("GetForegroundWindow")
		if handle == 0 {
			return
		}
		if !owns(windowPID(handle)) {
			lastForeground = handle
			return
		}
		minimize(handle)
		if lastForeground != 0 && boolCall("IsWindow", lastForeground) {
			user32.NewProc("SetForegroundWindow").Call(lastForeground)
		}
	}
	callback := syscall.NewCallback(func(hook, event, handle, object, child, thread, timestamp uintptr) uintptr {
		if event == 3 {
			foregroundChanged()
		} else if event == 0x8001 && object == 0 && child == 0 {
			if _, ok := appearances[handle]; ok {
				delete(appearances, handle)
				lastActivity = time.Now()
			}
		} else if handle != 0 && object == 0 && child == 0 && minimize(handle) {
			lastActivity = time.Now()
		}
		return 0
	})
	var hooks []uintptr
	defer func() {
		for _, hook := range hooks {
			user32.NewProc("UnhookWinEvent").Call(hook)
		}
	}()
	for _, event := range []uintptr{3, 0x16, 0x17, 0x8000, 0x8001, 0x8002} {
		hook, _, err := user32.NewProc("SetWinEventHook").Call(event, event, 0, callback, 0, 0, 2)
		if hook == 0 {
			return "", err
		}
		hooks = append(hooks, hook)
	}
	if err := startMinimized(executable, job); err != nil {
		return "", err
	}
	deadline := time.Now().Add(15 * time.Second)
	nextWindows := time.Time{}
	var ready []windowInfo
	var message [48]byte
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
		for boolCall("PeekMessageW", uintptr(unsafe.Pointer(&message[0])), 0, 0, 0, 1) {
			user32.NewProc("TranslateMessage").Call(uintptr(unsafe.Pointer(&message[0])))
			user32.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&message[0])))
		}
		foregroundChanged()
		if hookError != nil {
			return "", hookError
		}
		if time.Now().Before(nextWindows) {
			continue
		}
		nextWindows = time.Now().Add(100 * time.Millisecond)
		ready = nil
		for _, w := range listWindows(owns) {
			if boolCall("IsWindowVisible", w.handle) {
				minimize(w.handle)
				ready = append(ready, w)
			}
		}
		if hookError != nil {
			return "", hookError
		}
		if len(ready) == 0 || time.Since(lastActivity) < 1500*time.Millisecond {
			continue
		}
		settled := true
		for _, w := range ready {
			settled = settled && boolCall("IsIconic", w.handle)
		}
		foreground := valueCall("GetForegroundWindow")
		if !settled || (foreground != 0 && owns(windowPID(foreground))) {
			continue
		}
		for _, a := range appearances {
			if err := a.restore(); err != nil {
				return "", err
			}
		}
		// Success transfers the started application to the user's desktop. Failure keeps kill-on-close.
		limits.BasicLimitInformation.LimitFlags = 0
		if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
			return "", err
		}
		return launchDescription("已后台启动应用，窗口保持最小化", ready), nil
	}
	return "", errors.New("应用未建立可用的最小化窗口，请核对启动路径")
}
func launchDescription(status string, items []windowInfo) string {
	return status + "，本次未截图。请不带 application_path 再次调用 CaptureScreenshot，按以下候选选择 window_id：\n" + describeWindows(items, "", false)
}
func startMinimized(executable string, job windows.Handle) error {
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return err
	}
	defer attributes.Delete()
	if err := attributes.Update(0x2000d /* PROC_THREAD_ATTRIBUTE_JOB_LIST */, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return err
	}
	startup := windows.StartupInfoEx{}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = windows.STARTF_USESHOWWINDOW | 0x80 // STARTF_FORCEOFFFEEDBACK
	startup.ShowWindow = windows.SW_SHOWMINNOACTIVE
	startup.ProcThreadAttributeList = attributes.List()
	app, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return err
	}
	cwd, err := windows.UTF16PtrFromString(filepath.Dir(executable))
	if err != nil {
		return err
	}
	var process windows.ProcessInformation
	if err := windows.CreateProcess(app, nil, nil, nil, false, windows.CREATE_NO_WINDOW|windows.EXTENDED_STARTUPINFO_PRESENT, nil, cwd, &startup.StartupInfo, &process); err != nil {
		return err
	}
	windows.CloseHandle(process.Thread)
	windows.CloseHandle(process.Process)
	return nil
}
