package main

import (
	"bytes"
	"image"
	"math/rand/v2"
	"testing"

	"golang.org/x/image/webp"
)

func TestWindowCandidatePaths(t *testing.T) {
	items := []windowInfo{
		{handle: 1, pid: 1, title: "Editor", executable: `C:\A\Editor.exe`},
		{handle: 2, pid: 2, title: "editor", executable: `D:\B\Editor.exe`},
		{handle: 3, pid: 3, title: "Notes", executable: `C:\Notes.exe`},
		{handle: 4, pid: 4, title: "Notes", executable: `c:\notes.exe`},
		{handle: 5, pid: 5, title: "Browser", executable: `C:\Browser.exe`},
	}
	want := `Editor [window_id="1:1"；C:\A\Editor.exe]、editor [window_id="2:2"；D:\B\Editor.exe]` +
		`、Notes [window_id="3:3"]、Notes [window_id="4:4"]、Browser [window_id="5:5"]`
	if got := describeWindows(items, false); got != want {
		t.Fatalf("window candidates: %s", got)
	}
	if got := describeWindows(items[4:], true); got != `Browser [window_id="5:5"；C:\Browser.exe]` {
		t.Fatalf("launch path conflict: %s", got)
	}
}

func TestScreenshotFitsAttachmentBudget(t *testing.T) {
	for _, size := range []image.Point{{X: 9000, Y: 40}, {X: 3200, Y: 2400}} {
		t.Run(size.String(), func(t *testing.T) {
			pixels := image.NewRGBA(image.Rect(0, 0, size.X, size.Y))
			random := rand.New(rand.NewPCG(1, 2))
			for i := 0; i < len(pixels.Pix); i += 4 {
				value := random.Uint32()
				pixels.Pix[i], pixels.Pix[i+1], pixels.Pix[i+2], pixels.Pix[i+3] = byte(value), byte(value>>8), byte(value>>16), 255
			}
			var output bytes.Buffer
			if err := encodeScreenshot(&output, pixels); err != nil {
				t.Fatal(err)
			}
			if output.Len() > 20_000_000 {
				t.Fatal("image exceeds attachment budget")
			}
			encoded, err := webp.DecodeConfig(bytes.NewReader(output.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			if encoded.Width >= size.X || encoded.Width > 7680 || encoded.Width*encoded.Height > 20_000_000 {
				t.Fatal("image was not scaled to the budget", encoded)
			}
		})
	}
}

func TestScreenshotPreservesPixels(t *testing.T) {
	source := image.NewRGBA(image.Rect(0, 0, 513, 257))
	for y := range source.Rect.Dy() {
		for x := range source.Rect.Dx() {
			i := source.PixOffset(x, y)
			source.Pix[i], source.Pix[i+1], source.Pix[i+2], source.Pix[i+3] = byte(x), byte(y), byte(x^y), 255
		}
	}
	var output bytes.Buffer
	if err := encodeScreenshot(&output, source); err != nil {
		t.Fatal(err)
	}
	decoded, err := webp.Decode(&output)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds() != source.Bounds() {
		t.Fatal("unexpected screenshot dimensions", decoded.Bounds())
	}
	for y := range source.Rect.Dy() {
		for x := range source.Rect.Dx() {
			if source.At(x, y) != source.ColorModel().Convert(decoded.At(x, y)) {
				t.Fatalf("pixel changed at %d,%d", x, y)
			}
		}
	}
}
