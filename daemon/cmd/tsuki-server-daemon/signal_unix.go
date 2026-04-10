//go:build !windows

package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"
)

// isWindowsService siempre devuelve false en plataformas no-Windows.
func isWindowsService() bool { return false }

// runWindowsService nunca se llama fuera de Windows, pero debe existir para
// que el compilador no falle en Linux/macOS.
func runWindowsService() error { return nil }

// setupSignalHandler cancela ctx al recibir SIGTERM o SIGINT (Ctrl-C).
func setupSignalHandler(cancel context.CancelFunc) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-ch
		cancel()
	}()
}