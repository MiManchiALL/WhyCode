//go:build linux

package main

import (
	"strings"
	"testing"
)

func TestStreamOnlyHandoff(t *testing.T) {
	capture, err := newCapture(captureOptions{MaxBytes: 4, MaxLines: 10, Progress: true}, "test")
	if err != nil {
		t.Fatal(err)
	}
	job := &task{capture: capture, outputSlots: make(chan struct{}, 1), cancelOutput: make(chan struct{})}
	s := server{tasks: map[string]*task{"test": job}, output: make(chan response, 1)}
	// With no scratch directory the next chunk would fail if switching depended on a later ACK.
	if reply := s.handle(request{Method: "streamOnly", Task: "test"}); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	s.readCaptured("test", job, strings.NewReader("first"))
	if got := string((<-s.output).Data); got != "first" {
		t.Fatalf("unexpected output %q", got)
	}
	// Leave the first chunk unacknowledged and stop with a full output window.
	close(job.cancelOutput)
	s.readCaptured("test", job, strings.NewReader("second"))
	result := capture.finish()
	if result.Bytes != 0 || result.Saved || !strings.Contains(result.Error, "未能传送") {
		t.Fatalf("missing incomplete stream diagnostic: %+v", result)
	}
}
