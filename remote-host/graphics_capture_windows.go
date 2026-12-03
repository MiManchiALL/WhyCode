package main

import (
	"errors"
	"fmt"
	"image"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows Graphics Capture reads the compositor surface, including GPU-rendered
// windows. PrintWindow can report success while returning an entirely blank image.
// These are the WinRT/D3D11 ABI slots from the Windows SDK; no runtime is bundled.
type comObject uintptr

func (p comObject) vtable() unsafe.Pointer {
	return *(*unsafe.Pointer)(unsafe.Pointer(p))
}

// COM writes results through pointers passed as uintptr. Keep their storage
// stable across stack growth in this wrapper and the underlying syscall.
//
//go:uintptrescapes
func (p comObject) call(slot int, args ...uintptr) uintptr {
	function := *(*uintptr)(unsafe.Add(p.vtable(), uintptr(slot)*unsafe.Sizeof(uintptr(0))))
	result, _, _ := syscall.SyscallN(function, append([]uintptr{uintptr(p)}, args...)...)
	return result
}
func hresult(result uintptr) error {
	if int32(result) < 0 {
		return fmt.Errorf("Windows Graphics Capture: HRESULT 0x%08X", uint32(result))
	}
	return nil
}
func (p comObject) release() { p.call(2) }
func (p comObject) query(id string) (comObject, error) {
	iid, err := windows.GUIDFromString(id)
	if err != nil {
		return 0, err
	}
	var result comObject
	err = hresult(p.call(0, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&result))))
	return result, err
}
func (p comObject) close() {
	closable, err := p.query("{30D5A829-7FA4-4026-83BB-D75BAE4EA99E}")
	if err == nil {
		closable.call(6)
		closable.release()
	}
	p.release()
}

var combase = windows.NewLazySystemDLL("combase.dll")

func captureFactory(name, interfaceID string) (comObject, error) {
	text, err := windows.UTF16FromString(name)
	if err != nil {
		return 0, err
	}
	var stringHandle uintptr
	status, _, _ := combase.NewProc("WindowsCreateString").Call(uintptr(unsafe.Pointer(&text[0])), uintptr(len(text)-1), uintptr(unsafe.Pointer(&stringHandle)))
	if err := hresult(status); err != nil {
		return 0, err
	}
	defer combase.NewProc("WindowsDeleteString").Call(stringHandle)
	iid, err := windows.GUIDFromString(interfaceID)
	if err != nil {
		return 0, err
	}
	var factory comObject
	status, _, _ = combase.NewProc("RoGetActivationFactory").Call(stringHandle, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&factory)))
	return factory, hresult(status)
}

func captureWindowPixels(hwnd uintptr) (*image.RGBA, error) {
	status, _, _ := combase.NewProc("RoInitialize").Call(1) // MTA; the pixel worker owns this thread.
	if err := hresult(status); err != nil {
		return nil, err
	}
	defer combase.NewProc("RoUninitialize").Call()
	factory, err := captureFactory("Windows.Graphics.Capture.GraphicsCaptureItem", "{3628E81B-3CAC-4C60-B7F4-23CE0E0C3356}")
	if err != nil {
		return nil, err
	}
	defer factory.release()
	iid, _ := windows.GUIDFromString("{79C3F95B-31F7-4EC2-A464-632EF5D30760}")
	var item comObject
	if err := hresult(factory.call(3, hwnd, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&item)))); err != nil {
		return nil, err
	}
	defer item.release()
	var size struct{ Width, Height int32 }
	if err := hresult(item.call(7, uintptr(unsafe.Pointer(&size)))); err != nil {
		return nil, err
	}
	if size.Width <= 0 || size.Height <= 0 || size.Width > 16384 || size.Height > 16384 || int64(size.Width)*int64(size.Height) > 100_000_000 {
		return nil, errors.New("窗口截图尺寸无效")
	}

	d3d11 := windows.NewLazySystemDLL("d3d11.dll")
	var device, deviceContext comObject
	status, _, _ = d3d11.NewProc("D3D11CreateDevice").Call(0, 1, 0, 0x20, 0, 0, 7, uintptr(unsafe.Pointer(&device)), 0, uintptr(unsafe.Pointer(&deviceContext)))
	if err := hresult(status); err != nil {
		return nil, err
	}
	defer device.release()
	defer deviceContext.release()
	dxgi, err := device.query("{54EC77FA-1377-44E6-8C32-88FD5F44C84C}")
	if err != nil {
		return nil, err
	}
	defer dxgi.release()
	var graphicsDevice comObject
	status, _, _ = d3d11.NewProc("CreateDirect3D11DeviceFromDXGIDevice").Call(uintptr(dxgi), uintptr(unsafe.Pointer(&graphicsDevice)))
	if err := hresult(status); err != nil {
		return nil, err
	}
	defer graphicsDevice.release()
	poolFactory, err := captureFactory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", "{589B103F-6BBC-5DF5-A991-02E28B3B66D5}")
	if err != nil {
		return nil, err
	}
	defer poolFactory.release()
	// Frame callbacks can outlive Close. Pin the module containing the factory
	// vtable until this single-use worker exits so RoUninitialize cannot unload
	// it while those callbacks finish. FROM_ADDRESS takes an address, not a name.
	var module windows.Handle
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|windows.GET_MODULE_HANDLE_EX_FLAG_PIN, (*uint16)(poolFactory.vtable()), &module); err != nil {
		return nil, fmt.Errorf("保留窗口截图组件失败: %w", err)
	}
	var pool comObject
	// SizeInt32 is an eight-byte value argument on Windows amd64.
	if err := hresult(poolFactory.call(6, uintptr(graphicsDevice), 87, 1, *(*uintptr)(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&pool)))); err != nil {
		return nil, err
	}
	defer pool.close()
	var session comObject
	if err := hresult(pool.call(10, uintptr(item), uintptr(unsafe.Pointer(&session)))); err != nil {
		return nil, err
	}
	defer session.close()
	if cursor, err := session.query("{2C39AE40-7D2E-5044-804E-8B6799D4CF9E}"); err == nil {
		cursor.call(7, 0)
		cursor.release()
	}
	if err := hresult(session.call(6)); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var frame comObject
		if err := hresult(pool.call(7, uintptr(unsafe.Pointer(&frame)))); err != nil {
			return nil, err
		}
		if frame != 0 {
			pixels, err := readCaptureFrame(device, deviceContext, frame)
			frame.close()
			if pixels != nil || err != nil {
				return pixels, err
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	return nil, errors.New("系统没有返回所选窗口画面；请检查窗口是否已关闭或禁止截图")
}

func readCaptureFrame(device, deviceContext, frame comObject) (*image.RGBA, error) {
	var surface comObject
	if err := hresult(frame.call(6, uintptr(unsafe.Pointer(&surface)))); err != nil {
		return nil, err
	}
	defer surface.release()
	access, err := surface.query("{A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1}")
	if err != nil {
		return nil, err
	}
	defer access.release()
	iid, _ := windows.GUIDFromString("{6F15AAF2-D208-4E89-9AB4-489535D34F9C}")
	var texture comObject
	if err := hresult(access.call(3, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&texture)))); err != nil {
		return nil, err
	}
	defer texture.release()
	var desc struct {
		Width, Height, MipLevels, ArraySize, Format uint32
		SampleCount, SampleQuality                  uint32
		Usage, BindFlags, CPUAccessFlags, MiscFlags uint32
	}
	texture.call(10, uintptr(unsafe.Pointer(&desc)))
	desc.Usage, desc.BindFlags, desc.CPUAccessFlags, desc.MiscFlags = 3, 0, 0x20000, 0
	var staging comObject
	if err := hresult(device.call(5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&staging)))); err != nil {
		return nil, err
	}
	defer staging.release()
	deviceContext.call(47, uintptr(staging), uintptr(texture))
	var mapped struct {
		Data                 unsafe.Pointer
		RowPitch, DepthPitch uint32
	}
	if err := hresult(deviceContext.call(14, uintptr(staging), 0, 1, 0, uintptr(unsafe.Pointer(&mapped)))); err != nil {
		return nil, err
	}
	defer deviceContext.call(15, uintptr(staging), 0)
	var size struct{ Width, Height int32 }
	if err := hresult(frame.call(8, uintptr(unsafe.Pointer(&size)))); err != nil {
		return nil, err
	}
	width, height := min(int(desc.Width), int(size.Width)), min(int(desc.Height), int(size.Height))
	if width <= 0 || height <= 0 || width > 16384 || height > 16384 || width*height > 100_000_000 {
		return nil, errors.New("窗口画面尺寸无效")
	}
	result := image.NewRGBA(image.Rect(0, 0, width, height))
	valid := false
	for y := 0; y < height; y++ {
		row := unsafe.Slice((*byte)(unsafe.Add(mapped.Data, uintptr(y)*uintptr(mapped.RowPitch))), width*4)
		for x := 0; x < width; x++ {
			i, j := x*4, y*result.Stride+x*4
			result.Pix[j], result.Pix[j+1], result.Pix[j+2], result.Pix[j+3] = row[i+2], row[i+1], row[i], 255
			valid = valid || row[i+3] != 0
		}
	}
	// A newly restored window can precede its first compositor surface. Wait for
	// that surface, without treating a legitimately black image as a failure.
	if !valid {
		return nil, nil
	}
	return result, nil
}
