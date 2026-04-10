// Package serial gestiona los puertos serie del servidor disponibles para
// los workspaces (upload opción A — placa conectada al servidor).
package serial

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Port describe un puerto serie del servidor.
type Port struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
	InUse       bool   `json:"in_use"`
}

// FlashOutput es una línea de salida del proceso de flash.
type FlashOutput struct {
	Line    string
	IsError bool
	Done    bool
	Error   error
}

// Manager gestiona los puertos serie del servidor.
type Manager struct {
	mu          sync.RWMutex
	assignments map[string]string
}

func New() *Manager {
	return &Manager{assignments: make(map[string]string)}
}

func (m *Manager) List(ctx context.Context, workspaceID string) ([]Port, error) {
	all, err := detectPorts()
	if err != nil {
		return nil, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	var result []Port
	for _, p := range all {
		assigned, ok := m.assignments[p.Name]
		if ok && assigned != workspaceID {
			continue
		}
		p.WorkspaceID = assigned
		p.InUse = ok
		result = append(result, p)
	}
	return result, nil
}

func (m *Manager) Assign(portName, workspaceID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.assignments[portName]; ok && existing != workspaceID {
		return fmt.Errorf("serial: puerto %q ya asignado a workspace %q", portName, existing)
	}
	m.assignments[portName] = workspaceID
	return nil
}

func (m *Manager) Release(portName string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.assignments, portName)
}

func (m *Manager) ReleaseAll(workspaceID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for port, wsID := range m.assignments {
		if wsID == workspaceID {
			delete(m.assignments, port)
		}
	}
}

// StreamFlash ejecuta tsuki-flash con args como array (sin shell injection).
func StreamFlash(ctx context.Context, flashBin, port, board, hexPath string) (<-chan FlashOutput, error) {
	if _, err := os.Stat(flashBin); err != nil {
		return nil, fmt.Errorf("serial: flash binary not found: %s", flashBin)
	}
	cmd := exec.CommandContext(ctx, flashBin, "--port", port, "--board", board, "--hex", hexPath)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("serial: flash start: %w", err)
	}
	ch := make(chan FlashOutput, 64)
	go func() {
		defer close(ch)
		var wg sync.WaitGroup
		wg.Add(2)
		readLines := func(r io.Reader, isErr bool) {
			defer wg.Done()
			sc := bufio.NewScanner(r)
			for sc.Scan() {
				select {
				case ch <- FlashOutput{Line: sc.Text(), IsError: isErr}:
				case <-ctx.Done():
					return
				}
			}
		}
		go readLines(stdout, false)
		go readLines(stderr, true)
		wg.Wait()
		ch <- FlashOutput{Done: true, Error: cmd.Wait()}
	}()
	return ch, nil
}

func MonitorSerial(ctx context.Context, portName string, _ int) (<-chan string, error) {
	if !isLinux() {
		return nil, errors.New("serial monitor: only supported on Linux")
	}
	f, err := os.Open(portName)
	if err != nil {
		return nil, fmt.Errorf("serial: open %s: %w", portName, err)
	}
	ch := make(chan string, 128)
	go func() {
		defer close(ch)
		defer f.Close()
		sc := bufio.NewScanner(f)
		for {
			select {
			case <-ctx.Done():
				return
			default:
			}
			f.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
			if sc.Scan() {
				ch <- sc.Text()
			}
		}
	}()
	return ch, nil
}

func detectPorts() ([]Port, error) {
	if isLinux() {
		return detectLinuxPorts()
	}
	return detectWindowsPorts()
}

func detectLinuxPorts() ([]Port, error) {
	var ports []Port
	for _, pattern := range []string{"/dev/ttyUSB*", "/dev/ttyACM*"} {
		matches, _ := filepath.Glob(pattern)
		for _, m := range matches {
			ports = append(ports, Port{Name: m, Description: usbDescription(m)})
		}
	}
	return ports, nil
}

func detectWindowsPorts() ([]Port, error) {
	var ports []Port
	for i := 1; i <= 32; i++ {
		ports = append(ports, Port{Name: fmt.Sprintf("COM%d", i)})
	}
	return ports, nil
}

func usbDescription(portPath string) string {
	entries, err := os.ReadDir("/dev/serial/by-id/")
	if err != nil {
		return ""
	}
	for _, e := range entries {
		target, err := os.Readlink(filepath.Join("/dev/serial/by-id/", e.Name()))
		if err != nil {
			continue
		}
		if strings.HasSuffix(target, filepath.Base(portPath)) {
			return e.Name()
		}
	}
	return ""
}

func isLinux() bool {
	_, err := os.Stat("/proc/version")
	return err == nil
}