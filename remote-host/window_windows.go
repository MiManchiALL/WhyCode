package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const temporaryStyles = 0x80000 | 0x20
const positionFlags = 0x4000 | 0x200 | 0x10 | 0x2 | 0x1

type windowInfo struct {
	handle            uintptr
	pid               uint32
	title, executable string
	width, height     int32
}

func (w windowInfo) id() string { return fmt.Sprintf("%d:%d", w.handle, w.pid) }

//go:uintptrescapes
func boolCall(name string, args ...uintptr) bool {
	result, _, _ := user32.NewProc(name).Call(args...)
	return result != 0
}

//go:uintptrescapes
func valueCall(name string, args ...uintptr) uintptr {
	result, _, _ := user32.NewProc(name).Call(args...)
	return result
}

//go:uintptrescapes
func requireCall(name string, args ...uintptr) error {
	result, _, err := user32.NewProc(name).Call(args...)
	if result == 0 {
		return fmt.Errorf("%s 失败: %w", name, err)
	}
	return nil
}
func windowPID(handle uintptr) uint32 {
	var pid uint32
	user32.NewProc("GetWindowThreadProcessId").Call(handle, uintptr(unsafe.Pointer(&pid)))
	return pid
}
func windowStyle(handle uintptr) uintptr { return valueCall("GetWindowLongPtrW", handle, ^uintptr(19)) }
func setWindowStyle(handle, style uintptr) error {
	windows.NewLazySystemDLL("kernel32.dll").NewProc("SetLastError").Call(0)
	result, _, err := user32.NewProc("SetWindowLongPtrW").Call(handle, ^uintptr(19), style)
	if result == 0 && err != windows.ERROR_SUCCESS {
		return err
	}
	return nil
}
func windowPath(pid uint32) string {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(process)
	buffer := make([]uint16, 32768)
	size := uint32(len(buffer))
	if windows.QueryFullProcessImageName(process, 0, &buffer[0], &size) != nil {
		return ""
	}
	return windows.UTF16ToString(buffer[:size])
}
func listWindows(owns func(uint32) bool) []windowInfo {
	var result []windowInfo
	paths := make(map[uint32]string)
	callback := syscall.NewCallback(func(handle, unused uintptr) uintptr {
		title := make([]uint16, 512)
		if valueCall("GetWindowTextW", handle, uintptr(unsafe.Pointer(&title[0])), uintptr(len(title))) == 0 {
			return 1
		}
		var cloaked uint32
		status, _, _ := windows.NewLazySystemDLL("dwmapi.dll").NewProc("DwmGetWindowAttribute").Call(handle, 14, uintptr(unsafe.Pointer(&cloaked)), 4)
		if status == 0 && cloaked != 0 {
			return 1
		}
		pid := windowPID(handle)
		if owns != nil && !owns(pid) {
			return 1
		}
		var rect rectangle
		if !boolCall("GetWindowRect", handle, uintptr(unsafe.Pointer(&rect))) || rect.Right-rect.Left <= 1 || rect.Bottom-rect.Top <= 1 {
			return 1
		}
		path, found := paths[pid]
		if !found {
			path = windowPath(pid)
			paths[pid] = path
		}
		result = append(result, windowInfo{
			handle: handle, pid: pid, title: windows.UTF16ToString(title), executable: path,
			width: rect.Right - rect.Left, height: rect.Bottom - rect.Top,
		})
		return 1
	})
	user32.NewProc("EnumWindows").Call(callback, 0)
	return result
}

func describeWindows(items []windowInfo, query string, pathConflict bool) string {
	// 仅在需要返回候选时查询显示状态，按 ID 截图无需检查其他窗口。
	foreground := valueCall("GetForegroundWindow")
	candidates := make([]windowCandidate, 0, len(items))
	for _, item := range items {
		state := visibleWindow
		switch {
		case item.handle == foreground:
			state = foregroundWindow
		case boolCall("IsIconic", item.handle):
			state = minimizedWindow
		case !boolCall("IsWindowVisible", item.handle):
			state = hiddenWindow
		}
		candidates = append(candidates, windowCandidate{windowInfo: item, state: state})
	}
	return formatWindowCandidates(candidates, query, pathConflict)
}

func selectWindow(r screenshotRequest) (windowInfo, error) {
	items := listWindows(nil)
	var matched []windowInfo
	for _, item := range items {
		if (r.WindowID != "" && item.id() == r.WindowID) || (r.WindowID == "" && strings.EqualFold(item.title, r.WindowTitle)) {
			matched = append(matched, item)
		}
	}
	if len(matched) == 1 {
		return matched[0], nil
	}
	if r.WindowID != "" {
		return windowInfo{}, errors.New("所选 window_id 已失效，请按 window_title 重新获取候选窗口")
	}
	if len(matched) > 1 {
		return windowInfo{}, fmt.Errorf("窗口标题不唯一，请用 window_id 选择：\n%s", describeWindows(matched, "", false))
	}
	if len(items) == 0 {
		return windowInfo{}, fmt.Errorf("找不到窗口「%s」的精确匹配", r.WindowTitle)
	}
	return windowInfo{}, fmt.Errorf("找不到窗口「%s」的精确匹配，请用 window_id 选择：\n%s", r.WindowTitle, describeWindows(items, r.WindowTitle, false))
}

type appearance struct {
	window            windowInfo
	style             uintptr
	color, flags      uint32
	alpha             byte
	styled, concealed bool
}

func preserveAppearance(w windowInfo) (*appearance, error) {
	a := &appearance{window: w, style: windowStyle(w.handle), flags: 2, alpha: 255}
	if a.style&0x80000 != 0 {
		if err := requireCall("GetLayeredWindowAttributes", w.handle, uintptr(unsafe.Pointer(&a.color)), uintptr(unsafe.Pointer(&a.alpha)), uintptr(unsafe.Pointer(&a.flags))); err != nil {
			return nil, err
		}
	}
	return a, nil
}
func (a *appearance) conceal() error {
	if err := setWindowStyle(a.window.handle, windowStyle(a.window.handle)|temporaryStyles); err != nil {
		return err
	}
	a.styled = true
	if err := requireCall("SetLayeredWindowAttributes", a.window.handle, 0, 0, 2); err != nil {
		return err
	}
	a.concealed = true
	return nil
}
func (a *appearance) restore() error {
	if !a.styled || windowPID(a.window.handle) != a.window.pid {
		return nil
	}
	var layerError error
	if a.concealed && a.style&0x80000 != 0 {
		layerError = requireCall("SetLayeredWindowAttributes", a.window.handle, uintptr(a.color), uintptr(a.alpha), uintptr(a.flags))
	}
	return errors.Join(layerError, setWindowStyle(a.window.handle, (windowStyle(a.window.handle)&^temporaryStyles)|(a.style&temporaryStyles)))
}

type windowPlacement struct {
	Length, Flags, Show uint32
	Min, Max            struct{ X, Y int32 }
	Normal              rectangle
}

func waitWindow(ctx context.Context, ready func() bool) error {
	for i := 0; i < 20; i++ {
		if ready() {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
	return errors.New("窗口状态切换未完成")
}

// The lease is held by the screenshot supervisor, not the potentially blocking pixel worker.
func prepareWindow(ctx context.Context, w windowInfo) (func() error, error) {
	h := w.handle
	if boolCall("IsHungAppWindow", h) {
		return nil, errors.New("目标应用没有响应")
	}
	visible, minimized := boolCall("IsWindowVisible", h), boolCall("IsIconic", h)
	if visible && !minimized {
		return func() error { return nil }, nil
	}
	a, err := preserveAppearance(w)
	if err != nil {
		return nil, err
	}
	previous := valueCall("GetWindow", h, 3)
	placement := windowPlacement{}
	placement.Length = uint32(unsafe.Sizeof(placement))
	if err := requireCall("GetWindowPlacement", h, uintptr(unsafe.Pointer(&placement))); err != nil {
		return nil, err
	}
	if err := a.conceal(); err != nil {
		if !a.styled && errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return nil, errors.New("系统拒绝修改窗口样式（Windows 5）。目标应用可能以更高权限运行，请在主机上手动还原或显示窗口后重试。")
		}
		return nil, errors.Join(err, a.restore())
	}
	restore := func() error {
		if windowPID(h) != w.pid {
			return nil
		}
		var failures []error
		if minimized {
			placement.Flags |= 4
			placement.Show = 7
			failures = append(failures, requireCall("SetWindowPlacement", h, uintptr(unsafe.Pointer(&placement))))
			failures = append(failures, waitWindow(context.Background(), func() bool { return boolCall("IsIconic", h) }))
		}
		if !visible {
			failures = append(failures, requireCall("ShowWindowAsync", h, 0))
			failures = append(failures, waitWindow(context.Background(), func() bool { return !boolCall("IsWindowVisible", h) }))
		}
		if a.style&8 != 0 {
			failures = append(failures, requireCall("SetWindowPos", h, ^uintptr(0), 0, 0, 0, 0, positionFlags))
		}
		if previous == 0 || boolCall("IsWindow", previous) {
			insert := previous
			if a.style&8 == 0 && previous != 0 && windowStyle(previous)&8 != 0 {
				insert = 0
			}
			failures = append(failures, requireCall("SetWindowPos", h, insert, 0, 0, 0, 0, positionFlags))
		}
		failures = append(failures, a.restore())
		return errors.Join(failures...)
	}
	err = requireCall("SetWindowPos", h, 1, 0, 0, 0, 0, positionFlags)
	show := uintptr(8)
	if minimized {
		show = 4
	}
	if err == nil {
		err = requireCall("ShowWindowAsync", h, show)
	}
	if err == nil {
		err = waitWindow(ctx, func() bool { return boolCall("IsWindowVisible", h) && !boolCall("IsIconic", h) })
	}
	if err != nil {
		return nil, errors.Join(err, restore())
	}
	return restore, nil
}

func sameExecutable(a, b string) bool {
	return a != "" && strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
