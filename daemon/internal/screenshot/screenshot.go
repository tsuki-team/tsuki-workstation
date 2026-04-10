// Package screenshot captura imágenes de las UIs web de los workspaces
// usando el navegador headless disponible en el sistema (Edge, Chrome, Chromium).
//
// Las capturas se cachean en memoria durante 60 s para no saturar el CPU.
// Si no hay navegador disponible, el endpoint devuelve 503.
package screenshot

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// Caché
// ─────────────────────────────────────────────────────────────────────────────

type cacheEntry struct {
	data    []byte
	expires time.Time
}

var (
	cacheMu sync.Mutex
	cache   = map[string]cacheEntry{}
)

// Cached devuelve los bytes de la imagen cacheada si aún es válida, o nil.
func Cached(key string) []byte {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	e, ok := cache[key]
	if !ok || time.Now().After(e.expires) {
		return nil
	}
	return e.data
}

// Store guarda bytes en caché con ttl de duración.
func Store(key string, data []byte, ttl time.Duration) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	cache[key] = cacheEntry{data: data, expires: time.Now().Add(ttl)}
}

// Evict elimina una entrada de la caché (p.ej. cuando el workspace se detiene).
func Evict(key string) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	delete(cache, key)
}

// ─────────────────────────────────────────────────────────────────────────────
// Captura
// ─────────────────────────────────────────────────────────────────────────────

// Take navega a url con un navegador headless y devuelve la captura en PNG.
// ctx puede cancelar la operación (el navegador tarda ~3-8 s en arrancar).
func Take(ctx context.Context, url string) ([]byte, error) {
	browser, err := findBrowser()
	if err != nil {
		return nil, fmt.Errorf("screenshot: %w", err)
	}

	// Fichero temporal donde el navegador escribe la captura.
	tmp, err := os.CreateTemp("", "tsuki-screenshot-*.png")
	if err != nil {
		return nil, fmt.Errorf("screenshot: crear fichero temporal: %w", err)
	}
	tmpPath := tmp.Name()
	tmp.Close()
	defer os.Remove(tmpPath)

	// Argumentos comunes de Chrome/Edge headless.
	// --disable-gpu: evita fallos en servidores sin GPU.
	// --no-sandbox: necesario en algunos entornos Linux sin privilegios.
	// --hide-scrollbars: captura limpia sin barras.
	args := []string{
		"--headless=new",
		"--disable-gpu",
		"--no-sandbox",
		"--hide-scrollbars",
		"--window-size=1280,720",
		"--screenshot=" + tmpPath,
		url,
	}

	// Timeout de 20 s: el primer arranque del navegador puede tardar.
	runCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, browser, args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("screenshot: ejecutar navegador (%s): %w — %s",
			filepath.Base(browser), err, strings.TrimSpace(string(out)))
	}

	data, err := os.ReadFile(tmpPath)
	if err != nil {
		return nil, fmt.Errorf("screenshot: leer captura: %w", err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("screenshot: captura vacía (el navegador no generó imagen)")
	}
	return data, nil
}

// findBrowser devuelve la ruta al primer navegador headless disponible.
func findBrowser() (string, error) {
	candidates := browserCandidates()
	for _, candidate := range candidates {
		if path, err := exec.LookPath(candidate); err == nil {
			return path, nil
		}
		// En Windows, probar rutas absolutas comunes.
		if runtime.GOOS == "windows" {
			for _, abs := range windowsAbsPaths(candidate) {
				if _, err := os.Stat(abs); err == nil {
					return abs, nil
				}
			}
		}
	}
	return "", fmt.Errorf("no se encontró ningún navegador headless " +
		"(instala Chrome, Edge o Chromium para habilitar capturas de pantalla)")
}

// browserCandidates devuelve nombres de navegador a buscar en PATH.
func browserCandidates() []string {
	switch runtime.GOOS {
	case "windows":
		return []string{"msedge", "chrome", "chromium"}
	case "darwin":
		return []string{
			"Google Chrome",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		}
	default: // linux
		return []string{"google-chrome-stable", "google-chrome", "chromium-browser", "chromium"}
	}
}

// windowsAbsPaths devuelve rutas absolutas conocidas para un binario en Windows.
func windowsAbsPaths(name string) []string {
	name = strings.ToLower(name)
	switch name {
	case "msedge":
		return []string{
			`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
			`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
		}
	case "chrome":
		return []string{
			`C:\Program Files\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
		}
	case "chromium":
		return []string{
			`C:\Program Files\Chromium\Application\chrome.exe`,
		}
	}
	return nil
}
