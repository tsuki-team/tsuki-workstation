//go:build windows

package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"
)

// setupSignalHandler cancela ctx al recibir SIGTERM o SIGINT (Ctrl-C).
// En ejecución como servicio este handler no se usa (el SCM envía Stop),
// pero sí se usa cuando el daemon se lanza manualmente desde consola.
func setupSignalHandler(cancel context.CancelFunc) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, os.Interrupt)
	go func() {
		<-ch
		cancel()
	}()
}