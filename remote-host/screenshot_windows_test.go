package main

import (
	"bytes"
	"image"
	"math/rand/v2"
	"strings"
	"testing"

	"golang.org/x/image/webp"
)

func testWindow(id uintptr, title, executable string, state windowState) windowCandidate {
	return windowCandidate{
		windowInfo: windowInfo{handle: id, pid: 1, title: title, executable: executable, width: 800, height: 600},
		state:      state,
	}
}

func TestWindowCandidatePaths(t *testing.T) {
	items := []windowCandidate{
		testWindow(1, "Editor", `C:\A\Editor.exe`, hiddenWindow),
		testWindow(2, "editor", `D:\B\Editor.exe`, minimizedWindow),
		testWindow(3, "Notes", `C:\Notes.exe`, visibleWindow),
		testWindow(4, "Notes", `c:\notes.exe`, foregroundWindow),
		testWindow(5, "查看 Editor", `C:\Browser.exe`, visibleWindow),
	}
	want := `Editor
  editor [window_id="2:1"；D:\B\Editor.exe；最小化；800×600]
  Editor [window_id="1:1"；C:\A\Editor.exe；隐藏；800×600]
Browser
  查看 Editor [window_id="5:1"；已显示；800×600]
notes
  Notes [window_id="4:1"；前台；800×600]
  Notes [window_id="3:1"；已显示；800×600]`
	if got := formatWindowCandidates(items, "EDITOR", false); got != want {
		t.Fatalf("window candidates: %s", got)
	}
	conflict := []windowCandidate{testWindow(6, "Editor", `D:\B\Editor.exe`, visibleWindow)}
	if got := formatWindowCandidates(conflict, "", true); !strings.Contains(got, `D:\B\Editor.exe`) {
		t.Fatalf("launch path conflict: %s", got)
	}
}

func TestWindowCandidateLimit(t *testing.T) {
	var items []windowCandidate
	for i := range 30 {
		items = append(items, testWindow(uintptr(i), "网页", "Browser.exe", visibleWindow))
	}
	for i := range 20 {
		items = append(items, testWindow(uintptr(30+i), "其他", "", visibleWindow))
	}
	for i := range 5 {
		items = append(items, testWindow(uintptr(50+i), "报告", "Editor.exe", hiddenWindow))
	}
	got := formatWindowCandidates(items, "edit", false)
	if !strings.HasPrefix(got, "Editor\n") || strings.Count(got, "报告") != 5 ||
		strings.Count(got, "网页") != 3 || strings.Count(got, "window_id=") != 24 ||
		!strings.HasSuffix(got, "另有 31 个窗口未列出") {
		t.Fatal(got)
	}
}

func TestLongWindowTitles(t *testing.T) {
	prefix := "报销资料" + strings.Repeat("📚", 76)
	items := []windowCandidate{
		testWindow(1, prefix+"预算.xlsx", "Excel.exe", visibleWindow),
		testWindow(2, prefix+"工资.xlsx", "Excel.exe", visibleWindow),
		testWindow(3, prefix, "Excel.exe", visibleWindow),
	}
	got := formatWindowCandidates(items, "Excel", false)
	short := "报销资料" + strings.Repeat("📚", 43) + "…" + strings.Repeat("📚", 25)
	if !strings.Contains(got, short+"预算.xlsx") || !strings.Contains(got, short+"工资.xlsx") || !strings.Contains(got, prefix) {
		t.Fatal(got)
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
