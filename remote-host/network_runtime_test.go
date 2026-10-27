package main

import (
	"context"
	"debug/pe"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Build verification must not be masked by Npcap or a VC runtime installed on the developer's PC.
func TestNetworkRuntime(t *testing.T) {
	file := os.Getenv("WHYCODE_NETWORK_RUNTIME")
	if file == "" {
		t.Skip("run by build-remote-host.mjs against the built networking executable")
	}
	image, err := pe.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer image.Close()
	imports, err := image.ImportedSymbols()
	if err != nil {
		t.Fatal(err)
	}
	for _, symbol := range imports {
		_, library, _ := strings.Cut(symbol, ":")
		library = strings.ToLower(library)
		if library == "packet.dll" || library == "wpcap.dll" || strings.HasPrefix(library, "vcruntime") || strings.HasPrefix(library, "msvcp") {
			t.Fatalf("network runtime requires a non-system library at startup: %s", library)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	isolated := t.TempDir()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	file = filepath.Join(isolated, "easytier-core.exe")
	if err = os.WriteFile(file, data, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(isolated, "Packet.dll"), []byte("packet capture is unavailable"), 0600); err != nil {
		t.Fatal(err)
	}
	output, err := exec.CommandContext(ctx, file, "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("network runtime could not start: %v\n%s", err, output)
	}
	if !strings.Contains(string(output), "easytier-core") {
		t.Fatalf("unexpected runtime version: %s", output)
	}
}
