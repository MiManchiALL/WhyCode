package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"io"
	"math"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"github.com/gen2brain/vpx/webp"
	"golang.org/x/image/draw"
	"golang.org/x/sys/windows"
)

type screenshotRequest struct {
	Target          string                                 `json:"target"`
	DisplayID       string                                 `json:"display_id"`
	WindowTitle     string                                 `json:"window_title"`
	WindowID        string                                 `json:"window_id"`
	ApplicationPath string                                 `json:"application_path"`
	Region          *struct{ X, Y, Width, Height float64 } `json:"region"`
}

var user32 = windows.NewLazySystemDLL("user32.dll")
var gdi32 = windows.NewLazySystemDLL("gdi32.dll")

type rectangle struct{ Left, Top, Right, Bottom int32 }
type bitmapInfo struct {
	Size                   uint32
	Width, Height          int32
	Planes, BitCount       uint16
	Compression, SizeImage uint32
	XPels, YPels           int32
	ClrUsed, ClrImportant  uint32
}

func screenshotThread() (func(), error) {
	// A service/locked desktop cannot supply an interactive screenshot.
	desktop, _, _ := user32.NewProc("OpenInputDesktop").Call(0, 0, 0x0100)
	if desktop == 0 {
		return nil, errors.New("远端桌面不可用，请登录并解锁 Windows 后重试")
	}
	var desktopName [256]uint16
	var needed uint32
	ok, _, _ := user32.NewProc("GetUserObjectInformationW").Call(desktop, 2, uintptr(unsafe.Pointer(&desktopName[0])), uintptr(unsafe.Sizeof(desktopName)), uintptr(unsafe.Pointer(&needed)))
	if ok == 0 || !strings.EqualFold(windows.UTF16ToString(desktopName[:]), "Default") {
		user32.NewProc("CloseDesktop").Call(desktop)
		return nil, errors.New("远端桌面已锁定，请解锁后重试")
	}
	previousDPI, _, _ := user32.NewProc("SetThreadDpiAwarenessContext").Call(^uintptr(3))
	return func() {
		user32.NewProc("CloseDesktop").Call(desktop)
		user32.NewProc("SetThreadDpiAwarenessContext").Call(previousDPI)
	}, nil
}

func capture(output io.Writer, r screenshotRequest) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	release, err := screenshotThread()
	if err != nil {
		return err
	}
	defer release()
	var rect rectangle
	if r.Target == "window" {
		window, err := selectWindow(r)
		if err != nil {
			return err
		}
		pixels, err := captureWindowPixels(window.handle)
		if err != nil {
			return err
		}
		return encodeScreenshot(output, pixels)
	} else {
		var found bool
		var ids []string
		callback := syscall.NewCallback(func(monitor, dc, rectPtr, data uintptr) uintptr {
			var info struct {
				Size       uint32
				Rect, Work rectangle
				Flags      uint32
				Device     [32]uint16
			}
			info.Size = uint32(unsafe.Sizeof(info))
			user32.NewProc("GetMonitorInfoW").Call(monitor, uintptr(unsafe.Pointer(&info)))
			id := windows.UTF16ToString(info.Device[:])
			ids = append(ids, id)
			if r.DisplayID == id || (r.DisplayID == "" && info.Flags&1 != 0) {
				rect = info.Rect
				found = true
			}
			return 1
		})
		user32.NewProc("EnumDisplayMonitors").Call(0, 0, callback, 0)
		if !found {
			return fmt.Errorf("显示器不可用；display_id：%s", strings.Join(ids, "、"))
		}
		if r.Region != nil {
			v := r.Region
			if v.X < 0 || v.Y < 0 || v.Width <= 0 || v.Height <= 0 || v.X+v.Width > 1000 || v.Y+v.Height > 1000 {
				return errors.New("截图区域无效")
			}
			w, h := float64(rect.Right-rect.Left), float64(rect.Bottom-rect.Top)
			rect.Right = rect.Left + int32(math.Ceil((v.X+v.Width)/1000*w))
			rect.Bottom = rect.Top + int32(math.Ceil((v.Y+v.Height)/1000*h))
			rect.Left += int32(v.X / 1000 * w)
			rect.Top += int32(v.Y / 1000 * h)
		}
	}
	w, h := int(rect.Right-rect.Left), int(rect.Bottom-rect.Top)
	if w <= 0 || h <= 0 || w > 16384 || h > 16384 || int64(w)*int64(h) > 100_000_000 {
		return errors.New("截图尺寸无效或过大")
	}
	dc, _, _ := user32.NewProc("GetDC").Call(0)
	if dc == 0 {
		return errors.New("无法获取桌面画面")
	}
	defer user32.NewProc("ReleaseDC").Call(0, dc)
	memory, _, _ := gdi32.NewProc("CreateCompatibleDC").Call(dc)
	if memory == 0 {
		return errors.New("无法创建截图设备")
	}
	defer gdi32.NewProc("DeleteDC").Call(memory)
	bitmap, _, _ := gdi32.NewProc("CreateCompatibleBitmap").Call(dc, uintptr(w), uintptr(h))
	if bitmap == 0 {
		return errors.New("无法创建截图位图")
	}
	defer gdi32.NewProc("DeleteObject").Call(bitmap)
	previous, _, _ := gdi32.NewProc("SelectObject").Call(memory, bitmap)
	ok, _, _ := gdi32.NewProc("BitBlt").Call(memory, 0, 0, uintptr(w), uintptr(h), dc, uintptr(rect.Left), uintptr(rect.Top), 0x40CC0020)
	gdi32.NewProc("SelectObject").Call(memory, previous)
	if ok == 0 {
		return errors.New("远端截图失败")
	}
	data := make([]byte, w*h*4)
	info := bitmapInfo{Size: 40, Width: int32(w), Height: -int32(h), Planes: 1, BitCount: 32}
	ok, _, _ = gdi32.NewProc("GetDIBits").Call(dc, bitmap, 0, uintptr(h), uintptr(unsafe.Pointer(&data[0])), uintptr(unsafe.Pointer(&info)), 0)
	if ok == 0 {
		return errors.New("无法读取截图像素")
	}
	for i := 0; i < len(data); i += 4 {
		data[i], data[i+2] = data[i+2], data[i]
		data[i+3] = 255
	}
	return encodeScreenshot(output, &image.RGBA{Pix: data, Stride: w * 4, Rect: image.Rect(0, 0, w, h)})
}

func encodeScreenshot(output io.Writer, source *image.RGBA) error {
	resize := func(ratio float64) {
		bounds := source.Bounds()
		resized := image.NewRGBA(image.Rect(0, 0, max(1, int(float64(bounds.Dx())*ratio)), max(1, int(float64(bounds.Dy())*ratio))))
		draw.CatmullRom.Scale(resized, resized.Bounds(), source, bounds, draw.Src, nil)
		source = resized
	}
	w, h := float64(source.Bounds().Dx()), float64(source.Bounds().Dy())
	ratio := math.Min(1, math.Min(7680/math.Max(w, h), math.Sqrt(20_000_000/(w*h))))
	if ratio < 1 {
		resize(ratio)
	}
	for attempt := 0; attempt < 6; attempt++ {
		var encoded bytes.Buffer
		if err := webp.Encode(&encoded, source, webp.EncodeOptions{Lossless: true, Method: 0}); err != nil {
			return err
		}
		if encoded.Len() <= 20_000_000 {
			_, err := output.Write(encoded.Bytes())
			return err
		}
		resize(math.Min(0.85, math.Sqrt(20_000_000/float64(encoded.Len()))*0.9))
	}
	return errors.New("截图压缩后仍超过 20 MB，请改用区域截图")
}
