package main

import (
	"bytes"
	"image"
	"image/png"
	"math/rand/v2"
	"testing"
)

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
			encoded, err := png.DecodeConfig(bytes.NewReader(output.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			if encoded.Width >= size.X || encoded.Width > 7680 || encoded.Width*encoded.Height > 20_000_000 {
				t.Fatal("image was not scaled to the budget", encoded)
			}
		})
	}
}
