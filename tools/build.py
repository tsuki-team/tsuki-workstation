#!/usr/bin/env python3
"""
build.py — tsuki Workstation Build System
==========================================
Compila todos los componentes del proyecto en el orden correcto:
  1. daemon      → go build  (Go, cross-compilable para todas las plataformas)
  2. ide         → npm run build  (Next.js, embebido en cada microVM)
  3. server-gui  → npm run tauri:build  (Tauri + React, GUI de administración)
  4. client      → npm run tauri:build  (Tauri ligero, cliente nativo)

Comandos:
  python tools/build.py                         # compila todo (host nativo)
  python tools/build.py daemon ide              # compila solo esos componentes
  python tools/build.py --list                  # muestra los componentes disponibles
  python tools/build.py --check                 # solo verifica dependencias
  python tools/build.py --dev                   # modo desarrollo (debug + watch)
  python tools/build.py --version 1.2.3         # fuerza version explícita
  python tools/build.py clean                   # limpia dist/ y releases/
  python tools/build.py clean --deep            # limpia también los target/ de Rust
  python tools/build.py release --version 1.2.3
  python tools/build.py release --version 1.2.3 --channel testing
  python tools/build.py release --version 1.2.3 --no-publish

Cross-compilation del daemon Go (sin Docker):
  El daemon Go se cross-compila nativamente para todas las plataformas.
  No requiere herramientas adicionales.

Cross-compilation de Tauri (server-gui / client):
  Mismo OS, distinta arch  →  cargo-zigbuild + zig (instalación automática)
  Cross-OS                 →  No soportado (webkit2gtk / WebView2 son nativos)
"""

import argparse
import datetime
import json
import os
import platform
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

# ─────────────────────────────────────────────────────────────────────────────
#  CONFIGURACIÓN CENTRAL
# ─────────────────────────────────────────────────────────────────────────────

SCRIPT_DIR  = Path(__file__).resolve().parent
ROOT        = SCRIPT_DIR.parent          # tools/ está dentro del root
APP_NAME    = "tsuki-workstation"
DAEMON_BIN  = "tsuki-server-daemon"
IDE_SERVER_BIN = "ide-server"
GO_MODULE   = "github.com/tsuki-ide/tsuki-workstation/daemon"
BUILD_DIR   = ROOT / "dist"
RELEASE_DIR = ROOT / "releases"
DAEMON_DIR  = ROOT / "daemon"
IDE_DIR     = ROOT / "ide"
IDE_SERVER_DIR = ROOT / "ide" / "ide-server"
SERVER_GUI_DIR = ROOT / "server-gui"
CLIENT_DIR  = ROOT / "client"
TSUKI_DIR       = ROOT / "tsuki"
DOCKER_CTX_DIR  = BUILD_DIR / "docker-context"

PUBLISHER       = "tsuki Team"
PUBLISHER_URL   = "https://github.com/tsuki-ide/tsuki-workstation"
GITHUB_RELEASES_BASE = f"{PUBLISHER_URL}/releases/download"

# Plataformas Go para el daemon (cross-compilation nativa)
GO_PLATFORMS: dict[str, dict] = {
    "linux-amd64":   {"goos": "linux",   "goarch": "amd64"},
    "linux-arm64":   {"goos": "linux",   "goarch": "arm64"},
    "linux-arm":     {"goos": "linux",   "goarch": "arm"},
    "linux-386":     {"goos": "linux",   "goarch": "386"},
    "windows-amd64": {"goos": "windows", "goarch": "amd64"},
    "windows-arm64": {"goos": "windows", "goarch": "arm64"},
    "darwin-amd64":  {"goos": "darwin",  "goarch": "amd64"},
    "darwin-arm64":  {"goos": "darwin",  "goarch": "arm64"},
    "freebsd-amd64": {"goos": "freebsd", "goarch": "amd64"},
}

# Rust targets para Tauri (server-gui y client)
TAURI_RUST_TARGETS: dict[str, str] = {
    "linux-amd64":   "x86_64-unknown-linux-gnu",
    "linux-arm64":   "aarch64-unknown-linux-gnu",
    "linux-arm":     "armv7-unknown-linux-gnueabihf",
    "windows-amd64": "x86_64-pc-windows-msvc",
    "windows-arm64": "aarch64-pc-windows-msvc",
    "darwin-amd64":  "x86_64-apple-darwin",
    "darwin-arm64":  "aarch64-apple-darwin",
}

# Plataformas compiladas por defecto en modo release
RELEASE_PLATFORMS = [
    "linux-amd64", "linux-arm64",
    "windows-amd64",
    "darwin-amd64", "darwin-arm64",
]

# Directorios extra para limpieza profunda
_RESIDUAL_DIRS = [
    ROOT / "server-gui" / "src-tauri" / "target",
    ROOT / "client"     / "src-tauri" / "target",
    ROOT / "ide"        / ".next",
    ROOT / "ide"        / "out",
]

# ─────────────────────────────────────────────────────────────────────────────
#  TERMINAL UI  —  tsuki-ux library
#  https://github.com/tsuki-team/tsuki-ux
# ─────────────────────────────────────────────────────────────────────────────

# Ruta de desarrollo local (fallback si tsuki-ux no esta instalado en el venv)
_UX_DEV_PATH = ROOT.parent / "tsuki-ux" / "python"
if _UX_DEV_PATH.is_dir():
    sys.path.insert(0, str(_UX_DEV_PATH))

from tsuki_ux import (
    # Atributos de texto
    BOLD, DIM, RESET,
    # Colores raw (ANSI codes)
    GREEN, CYAN, YELLOW, RED, MAGENTA, WHITE, HI_WHITE,
    # Semanticos
    C_SUCCESS, C_WARN, C_ERROR, C_INFO, C_STEP, C_MUTED, C_ACCENT,
    # Caja
    BOX_TL, BOX_TR, BOX_BL, BOX_BR, BOX_H, BOX_V,
    # Helpers de estilo (devuelven str con ANSI)
    bold, dim, italic, strip_ansi, color256,
    # Simbolos base
    SYM_OK, SYM_FAIL, SYM_WARN, SYM_INFO, SYM_STEP,
    SYM_BULLET, SYM_PIPE, SYM_ARROW, SYM_DASH,
    # Primitivas de salida
    term_w,
    success, fail, warn, info, step, note, blank, artifact,
    section as _ux_section, section_end, rule, header as _ux_header,
    Timer,
    # Componentes animados
    Spinner as _UxSpinner, LiveBlock,
    run as _ux_run,
)

# -- Aliases para compatibilidad con el resto de build.py ---------------------
ok    = success     # ok("msg")    -> checkmark verde
error = fail        # error("msg") -> X rojo (stderr)

# -- Helpers de color como funciones (para interpolacion en f-strings) --------
def green(t):    return f"{GREEN}{t}{RESET}"
def red(t):      return f"{RED}{t}{RESET}"
def yellow(t):   return f"{YELLOW}{t}{RESET}"
def cyan(t):     return f"{CYAN}{t}{RESET}"
def magenta(t):  return f"{MAGENTA}{t}{RESET}"
def white(t):    return f"{WHITE}{t}{RESET}"
def gray(t):     return f"{C_MUTED}{t}{RESET}"
def accent(t):   return color256(147, t)   # lavanda tsuki -- 38;5;147

# -- Simbolos adicionales usados en build.py ----------------------------------
_enc     = getattr(sys.stdout, "encoding", "") or ""
_UNICODE = (
    _enc.lower().replace("-", "") in ("utf8", "utf16", "utf32")
    or sys.platform != "win32"
    or bool(os.environ.get("FORCE_COLOR"))
)

BOX_LT    = "\u251c" if _UNICODE else "+"
BOX_RT    = "\u2524" if _UNICODE else "+"
SYM_DOT   = "\u2022" if _UNICODE else "*"
SYM_CLOCK = "\u23f1" if _UNICODE else "~"
SYM_PKG   = "\u25c8" if _UNICODE else "#"
SYM_BUILD = "\u2699" if _UNICODE else "~"
SYM_SPARK = "\u2726" if _UNICODE else "*"
SYM_BAR   = "\u2588" if _UNICODE else "#"
SYM_SHADE = "\u2591" if _UNICODE else "."
SYM_RUN   = "\u25b6" if _UNICODE else ">"
SYM_CHAIN = "\u25c6" if _UNICODE else "-"

# -- Temporizador global de build ---------------------------------------------
_BUILD_START = time.monotonic()

def _elapsed() -> str:
    """Tiempo total transcurrido desde el inicio del script."""
    s = time.monotonic() - _BUILD_START
    if s < 60:
        return f"{s:.1f}s"
    return f"{int(s)//60}m {int(s)%60}s"

def _fmt_elapsed(s: float) -> str:
    """Formatea segundos como 'm:ss' o 'X.Xs'."""
    if s < 60:
        return f"{s:.1f}s"
    return f"{int(s)//60}m{int(s)%60:02d}s"

def _fmt_size(n: int) -> str:
    if n >= 1_048_576:
        return f"{n / 1_048_576:.1f} MB"
    return f"{n // 1024} KB"

def _term_w() -> int:
    return term_w()

# -- Barra de progreso embebible (devuelve string) ----------------------------

def _progress_bar(done: int, total: int, w: int = 18) -> str:
    """Devuelve barra [xxxx....] done/total con ANSI (para embeber en lineas)."""
    if total <= 0:
        return ""
    filled = max(0, min(w, int(w * done / total)))
    bar    = f"{C_SUCCESS}{SYM_BAR * filled}{RESET}{DIM}{SYM_SHADE * (w - filled)}{RESET}"
    return f"[{bar}] {done}/{total}"

# -- Spinner con flag .done (wrapper de tsuki_ux.Spinner) --------------------

class Spinner:
    """Spinner de consola no-bloqueante.

    Wrapper sobre tsuki_ux.Spinner que anade la propiedad `.done`
    para poder marcar fallo antes de __exit__.

    Uso::

        with Spinner("Compilando Go...") as sp:
            result = do_long_work()
            sp.done = result is not None
    """

    def __init__(self, text: str):
        self.text = text
        self.done = True
        self._sp  = _UxSpinner(text)

    def start(self) -> "Spinner":
        self._sp.start()
        return self

    def stop(self, success: bool = True, msg: str = "") -> None:
        self._sp.stop(ok=success, msg=msg)

    def __enter__(self) -> "Spinner":
        return self.start()

    def __exit__(self, exc_type, exc_val, exc_tb) -> bool:
        self.stop(success=(exc_type is None) and self.done)
        return False

# -- Secciones y separadores --------------------------------------------------

def header(text: str) -> None:
    """Encabezado de seccion -- delega en tsuki_ux.section()."""
    _ux_section(text)

def divider() -> None:
    """Linea horizontal -- delega en tsuki_ux.rule()."""
    rule()

def substep(text: str) -> None:
    """Sub-paso dentro de un paso mayor."""
    print(f"    {DIM}{SYM_ARROW}  {text}{RESET}")

# -- Cabecera principal del script --------------------------------------------

def _print_header(subtitle: str = "") -> None:
    w       = min(term_w(), 72)
    inner_w = w - 2

    print(f"\n{DIM}{BOX_TL}{BOX_H * inner_w}{BOX_TR}{RESET}")

    spark = f"{accent(SYM_SPARK)}  " if _UNICODE else ""
    title = f"{spark}{bold(white('tsuki Workstation'))}  {DIM}Build System{RESET}"
    print(f"{DIM}{BOX_V}{RESET}  {title}")

    if subtitle:
        print(f"{DIM}{BOX_V}{RESET}  {DIM}{SYM_ARROW}{RESET} {cyan(subtitle)}")

    host_str = HOST_PLATFORM if "HOST_PLATFORM" in dir() else platform.system().lower()
    print(f"{DIM}{BOX_V}{RESET}  {gray('host')}  {DIM}{host_str}{RESET}")

    print(f"{DIM}{BOX_BL}{BOX_H * inner_w}{BOX_BR}{RESET}\n")

# -- Resumen de build ---------------------------------------------------------

_STATUS_W = 32

def _print_summary(version: str, results: dict[str, tuple[bool, float]]) -> None:
    w       = min(term_w(), 76)
    inner_w = w - 2

    print(f"\n{DIM}{BOX_TL}{BOX_H * inner_w}{BOX_TR}{RESET}")
    pkg_sym = f"{accent(SYM_PKG)}  " if _UNICODE else ""
    print(f"{DIM}{BOX_V}{RESET}  {pkg_sym}{bold(white('Build summary'))}  "
          f"{DIM}{SYM_DASH * 2}{RESET}  {bold('v' + version)}")
    print(f"{DIM}{BOX_LT}{BOX_H * inner_w}{BOX_RT}{RESET}")

    n_ok = n_fail = 0
    max_t = max((t for _, t in results.values()), default=1) or 1

    for name, (ok_flag, elapsed) in results.items():
        sym      = f"{C_SUCCESS}{SYM_OK}{RESET}" if ok_flag else f"{C_ERROR}{SYM_FAIL}{RESET}"
        name_col = name[:_STATUS_W].ljust(_STATUS_W)
        time_col = f"{DIM}{_fmt_elapsed(elapsed)}{RESET}" if elapsed else ""
        bar_w  = 12
        filled = max(1, int(bar_w * elapsed / max_t)) if elapsed else 0
        time_bar = f"{DIM}{SYM_BAR * filled}{SYM_SHADE * (bar_w - filled)}{RESET}"
        print(f"{DIM}{BOX_V}{RESET}  {sym}  {name_col}  {time_bar}  {time_col}")
        if ok_flag:
            n_ok += 1
        else:
            n_fail += 1

    print(f"{DIM}{BOX_LT}{BOX_H * inner_w}{BOX_RT}{RESET}")
    total_sym = f"{C_SUCCESS}{SYM_OK}{RESET}" if n_fail == 0 else f"{C_ERROR}{SYM_FAIL}{RESET}"
    total_lbl = (f"{bold(str(n_ok))} ok"
                 + (f"  {C_ERROR}{bold(str(n_fail))} failed{RESET}" if n_fail else ""))
    clk_lbl   = f"{DIM}{SYM_CLOCK}  {bold(_elapsed())} total{RESET}"
    print(f"{DIM}{BOX_V}{RESET}  {total_sym}  {total_lbl:<{_STATUS_W + 4}}  {clk_lbl}")
    print(f"{DIM}{BOX_BL}{BOX_H * inner_w}{BOX_BR}{RESET}\n")

    if BUILD_DIR.exists():
        files = sorted(f for f in BUILD_DIR.iterdir() if f.is_file())
        if files:
            print(f"  {gray('artefactos')}  {DIM}{SYM_ARROW}{RESET}  {DIM}{BUILD_DIR}{RESET}")
            for f in files:
                sz = _fmt_size(f.stat().st_size)
                print(f"    {DIM}{SYM_DOT}{RESET} {bold(f.name):<52}  {gray(sz)}")
            blank()

# -- Tabla de plataformas -----------------------------------------------------

def _print_platform_row(pk: str, status: str, elapsed: float | None = None,
                        extra: str = "") -> None:
    """Imprime una fila en la tabla de build multi-plataforma."""
    if status == "ok":
        sym = f"{C_SUCCESS}{SYM_OK}{RESET}"
    elif status == "fail":
        sym = f"{C_ERROR}{SYM_FAIL}{RESET}"
    elif status == "skip":
        sym = f"{C_WARN}{SYM_WARN}{RESET}"
    else:
        sym = f"{C_INFO}...{RESET}"
    name_col  = pk.ljust(22)
    time_col  = f"{DIM}{_fmt_elapsed(elapsed)}{RESET}" if elapsed else ""
    extra_col = gray(extra) if extra else ""
    print(f"  {sym}  {name_col}  {time_col}  {extra_col}")

# ─────────────────────────────────────────────────────────────────────────────
#  SUBPROCESS HELPER
# ─────────────────────────────────────────────────────────────────────────────

_QUIET    = False   # suprime stdout/stderr de subprocesos (--quiet)
_DRY_RUN  = False   # no ejecuta nada, solo imprime (--dry-run)


def run(cmd: list, cwd=None, env: dict | None = None, check: bool = True,
        spinner_text: str | None = None) -> subprocess.CompletedProcess:
    """
    Ejecuta un comando.

    Modos:
      normal  → salida en tiempo real (comportamiento original)
      --quiet → captura la salida; la imprime solo si falla
      --dry-run → imprime el comando y devuelve un CompletedProcess ficticio
    """
    cmd_str = [str(c) for c in cmd]

    if _DRY_RUN:
        note(f"[dry-run] {' '.join(cmd_str)}" + (f"  (cwd={cwd})" if cwd else ""))
        return subprocess.CompletedProcess(cmd_str, 0)

    if _QUIET:
        result = subprocess.run(
            cmd_str,
            cwd=str(cwd) if cwd else None,
            env=env,
            capture_output=True,
        )
        if check and result.returncode != 0:
            # Volcar la salida capturada para que el usuario pueda diagnosticar
            raw_out = result.stdout.decode(errors="replace").strip()
            raw_err = result.stderr.decode(errors="replace").strip()
            if raw_out:
                print(raw_out)
            if raw_err:
                print(raw_err, file=sys.stderr)
            raise subprocess.CalledProcessError(result.returncode, cmd_str)
        return result

    result = subprocess.run(
        cmd_str,
        cwd=str(cwd) if cwd else None,
        env=env,
        check=False,
    )
    if check and result.returncode != 0:
        raise subprocess.CalledProcessError(result.returncode, cmd_str)
    return result

# ─────────────────────────────────────────────────────────────────────────────
#  NPM HELPER  (debe definirse antes de cualquier uso)
# ─────────────────────────────────────────────────────────────────────────────

def _npm() -> str:
    """
    Devuelve la ruta al ejecutable npm adecuado para la plataforma.

    En Windows npm se instala como 'npm.cmd' (batch wrapper); si se llama
    solo 'npm' en subprocess sin shell=True, el proceso no se encuentra.
    En Unix/macOS se usa 'npm' directamente.
    """
    if platform.system() == "Windows":
        # Preferir npm.cmd; si no está en PATH probar npm como fallback
        return shutil.which("npm.cmd") or shutil.which("npm") or "npm.cmd"
    return shutil.which("npm") or "npm"


# ─────────────────────────────────────────────────────────────────────────────
#  DETECCIÓN DE HERRAMIENTAS
# ─────────────────────────────────────────────────────────────────────────────

def check_tool(name: str, *args) -> bool:
    """Devuelve True si la herramienta está disponible."""
    if os.path.isabs(name):
        return os.path.isfile(name)
    resolved = shutil.which(name)
    if resolved is None:
        return False
    if args:
        try:
            subprocess.run([resolved, *args], capture_output=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return False
    return True

def check_tool_version(name: str, *args) -> tuple[bool, str]:
    """Devuelve (encontrado, string_de_version)."""
    try:
        r = subprocess.run([name, *args], capture_output=True, text=True, timeout=10)
        if r.returncode == 0:
            return True, (r.stdout or r.stderr).strip().splitlines()[0]
        return False, ""
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return False, ""

# ─────────────────────────────────────────────────────────────────────────────
#  GESTIÓN DE VERSIONES
# ─────────────────────────────────────────────────────────────────────────────

def _sanitize_version(v: str) -> str:
    import re
    v = v.lstrip("v")
    m = re.match(r"(\d+(?:\.\d+)*)", v)
    if not m:
        return f"0.0.0-{v}"
    parts = m.group(1).split(".")
    while len(parts) < 3:
        parts.append("0")
    return ".".join(parts[:3])

def _read_cargo_version(cargo_path: Path) -> str | None:
    """Lee la versión del Cargo.toml indicado como fallback."""
    import re
    if not cargo_path.exists():
        return None
    for line in cargo_path.read_text(encoding="utf-8").splitlines():
        m = re.match(r'^version\s*=\s*"([^"]+)"', line.strip())
        if m:
            return m.group(1)
    return None

def get_version(forced: str | None = None) -> tuple[str, str, str]:
    """
    Determina la versión del build.

    Prioridad:
      1. --version X.Y.Z  (flag explícito — siempre recomendado para releases)
      2. git describe --tags
      3. server-gui/src-tauri/Cargo.toml
      4. "0.1.0"  (último recurso)
    """
    d = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    if forced:
        clean = _sanitize_version(forced)
        info(f"Version forzada: {bold(clean)}")
        return clean, "manual", d

    commit = "unknown"
    try:
        commit = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=ROOT, stderr=subprocess.DEVNULL,
        ).decode().strip()
    except Exception:
        pass

    try:
        raw = subprocess.check_output(
            ["git", "describe", "--tags", "--always", "--dirty"],
            cwd=ROOT, stderr=subprocess.DEVNULL,
        ).decode().strip()
        import re
        if re.match(r"v?\d", raw):
            return _sanitize_version(raw), commit, d
        warn(f"git describe devolvió solo un hash ({raw!r}) — sin tags en el repo.")
    except Exception:
        pass

    cargo_v = _read_cargo_version(SERVER_GUI_DIR / "src-tauri" / "Cargo.toml")
    if cargo_v:
        warn(f"Usando versión de Cargo.toml: {cargo_v}")
        warn("Para fijar la versión usa: python tools/build.py release --version X.Y.Z")
        return _sanitize_version(cargo_v), commit, d

    warn("No se pudo determinar la versión automáticamente.")
    warn("Usa: python tools/build.py release --version X.Y.Z")
    return "0.1.0", commit, d

def _patch_cargo_version(cargo_path: Path, version: str) -> bool:
    """Actualiza version = "X.Y.Z" en un Cargo.toml (solo la primera línea [package])."""
    import re
    if not cargo_path.exists():
        return False
    lines = cargo_path.read_text(encoding="utf-8").splitlines(keepends=True)
    for i, line in enumerate(lines):
        if re.match(r'^version\s*=\s*"[^"]+"', line):
            lines[i] = f'version = "{version}"\n'
            cargo_path.write_text("".join(lines), encoding="utf-8")
            return True
    return False

def _patch_tauri_conf_version(conf_path: Path, version: str) -> bool:
    """Actualiza 'version' en tauri.conf.json."""
    if not conf_path.exists():
        return False
    try:
        conf = json.loads(conf_path.read_text(encoding="utf-8"))
        conf["version"] = version
        conf_path.write_text(json.dumps(conf, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return True
    except Exception:
        return False

# ─────────────────────────────────────────────────────────────────────────────
#  LIMPIEZA
# ─────────────────────────────────────────────────────────────────────────────

def _rmtree_force(path: Path):
    """rmtree que maneja PermissionError en Windows (archivos bloqueados)."""
    skipped: list[str] = []

    def on_error(func, p, exc_info):
        import stat
        exc = exc_info[1]
        if isinstance(exc, PermissionError):
            try:
                os.chmod(p, stat.S_IWRITE)
                func(p)
                return
            except Exception:
                pass
        skipped.append(str(p))

    shutil.rmtree(str(path), onexc=on_error)
    if skipped:
        warn(f"  {len(skipped)} archivo(s) bloqueados por el sistema — se omitieron.")

def clean(deep: bool = False):
    """Limpia artefactos de build.

    deep=False  → solo dist/ y releases/
    deep=True   → también target/ de Rust e .next/ de Next.js
    """
    step("Limpiando artefactos de build")
    for d in [BUILD_DIR, RELEASE_DIR]:
        if d.exists():
            _rmtree_force(d)
            info(f"Eliminado {d}")
    if deep:
        for d in _RESIDUAL_DIRS:
            if d.exists():
                _rmtree_force(d)
                info(f"Eliminado {d}")
    BUILD_DIR.mkdir(exist_ok=True)
    RELEASE_DIR.mkdir(exist_ok=True)
    ok("Directorios limpios")

# ─────────────────────────────────────────────────────────────────────────────
#  NPM HELPERS
# ─────────────────────────────────────────────────────────────────────────────


def ensure_npm_deps(comp_dir: Path, force: bool = False) -> bool:
    """Instala dependencias npm si node_modules no existe o package-lock es más nuevo."""
    pkg_json     = comp_dir / "package.json"
    node_modules = comp_dir / "node_modules"
    pkg_lock     = comp_dir / "package-lock.json"

    if not pkg_json.exists():
        return True  # no es un proyecto npm

    needs = (
        force
        or not node_modules.exists()
        or (pkg_lock.exists() and pkg_lock.stat().st_mtime > node_modules.stat().st_mtime)
        or (pkg_json.exists() and node_modules.exists() and pkg_json.stat().st_mtime > node_modules.stat().st_mtime)
    )

    if needs:
        info(f"npm install en {comp_dir.name}/…")
        r = subprocess.run([_npm(), "install"], cwd=comp_dir)
        return r.returncode == 0

    note(f"node_modules en {comp_dir.name}/ al día, omitiendo npm install")
    return True

# ─────────────────────────────────────────────────────────────────────────────
#  COMPRESIÓN UPX
# ─────────────────────────────────────────────────────────────────────────────

def _compress_binary(path: Path) -> bool:
    """Comprime un binario con UPX si está disponible."""
    upx = shutil.which("upx")
    if not upx:
        return False
    name = path.name.lower()
    # UPX no soporta arm64/macOS
    if any(p in name for p in ["arm64", "aarch64", "darwin"]):
        return False
    before = path.stat().st_size
    try:
        r = subprocess.run([upx, "--9", "--no-progress", "--quiet", str(path)],
                           capture_output=True, timeout=120)
        if r.returncode != 0:
            return False
        after = path.stat().st_size
        pct = 100 * (before - after) / before if before else 0
        note(f"UPX: {path.name}  {before//1024} KB → {after//1024} KB ({pct:.0f}% smaller)")
        return True
    except (subprocess.TimeoutExpired, FileNotFoundError):
        return False

# ─────────────────────────────────────────────────────────────────────────────
#  DETECCIÓN DE PLATAFORMA HOST
# ─────────────────────────────────────────────────────────────────────────────

def _detect_host_platform() -> str:
    sys_map  = {"windows": "windows", "darwin": "darwin", "linux": "linux"}
    arch_map = {"x86_64": "amd64", "amd64": "amd64",
                "arm64": "arm64", "aarch64": "arm64"}
    os_name = sys_map.get(platform.system().lower(), "linux")
    arch    = arch_map.get(platform.machine().lower(), "amd64")
    return f"{os_name}-{arch}"

HOST_PLATFORM = _detect_host_platform()

# ─────────────────────────────────────────────────────────────────────────────
#  BUILD: DAEMON GO
# ─────────────────────────────────────────────────────────────────────────────

def _has_garble() -> bool:
    return bool(shutil.which("garble"))

def build_daemon(platform_key: str, version: str, commit: str, date: str) -> str | None:
    """
    Cross-compila el daemon Go para la plataforma indicada.

    Técnicas:
      1. -ldflags='-s -w'  : elimina debug info (~30% más pequeño)
      2. -trimpath         : elimina rutas absolutas del binario
      3. garble (si disponible): ofuscación adicional
      4. CGO_ENABLED=0     : binario completamente estático
      5. UPX post-build    : compresión ejecutable (x86_64 solo)
    """
    step(f"Compilando daemon Go → {platform_key}")
    plat  = GO_PLATFORMS[platform_key]
    goos  = plat["goos"]
    goarch = plat["goarch"]
    ext   = ".exe" if goos == "windows" else ""
    out   = BUILD_DIR / f"{DAEMON_BIN}-{platform_key}{ext}"

    ldflags = (
        f"-s -w "
        f"-X {GO_MODULE}/internal/api.Version={version} "
        f"-X {GO_MODULE}/internal/api.Commit={commit} "
        f"-X {GO_MODULE}/internal/api.BuildDate={date}"
    )

    env = {**os.environ, "GOOS": goos, "GOARCH": goarch, "CGO_ENABLED": "0"}
    if goarch == "amd64":
        env["GOAMD64"] = "v2"   # SSE4.2 + POPCNT — seguro en CPUs post-2013
    elif goarch == "arm":
        env["GOARM"] = "7"      # ARMv7 hard-float (RPi 2+, SBCs modernos)

    if _has_garble():
        compiler = ["garble", "-literals", "-tiny"]
        note("  Usando garble para ofuscación adicional")
    else:
        compiler = ["go"]

    cmd = compiler + ["build", "-trimpath", "-ldflags", ldflags,
                      "-o", str(out), "./cmd/tsuki-server-daemon"]
    try:
        # Asegurar que go.sum está actualizado antes de compilar
        daemon_sum = DAEMON_DIR / "go.sum"
        if not daemon_sum.exists():
            substep("go mod tidy (primera vez)…")
            run(["go", "mod", "tidy"], cwd=DAEMON_DIR, env={**os.environ, "CGO_ENABLED": "0"})
        run(cmd, cwd=DAEMON_DIR, env=env)
    except subprocess.CalledProcessError:
        error(f"go build falló para {platform_key}")
        return None

    if out.exists():
        before = out.stat().st_size
        _compress_binary(out)
        after = out.stat().st_size
        extra = f", era {before//1024} KB" if after < before else ""
        info(f"daemon → {out.name}  ({after//1024} KB{extra})")
        return str(out)

    return None

def build_docker_context() -> bool:
    """Crea dist/docker-context/ con dos subdirectorios:
      prod/ — Dockerfile.prod + binarios precompilados linux-amd64
      dev/  — Dockerfile multi-stage + fuentes (ide/, tsuki/) para compilar dentro de Docker
    """
    header("docker-context  —  contexto prod (binarios) + dev (fuentes)")
    DOCKER_CTX_DIR.mkdir(parents=True, exist_ok=True)

    ok_all = True

    # ── Contexto PROD: binarios precompilados ─────────────────────────────────
    PROD_DIR = DOCKER_CTX_DIR / "prod"
    PROD_DIR.mkdir(parents=True, exist_ok=True)
    step("Ensamblando contexto prod/ (binarios precompilados)")

    # Dockerfile.prod → prod/Dockerfile
    df_prod = DAEMON_DIR / "docker" / "workspace" / "Dockerfile.prod"
    if df_prod.exists():
        shutil.copy2(df_prod, PROD_DIR / "Dockerfile")
        ok(f"Dockerfile.prod → docker-context/prod/Dockerfile")
    else:
        error(f"Dockerfile.prod no encontrado en {df_prod}")
        ok_all = False

    # ide-server binario (ya compilado en el paso anterior)
    ide_srv = BUILD_DIR / "ide-server-linux-amd64"
    if ide_srv.exists():
        shutil.copy2(ide_srv, PROD_DIR / "ide-server")
        ok(f"ide-server-linux-amd64 → docker-context/prod/ide-server")
    else:
        warn("ide-server-linux-amd64 no encontrado — omitiendo (prod)")
        ok_all = False

    # Next.js static export → prod/ide-static/
    next_out = IDE_DIR / ".next"
    ide_static_dst = PROD_DIR / "ide-static"
    if next_out.exists():
        if ide_static_dst.exists():
            shutil.rmtree(ide_static_dst)
        shutil.copytree(next_out, ide_static_dst)
        ok(f"ide/.next → docker-context/prod/ide-static/")
    else:
        warn("ide/.next no encontrado — omitiendo ide-static (prod)")
        ok_all = False

    # tsuki-core y tsuki-flash: cross-compile → linux-musl
    if TSUKI_DIR.exists():
        step("Cross-compilando tsuki-core y tsuki-flash → x86_64-unknown-linux-musl")
        target = "x86_64-unknown-linux-musl"
        env = {**os.environ}
        try:
            run(["cargo", "build", "--release",
                 "--target", target,
                 "--bin", "tsuki-core", "--bin", "tsuki-flash"],
                cwd=TSUKI_DIR, env=env)
            for bin_name in ("tsuki-core", "tsuki-flash"):
                src = TSUKI_DIR / "target" / target / "release" / bin_name
                if src.exists():
                    shutil.copy2(src, PROD_DIR / bin_name)
                    ok(f"{bin_name} → docker-context/prod/{bin_name}")
                else:
                    error(f"{bin_name} no generado tras cargo build")
                    ok_all = False
        except Exception as e:
            error(f"Cross-compile Rust falló: {e}\n"
                  f"  Instala el target con: rustup target add {target}")
            ok_all = False
    else:
        error(f"tsuki/ no encontrado en {TSUKI_DIR} — no se pueden compilar binarios Rust")
        ok_all = False

    # ── Contexto DEV: fuentes para build multi-stage ──────────────────────────
    DEV_DIR = DOCKER_CTX_DIR / "dev"
    if DEV_DIR.exists():
        shutil.rmtree(DEV_DIR)
    DEV_DIR.mkdir(parents=True, exist_ok=True)
    step("Ensamblando contexto dev/ (fuentes para build multi-stage)")

    # Dockerfile multi-stage → dev/Dockerfile
    df_dev = DAEMON_DIR / "docker" / "workspace" / "Dockerfile"
    if df_dev.exists():
        shutil.copy2(df_dev, DEV_DIR / "Dockerfile")
        ok(f"Dockerfile → docker-context/dev/Dockerfile")
    else:
        error(f"Dockerfile multi-stage no encontrado en {df_dev}")
        ok_all = False

    # ide/ fuentes (Next.js + ide-server Go) → dev/ide/
    if IDE_DIR.exists():
        ide_dst = DEV_DIR / "ide"
        # Copiar solo lo necesario para el build; excluir .next, out, node_modules
        _copy_tree_filtered(IDE_DIR, ide_dst, exclude={".next", "out", "node_modules", "src-tauri"})
        # Next.js requiere public/ aunque esté vacío; crearlo si el repo no lo tiene.
        (ide_dst / "public").mkdir(exist_ok=True)
        ok(f"ide/ → docker-context/dev/ide/  (sin .next / node_modules)")
    else:
        error(f"ide/ no encontrado en {IDE_DIR}")
        ok_all = False

    # tsuki/ fuentes (Cargo.toml + src/ + flash/) → dev/tsuki/
    if TSUKI_DIR.exists():
        tsuki_dst = DEV_DIR / "tsuki"
        _copy_tree_filtered(TSUKI_DIR, tsuki_dst, exclude={"target"})
        ok(f"tsuki/ → docker-context/dev/tsuki/  (sin target/)")
    else:
        error(f"tsuki/ no encontrado en {TSUKI_DIR}")
        ok_all = False

    return ok_all


def _copy_tree_filtered(src: Path, dst: Path, exclude: set[str]) -> None:
    """Copia src → dst recursivamente, ignorando directorios en `exclude`."""
    dst.mkdir(parents=True, exist_ok=True)
    for item in src.iterdir():
        if item.name in exclude:
            continue
        target = dst / item.name
        if item.is_dir():
            _copy_tree_filtered(item, target, exclude)
        else:
            shutil.copy2(item, target)

# ─────────────────────────────────────────────────────────────────────────────
#  BUILD: IDE (Next.js)
# ─────────────────────────────────────────────────────────────────────────────

def build_ide(dev: bool = False) -> bool:
    """Compila el frontend IDE Next.js (servido desde dentro de los microVMs)."""
    step("Compilando IDE Next.js")
    if not ensure_npm_deps(IDE_DIR):
        error("npm install falló en ide/")
        return False
    cmd = [_npm(), "run", "dev" if dev else "build"]
    # En modo build de producción (no dev), generar la exportación estática
    # en out/ que consume el ide-server. En modo dev no aplica.
    build_env = {**os.environ}
    if not dev:
        build_env["NEXT_STATIC_EXPORT"] = "1"
    try:
        run(cmd, cwd=IDE_DIR, env=build_env)
        out_dir = IDE_DIR / ("out" if not dev else ".next")
        ok(f"IDE → {out_dir}")
        return True
    except subprocess.CalledProcessError:
        error("IDE Next.js build falló")
        return False

# ─────────────────────────────────────────────────────────────────────────────
#  BUILD: IDE-SERVER (Go HTTP+WS server para workspace Docker)
# ─────────────────────────────────────────────────────────────────────────────

def build_ide_server(platform_key: str = "linux-amd64") -> str | None:
    """
    Compila el ide-server Go (ide/ide-server/) para la plataforma indicada.

    Este binario es el backend HTTP+WebSocket que alimenta el tsuki IDE cuando
    corre dentro de un contenedor Docker (modo web, sin Tauri).

    Por defecto se cross-compila para linux-amd64 ya que es la plataforma
    objetivo del contenedor. Si platform_key es el host nativo se compila
    directamente sin cross-compilation.
    """
    if not IDE_SERVER_DIR.exists():
        warn(f"ide/ide-server/ no encontrado — omitiendo ide-server")
        return None

    step(f"Compilando ide-server Go → {platform_key}")

    plat  = GO_PLATFORMS.get(platform_key, {"goos": "linux", "goarch": "amd64"})
    goos  = plat["goos"]
    goarch = plat["goarch"]
    ext   = ".exe" if goos == "windows" else ""
    out   = BUILD_DIR / f"{IDE_SERVER_BIN}-{platform_key}{ext}"

    env = {**os.environ, "GOOS": goos, "GOARCH": goarch, "CGO_ENABLED": "0"}
    if goarch == "amd64":
        env["GOAMD64"] = "v2"

    cmd = ["go", "build", "-trimpath",
           "-ldflags", "-s -w",
           "-o", str(out), "."]
    try:
        # Ejecutar go mod tidy cuando:
        #   1. go.sum no existe (primera vez), o
        #   2. go.mod declara dependencias nuevas que go.sum aún no contiene
        #      (detectable: go.sum tiene menos entradas que las esperadas).
        go_sum  = IDE_SERVER_DIR / "go.sum"
        go_mod  = IDE_SERVER_DIR / "go.mod"
        need_tidy = not go_sum.exists()
        if not need_tidy and go_mod.exists() and go_sum.exists():
            # Leer las deps declaradas en go.mod y comprobar que todas
            # aparecen en go.sum.  Si alguna falta → tidy.
            mod_text = go_mod.read_text(encoding="utf-8")
            sum_text = go_sum.read_text(encoding="utf-8")
            import re as _re
            for dep in _re.findall(r'^\s+([\w./\-]+)\s+v[\w.+\-]+', mod_text, _re.MULTILINE):
                if dep not in sum_text:
                    need_tidy = True
                    break
        if need_tidy:
            substep("go mod tidy (actualizando dependencias)…")
            # go mod tidy debe correr con GOOS/GOARCH del host para descargar
            # correctamente; el cross-compile se hace después con go build.
            tidy_env = {**os.environ, "CGO_ENABLED": "0"}
            run(["go", "mod", "tidy"], cwd=IDE_SERVER_DIR, env=tidy_env)
        run(cmd, cwd=IDE_SERVER_DIR, env=env)
    except subprocess.CalledProcessError:
        error(f"ide-server build falló para {platform_key}")
        return None

    if out.exists():
        _compress_binary(out)
        info(f"ide-server → {out.name}  ({_fmt_size(out.stat().st_size)})")
        return str(out)
    return None

# ─────────────────────────────────────────────────────────────────────────────
#  CROSS-COMPILE HELPERS PARA TAURI
# ─────────────────────────────────────────────────────────────────────────────

def _has_zigbuild() -> bool:
    if shutil.which("cargo-zigbuild"):
        return True
    try:
        r = subprocess.run(["cargo", "zigbuild", "--help"],
                           capture_output=True, timeout=8)
        return r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False

def _has_zig() -> bool:
    if shutil.which("zig"):
        return True
    try:
        import ziglang  # type: ignore
        zig_exe = Path(ziglang.__file__).parent / (
            "zig.exe" if platform.system() == "Windows" else "zig"
        )
        if zig_exe.exists():
            os.environ["PATH"] = str(zig_exe.parent) + os.pathsep + os.environ.get("PATH", "")
            return True
    except ImportError:
        pass
    return False

_ZIGBUILD_ASKED = False

def _ensure_zigbuild() -> bool:
    """Instala cargo-zigbuild y ziglang si no están disponibles (pregunta una vez)."""
    global _ZIGBUILD_ASKED
    if _has_zigbuild() and _has_zig():
        return True
    if _ZIGBUILD_ASKED:
        return False
    _ZIGBUILD_ASKED = True

    warn("cross-compilation de Tauri requiere cargo-zigbuild y ziglang.")
    needs_zb = not _has_zigbuild()
    needs_zig = not _has_zig()
    print(f"\n  {bold('¿Instalar automáticamente?')}")
    if needs_zb:  print("    cargo install cargo-zigbuild")
    if needs_zig: print("    pip install ziglang")
    ans = input("  [S/n] ").strip().lower()
    if ans not in ("", "s", "si", "y", "yes"):
        warn("Instalación cancelada — targets de distinta arch se omitirán.")
        return False

    ok_all = True
    if needs_zb:
        step("Instalando cargo-zigbuild…")
        r = subprocess.run(["cargo", "install", "cargo-zigbuild"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            error(f"cargo install cargo-zigbuild falló:\n{r.stdout[-600:]}")
            ok_all = False
        else:
            ok("cargo-zigbuild instalado")

    if needs_zig:
        step("Instalando ziglang via pip…")
        pip = shutil.which("pip3") or shutil.which("pip") or "pip"
        r = subprocess.run([pip, "install", "ziglang"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            error(f"pip install ziglang falló:\n{r.stdout[-600:]}")
            ok_all = False
        else:
            ok("ziglang instalado")
            _has_zig()  # re-detectar para actualizar PATH

    if ok_all and _has_zigbuild() and _has_zig():
        ok("cargo-zigbuild + zig listos ✓")
        return True
    warn("Instalación completada pero no detectada en el PATH. Abre una terminal nueva.")
    return False

def _rustup_has_target(rust_target: str) -> bool:
    try:
        out = subprocess.check_output(
            ["rustup", "target", "list", "--installed"],
            stderr=subprocess.DEVNULL, text=True,
        )
        return rust_target in out
    except Exception:
        return False

def _ensure_rustup_target(rust_target: str) -> bool:
    if _rustup_has_target(rust_target):
        info(f"  rustup target ya instalado: {rust_target}")
        return True
    step(f"Instalando rustup target: {rust_target}")
    r = subprocess.run(["rustup", "target", "add", rust_target],
                       capture_output=True, text=True)
    if r.returncode != 0:
        warn(f"  rustup target add {rust_target} falló")
        return False
    ok(f"  rustup target: {rust_target}")
    return True

def _tauri_can_cross(platform_key: str) -> bool:
    """True si podemos intentar compilar Tauri para platform_key desde el host actual."""
    if platform_key == HOST_PLATFORM:
        return True
    host_os   = HOST_PLATFORM.split("-")[0]
    target_os = platform_key.split("-")[0]
    # Mismo OS, distinta arch → posible con zigbuild
    return host_os == target_os

# ─────────────────────────────────────────────────────────────────────────────
#  BUILD: SERVER-GUI WEB-ONLY (sin Tauri — para NixOS / demo)
# ─────────────────────────────────────────────────────────────────────────────

def build_server_gui_web(app_dir: Path) -> bool:
    """Compila server-gui como app web pura (Vite build, sin Tauri).

    Usa el script 'build:web' que solo invoca vite build, omitiendo
    tsc --noEmit y la compilación Rust de Tauri.  Útil en entornos
    donde GTK / WebKit no están disponibles (NixOS, CI puro, demo).
    """
    step(f"Compilando {app_dir.name} web-only (Vite)")
    if not ensure_npm_deps(app_dir):
        error(f"npm install falló en {app_dir.name}/")
        return False
    try:
        run([_npm(), "run", "build:web"], cwd=app_dir)
        dist = app_dir / "dist"
        ok(f"{app_dir.name} web → {dist}")
        return True
    except subprocess.CalledProcessError:
        error(f"{app_dir.name} web build falló")
        return False


# ─────────────────────────────────────────────────────────────────────────────
#  BUILD: TAURI (server-gui y client)
# ─────────────────────────────────────────────────────────────────────────────

_TAURI_SKIP_DIRS = {"bundle", "incremental", ".fingerprint", "deps", "build", "examples"}
_TAURI_SKIP_EXTS = {".pdb", ".d", ".rlib", ".rmeta", ".exp", ".lib"}

def build_tauri_app(app_dir: Path, platform_key: str, version: str,
                    debug: bool = False) -> tuple[str | None, str | None]:
    """
    Compila una app Tauri (server-gui o client) para la plataforma indicada.

    Cross-compilation:
      Mismo OS, distinta arch  →  cargo-zigbuild + zig (se instalan automáticamente)
      Cross-OS                 →  No soportado (webkit2gtk/WebView2/WebKit son nativos)
    """
    rust_target = TAURI_RUST_TARGETS.get(platform_key)
    if not rust_target:
        warn(f"No hay Rust target definido para {platform_key}")
        return None, None

    needs_cross = platform_key != HOST_PLATFORM
    host_os     = HOST_PLATFORM.split("-")[0]
    target_os   = platform_key.split("-")[0]

    # Cross-OS Tauri no es posible sin infraestructura especializada
    if needs_cross and host_os != target_os:
        warn(f"Tauri ({app_dir.name}) omitido para {platform_key}: "
             f"cross-OS no soportado desde {HOST_PLATFORM}.")
        if target_os == "linux":
            warn("  webkit2gtk solo disponible compilando en Linux nativo.")
        elif target_os == "darwin":
            warn("  macOS SDK solo disponible en macOS (Apple Silicon o Intel).")
        elif target_os == "windows":
            warn("  WebView2 SDK + MSVC solo disponibles en Windows nativo.")
        return None, None

    step(f"Compilando Tauri ({app_dir.name}) → {platform_key}" +
         (" [debug]" if debug else ""))

    # Parchar versiones en los manifiestos del proyecto
    cargo_toml = app_dir / "src-tauri" / "Cargo.toml"
    tauri_conf  = app_dir / "src-tauri" / "tauri.conf.json"
    if _patch_cargo_version(cargo_toml, version):
        info(f"  {cargo_toml.name} → version = \"{version}\"")
    if _patch_tauri_conf_version(tauri_conf, version):
        info(f"  {tauri_conf.name} → version = \"{version}\"")

    # npm install
    if not ensure_npm_deps(app_dir):
        error(f"npm install falló en {app_dir.name}/")
        return None, None

    build_env = {**os.environ}

    # Configurar cross-compilation (mismo OS, distinta arch)
    if needs_cross:
        if not _ensure_rustup_target(rust_target):
            warn(f"  rustup target {rust_target} no instalado — abortando build IDE")
            return None, None
        if _ensure_zigbuild():
            zb_path = shutil.which("cargo-zigbuild") or "cargo-zigbuild"
            build_env["CARGO"] = zb_path
            info(f"  cross via cargo-zigbuild → {rust_target}")
        else:
            warn(f"  Sin herramienta de cross para {rust_target} — build puede fallar")

    # Comando de build
    build_type = "dev" if debug else "build"
    npm_script = f"tauri:{build_type}"
    cmd = [_npm(), "run", npm_script]
    if needs_cross:
        cmd += ["--", "--target", rust_target]
    elif debug:
        cmd += ["--", "--debug"]

    try:
        run(cmd, cwd=app_dir, env=build_env)
    except subprocess.CalledProcessError:
        error(f"Tauri build falló para {app_dir.name} / {platform_key}")
        return None, None

    # Localizar el binario compilado
    release_type = "debug" if debug else "release"
    search_dirs = [
        app_dir / "src-tauri" / "target" / rust_target / release_type,
        app_dir / "src-tauri" / "target" / release_type,
    ]

    ext = ".exe" if "windows" in platform_key else ""
    try:
        conf     = json.loads(tauri_conf.read_text(encoding="utf-8"))
        exe_name = conf.get("productName", app_dir.name).lower().replace(" ", "-") + ext
    except Exception:
        exe_name = app_dir.name + ext

    exe_src  = None
    exe_name_found = exe_name
    for sd in search_dirs:
        if not sd.exists():
            continue
        candidate = sd / exe_name
        if candidate.is_file():
            exe_src = candidate
            break
        # Fallback: buscar cualquier ejecutable que no sea instalador/dll
        for f in sd.iterdir():
            if not f.is_file():
                continue
            is_installer = any(x in f.name.lower() for x in ["setup", "msi", ".dll", "nsis"])
            if is_installer:
                continue
            if ext and f.suffix == ext:
                exe_src = f
                exe_name_found = f.name
                break
            if not ext and "." not in f.name:
                exe_src = f
                exe_name_found = f.name
                break
        if exe_src:
            break

    if not exe_src:
        warn(f"  Binario Tauri no encontrado tras compilar {app_dir.name}")
        warn(f"  Buscado en: {search_dirs[0]}")
        return None, None

    # Copiar bundle completo a BUILD_DIR (incluye DLLs en Windows, resources/, etc.)
    dst_dir = BUILD_DIR / f"{app_dir.name}-{platform_key}"
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    dst_dir.mkdir(parents=True)

    for entry in exe_src.parent.iterdir():
        if entry.name in _TAURI_SKIP_DIRS:
            continue
        if entry.suffix in _TAURI_SKIP_EXTS:
            continue
        dst = dst_dir / entry.name
        if entry.is_dir():
            shutil.copytree(entry, dst, dirs_exist_ok=True)
        else:
            shutil.copy2(entry, dst)

    size = sum(f.stat().st_size for f in dst_dir.rglob("*") if f.is_file())
    ok(f"Tauri bundle → {dst_dir.name}/  ({size//1_048_576} MB, {exe_name_found})")
    return str(dst_dir), exe_name_found

# ─────────────────────────────────────────────────────────────────────────────
#  VERIFICACIÓN DE DEPENDENCIAS
# ─────────────────────────────────────────────────────────────────────────────

_TOOL_CHECKS = {
    "go":    ("go",    "version"),
    "node":  ("node",  "--version"),
    "cargo": ("cargo", "--version"),
    "rustc": ("rustc", "--version"),
    # "npm" se resuelve dinámicamente con _npm() — ver check_dependencies
}

# ── Detección de entorno Linux ────────────────────────────────────────────────

def _read_os_release() -> dict[str, str]:
    """Parsea /etc/os-release y devuelve un dict de clave=valor."""
    result: dict[str, str] = {}
    for path in ("/etc/os-release", "/usr/lib/os-release"):
        try:
            for line in Path(path).read_text().splitlines():
                if "=" in line and not line.startswith("#"):
                    k, _, v = line.partition("=")
                    result[k.strip()] = v.strip().strip('"')
            break
        except OSError:
            pass
    return result

def _is_nixos() -> bool:
    rel = _read_os_release()
    return rel.get("ID", "").lower() == "nixos" or "nixos" in rel.get("NAME", "").lower()

def _linux_distro() -> str:
    """Devuelve el ID de la distro en minúsculas (debian, ubuntu, fedora, arch, nixos…)."""
    rel = _read_os_release()
    return rel.get("ID", "unknown").lower()

def _pkgconfig_exists(lib: str) -> bool:
    """True si pkg-config puede encontrar la librería."""
    try:
        r = subprocess.run(
            ["pkg-config", "--exists", lib],
            capture_output=True, timeout=8,
        )
        return r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False

def _pkgconfig_version(lib: str) -> str:
    """Devuelve la versión de una librería vía pkg-config, o '' si no está."""
    try:
        r = subprocess.run(
            ["pkg-config", "--modversion", lib],
            capture_output=True, text=True, timeout=8,
        )
        return r.stdout.strip() if r.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""

def _has_pkgconfig() -> bool:
    return bool(shutil.which("pkg-config"))


# ── Librerías nativas requeridas por Tauri en Linux ───────────────────────────
#
# pkg-config name          descripción          Tauri 1  Tauri 2
# ─────────────────────────────────────────────────────────────
# gtk+-3.0                 GTK 3                  ✓        ✓
# webkit2gtk-4.0           WebKit (Tauri 1)        ✓        –
# webkit2gtk-4.1           WebKit (Tauri 2)        –        ✓
# openssl / libssl         OpenSSL                ✓        ✓
# libappindicator3-1  /    AppIndicator (tray)     opt      opt
# ayatana-appindicator3-0.1
# librsvg-2.0              SVG (iconos)            opt      opt
# libsoup-3.0              HTTP (Tauri 2)          –        ✓

_TAURI_LIBS: list[dict] = [
    {
        "pkg":     "pkg-config",        # la herramienta en sí
        "label":   "pkg-config",
        "tool":    True,                # se detecta como binario, no via pkg-config
        "required": True,
    },
    {
        "pkg":     "gtk+-3.0",
        "label":   "GTK 3",
        "required": True,
    },
    {
        # Tauri 2 usa webkit2gtk-4.1; Tauri 1 usaba 4.0.  Aceptamos cualquiera.
        "pkg":     ["webkit2gtk-4.1", "webkit2gtk-4.0"],
        "label":   "WebKit2GTK",
        "required": True,
    },
    {
        "pkg":     ["libssl", "openssl"],
        "label":   "OpenSSL",
        "required": True,
    },
    {
        "pkg":     ["libsoup-3.0", "libsoup-2.4"],
        "label":   "libsoup",
        "required": True,
    },
    {
        "pkg":     ["ayatana-appindicator3-0.1", "libappindicator3-1"],
        "label":   "AppIndicator (tray)",
        "required": False,
    },
    {
        "pkg":     "librsvg-2.0",
        "label":   "librsvg",
        "required": False,
    },
]

def _check_one_tauri_lib(entry: dict) -> tuple[bool, str]:
    """Devuelve (encontrado, version_o_mensaje)."""
    if entry.get("tool"):
        found = bool(shutil.which(entry["pkg"]))
        return found, "ok" if found else ""

    pkgs = entry["pkg"] if isinstance(entry["pkg"], list) else [entry["pkg"]]
    for p in pkgs:
        ver = _pkgconfig_version(p)
        if ver:
            return True, f"{p}  {ver}"
    return False, ""

def _tauri_native_install_hint(missing_labels: list[str]) -> None:
    """Imprime instrucciones de instalación según la distro detectada."""
    distro = _linux_distro()
    nixos  = _is_nixos()

    blank()

    # ── mapa de label → nombre de paquete por distro ──────────────────────────
    _pkg_map: dict[str, dict[str, str]] = {
        "pkg-config": {
            "debian":  "pkg-config",
            "ubuntu":  "pkg-config",
            "fedora":  "pkgconf-pkg-config",
            "arch":    "pkgconf",
            "nixos":   "pkg-config",
        },
        "GTK 3": {
            "debian":  "libgtk-3-dev",
            "ubuntu":  "libgtk-3-dev",
            "fedora":  "gtk3-devel",
            "arch":    "gtk3",
            "nixos":   "gtk3",
        },
        "WebKit2GTK": {
            "debian":  "libwebkit2gtk-4.1-dev",
            "ubuntu":  "libwebkit2gtk-4.1-dev",
            "fedora":  "webkit2gtk4.1-devel",
            "arch":    "webkit2gtk-4.1",
            "nixos":   "webkitgtk_4_1",
        },
        "OpenSSL": {
            "debian":  "libssl-dev",
            "ubuntu":  "libssl-dev",
            "fedora":  "openssl-devel",
            "arch":    "openssl",
            "nixos":   "openssl",
        },
        "libsoup": {
            "debian":  "libsoup-3.0-dev",
            "ubuntu":  "libsoup-3.0-dev",
            "fedora":  "libsoup3-devel",
            "arch":    "libsoup3",
            "nixos":   "libsoup_3",
        },
        "AppIndicator (tray)": {
            "debian":  "libayatana-appindicator3-dev",
            "ubuntu":  "libayatana-appindicator3-dev",
            "fedora":  "libayatana-appindicator-devel",
            "arch":    "libayatana-appindicator",
            "nixos":   "libayatana-appindicator",
        },
        "librsvg": {
            "debian":  "librsvg2-dev",
            "ubuntu":  "librsvg2-dev",
            "fedora":  "librsvg2-devel",
            "arch":    "librsvg",
            "nixos":   "librsvg",
        },
    }

    # Distro canónica para el mapa (ubuntu y derivados → debian si no hay entrada)
    def _canon(d: str) -> str:
        if d in ("ubuntu", "linuxmint", "pop"):
            return "ubuntu"
        if d in ("debian", "raspbian"):
            return "debian"
        if d in ("fedora", "rhel", "centos", "rocky", "alma"):
            return "fedora"
        if d in ("arch", "manjaro", "endeavouros"):
            return "arch"
        if d == "nixos":
            return "nixos"
        return "debian"  # fallback genérico

    canon = _canon(distro)

    pkgs = [
        _pkg_map.get(lbl, {}).get(canon, lbl.lower().replace(" ", "-"))
        for lbl in missing_labels
    ]
    pkgs_str = " ".join(pkgs)

    warn(f"Faltan librerías nativas para Tauri: {', '.join(missing_labels)}")
    blank()

    if nixos:
        print(f"  {bold(cyan('NixOS detectado'))}  {dim(SYM_ARROW)}  añade a tu shell.nix / flake.nix:")
        print()
        nix_pkgs = " ".join(
            _pkg_map.get(lbl, {}).get("nixos", lbl.lower())
            for lbl in missing_labels
        )
        print(f"    {DIM}buildInputs = [{RESET}")
        for lbl in missing_labels:
            np = _pkg_map.get(lbl, {}).get("nixos", lbl.lower())
            print(f"      {cyan(np)}")
        print(f"    {DIM}];{RESET}")
        print()
        print(f"  {dim('O en nix-shell rápido:')}")
        print(f"    {bold('nix-shell -p')} {cyan(nix_pkgs)}")
        blank()
        note("Como alternativa, el build usará modo web-only (sin Tauri).")

    elif canon in ("debian", "ubuntu"):
        print(f"  {bold('sudo apt install')} {cyan(pkgs_str)}")

    elif canon == "fedora":
        print(f"  {bold('sudo dnf install')} {cyan(pkgs_str)}")

    elif canon == "arch":
        print(f"  {bold('sudo pacman -S')} {cyan(pkgs_str)}")

    else:
        print(f"  Instala los paquetes de desarrollo correspondientes a tu distro:")
        for lbl in missing_labels:
            print(f"    {dim(SYM_BULLET)} {lbl}")

    blank()


def check_dependencies(components: list[str]) -> bool:
    header("Verificando dependencias")

    needed: set[str] = set()
    if "daemon"     in components: needed.add("go")
    if "ide"        in components: needed.update(["node", "npm"])
    if "ide-server" in components: needed.add("go")
    if "server-gui" in components: needed.update(["node", "npm", "cargo", "rustc"])
    if "client"     in components: needed.update(["node", "npm", "cargo", "rustc"])

    # ── Tabla de herramientas CLI ─────────────────────────────────────────────
    all_ok = True
    rows: list[tuple[bool, str, str]] = []

    for tool in sorted(needed):
        if tool == "npm":
            npm_exe = _npm()
            found, ver = check_tool_version(npm_exe, "--version")
        else:
            cmd = _TOOL_CHECKS.get(tool, (tool, "--version"))
            found, ver = check_tool_version(*cmd)

        rows.append((found, tool, ver))
        if not found:
            all_ok = False

    max_name = max((len(t) for _, t, _ in rows), default=4)
    for found, tool, ver in rows:
        sym      = green(SYM_OK) if found else red(SYM_FAIL)
        name_col = bold(tool.ljust(max_name + 2))
        ver_col  = dim(ver[:52]) if found else red("NO ENCONTRADO")
        print(f"  {sym}  {name_col}  {ver_col}")

    # ── Mensajes de instalación para herramientas CLI ─────────────────────────
    if not all_ok:
        blank()
        install_hints = {
            "go":    ("Go",      "https://go.dev/dl/"),
            "node":  ("Node.js", "https://nodejs.org/"),
            "npm":   ("npm",     "incluido con Node.js"),
            "cargo": ("Rust",    "https://rustup.rs/"),
            "rustc": ("Rust",    "https://rustup.rs/"),
        }
        seen_hints: set[str] = set()
        for found, tool, _ in rows:
            if not found and tool in install_hints:
                label, url = install_hints[tool]
                if url not in seen_hints:
                    warn(f"{label:<10}  {url}")
                    seen_hints.add(url)

    # ── Librerías nativas para Tauri (solo Linux) ─────────────────────────────
    needs_tauri = any(c in components for c in ("server-gui", "client"))
    tauri_native_ok = True
    if needs_tauri and platform.system() == "Linux":
        blank()
        step("Librerías del sistema para Tauri (Linux)")

        if not _has_pkgconfig():
            warn("pkg-config no encontrado — no se pueden detectar librerías del sistema.")
            warn("  Instala pkg-config y vuelve a ejecutar --check.")
            tauri_native_ok = False
        else:
            lib_rows: list[tuple[bool, bool, str, str]] = []
            for entry in _TAURI_LIBS:
                found, ver = _check_one_tauri_lib(entry)
                lib_rows.append((found, entry["required"], entry["label"], ver))

            max_lib = max((len(r[2]) for r in lib_rows), default=10)
            for found, required, label, ver in lib_rows:
                if found:
                    sym = green(SYM_OK)
                    ver_col = dim(ver[:48])
                elif required:
                    sym = red(SYM_FAIL)
                    ver_col = red("NO ENCONTRADO")
                    tauri_native_ok = False
                else:
                    sym = yellow(SYM_WARN)
                    ver_col = yellow("opcional — no encontrado")
                req_tag = "" if required else dim("  [opt]")
                print(f"  {sym}  {label.ljust(max_lib + 2)}{req_tag}  {ver_col}")

            missing_required = [
                r[2] for r in lib_rows if not r[0] and r[1]
            ]
            if missing_required:
                _tauri_native_install_hint(missing_required)
                warn("Sin estas librerías, Tauri no compilará.")
                note("El build usará automáticamente modo web-only para server-gui.")
            else:
                missing_opt = [r[2] for r in lib_rows if not r[0] and not r[1]]
                if missing_opt:
                    note(f"Opcionales ausentes: {', '.join(missing_opt)} (no bloquean el build)")

    # ── NixOS: advertencias sobre binarios nativos de npm ─────────────────────
    if platform.system() == "Linux" and _is_nixos():
        blank()
        nixos_items = [
            ("Next.js SWC",  "ide/",       "ide/.babelrc presente — Babel se usará en su lugar", Path(IDE_DIR / ".babelrc").exists()),
            ("@tauri-apps/cli", "ambos",   "eliminado de package.json — no afecta al build web", True),
        ]
        step("NixOS detectado — binarios nativos de npm")
        for name, scope, mitigation, mitigated in nixos_items:
            sym = green(SYM_OK) if mitigated else yellow(SYM_WARN)
            print(f"  {sym}  {bold(name):<28}  {dim(mitigation)}")

        if not Path(IDE_DIR / ".babelrc").exists():
            warn("ide/.babelrc no encontrado — Next.js intentará usar SWC, que falla en NixOS.")
            note("Ejecuta el build desde el directorio del proyecto para que .babelrc esté presente.")

    # ── Estado de cross-compilation para Tauri ────────────────────────────────
    if needs_tauri:
        blank()
        if _has_zigbuild() and _has_zig():
            ok(f"Cross-arch Tauri  {dim(SYM_ARROW)}  cargo-zigbuild + zig detectados")
        else:
            warn("Cross-arch Tauri requiere cargo-zigbuild + ziglang")
            note("  cargo install cargo-zigbuild && pip install ziglang")

    # ── Resumen de capacidades ────────────────────────────────────────────────
    blank()
    _print_capability_summary(components, tauri_native_ok)

    return all_ok  # solo las herramientas CLI bloquean el build (Tauri usa fallback web)


def _print_capability_summary(components: list[str], tauri_native_ok: bool) -> None:
    """Imprime una tabla de qué componentes compilarán en modo completo vs web-only."""
    needs_tauri = any(c in components for c in ("server-gui", "client"))
    on_linux    = platform.system() == "Linux"
    on_nixos    = on_linux and _is_nixos()

    step("Resumen de capacidades de build")

    rows = []
    for comp in components:
        if comp in ("server-gui", "client"):
            if not on_linux or tauri_native_ok:
                mode   = bold(green("Tauri nativo"))
                detail = "binario + instalador"
            else:
                mode   = bold(yellow("Web-only (Vite)"))
                detail = "dist/ estático, sin instalador nativo"
        elif comp == "ide":
            mode   = bold(green("Next.js static export"))
            detail = "out/ → sirve ide-server"
        elif comp in ("daemon", "ide-server"):
            mode   = bold(green("Go cross-compile"))
            detail = "binario estático"
        else:
            mode   = dim("desconocido")
            detail = ""
        rows.append((comp, mode, detail))

    max_comp = max(len(r[0]) for r in rows)
    for comp, mode, detail in rows:
        print(f"  {dim(SYM_BULLET)}  {comp.ljust(max_comp + 2)}  {mode}  {dim(detail)}")

    if on_nixos and needs_tauri and not tauri_native_ok:
        blank()
        note("Para habilitar Tauri nativo en NixOS, añade las librerías que faltan a tu entorno Nix.")

# ─────────────────────────────────────────────────────────────────────────────
#  SISTEMA DE COMPONENTES
# ─────────────────────────────────────────────────────────────────────────────

COMPONENTS = ["daemon", "ide", "ide-server", "server-gui", "client"]

COMPONENT_DESC: dict[str, str] = {
    "daemon":     "tsuki-server-daemon (Go) — proceso de background del servidor",
    "ide":        "IDE Next.js — frontend servido desde los workspaces",
    "ide-server": "ide-server (Go) — backend HTTP+WS para el IDE en Docker",
    "server-gui": "tsuki Server GUI (Tauri + React) — administración del servidor",
    "client":     "tsuki Client (Tauri) — cliente nativo ligero (sidebar + webview)",
}

BUILD_ORDER = ["daemon", "ide", "ide-server", "server-gui", "client"]

# Dependencias entre componentes
COMPONENT_REQUIRES: dict[str, list[str]] = {
    "server-gui": ["daemon"],
    "ide-server": ["ide"],   # ide-server usa los estáticos del export de ide
}

def resolve_order(requested: list[str]) -> list[str]:
    """Devuelve los componentes en orden de compilación, añadiendo dependencias."""
    seen: set[str] = set()
    ordered: list[str] = []

    def add(name: str):
        if name in seen:
            return
        seen.add(name)
        for req in COMPONENT_REQUIRES.get(name, []):
            if req in COMPONENTS and req not in seen:
                warn(f"'{name}' requiere '{req}'; añadiendo automáticamente")
                add(req)
        ordered.append(name)

    for name in BUILD_ORDER:
        if name in requested:
            add(name)
    return ordered

# ─────────────────────────────────────────────────────────────────────────────
#  GITHUB RELEASE PUBLISHING
# ─────────────────────────────────────────────────────────────────────────────

def _has_gh() -> bool:
    return bool(shutil.which("gh"))

def publish_github_release(version: str, channel: str, notes: str = ""):
    """Crea una GitHub Release y sube todos los artefactos de releases/.

    Requiere la CLI `gh` (https://cli.github.com/).
    stable  → tag v{version}, release normal
    testing → tag v{version}-testing, prerelease
    """
    step(f"Publicando GitHub Release → {channel} v{version}")

    if not _has_gh():
        warn("La CLI `gh` no está instalada — publicación manual requerida.")
        warn("  Instala gh: https://cli.github.com/")
        tag = f"v{version}" if channel == "stable" else f"v{version}-testing"
        warn(f"  gh release create {tag} releases/* --notes '{notes or f'tsuki Workstation {version}'}'")
        return

    tag    = f"v{version}" if channel == "stable" else f"v{version}-testing"
    is_pre = channel == "testing"
    title  = f"tsuki Workstation {version}" + (" (testing)" if is_pre else "")
    body   = notes or f"tsuki Workstation {version} ({channel})"

    # Recopilar artefactos
    upload_files: list[str] = []
    if RELEASE_DIR.exists():
        for f in sorted(RELEASE_DIR.iterdir()):
            if f.is_file() and not f.name.endswith(".json"):
                upload_files.append(str(f))

    # Crear/empujar el tag antes de crear la release
    step(f"Creando/empujando tag {tag}…")
    subprocess.run(["git", "tag", "-f", tag], cwd=ROOT,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    push = subprocess.run(
        ["git", "push", "origin", tag, "--force"],
        cwd=ROOT, capture_output=True, text=True,
    )
    if push.returncode != 0:
        warn(f"  git push tag falló: {push.stderr.strip()}")
        warn("  La release puede crearse como draft si el tag no existe en el remoto.")

    cmd = ["gh", "release", "create", tag, "--title", title,
           "--notes", body, "--verify-tag"]
    if is_pre:
        cmd += ["--prerelease", "--latest=false"]
    else:
        cmd += ["--latest"]
    cmd += upload_files

    try:
        run(cmd, cwd=ROOT)
        ok(f"GitHub Release creada → {tag}")
        ok(f"URL: {PUBLISHER_URL}/releases/tag/{tag}")
    except subprocess.CalledProcessError as e:
        warn(f"gh release create falló (exit={e.returncode})")
        warn("Si el tag ya existe, bórralo primero:")
        warn(f"  gh release delete {tag} --yes && git tag -d {tag}")

# ─────────────────────────────────────────────────────────────────────────────
#  MANIFIESTO DE ACTUALIZACIONES
# ─────────────────────────────────────────────────────────────────────────────

def generate_update_manifest(version: str, date: str,
                              channel: str = "stable", notes: str = "") -> str:
    """
    Genera releases/update-{channel}.json con las URLs de descarga de todos
    los artefactos disponibles en releases/.

    Formato compatible con un updater sencillo en el daemon o la GUI:
    {
      "version":   "1.2.3",
      "channel":   "stable",
      "pub_date":  "2025-01-01T00:00:00Z",
      "notes":     "...",
      "platforms": {
        "linux-amd64":   { "url": "...", "size": 12345 },
        "darwin-arm64":  { ... }
      }
    }
    """
    step(f"Generando manifiesto de actualización → {channel}")
    platforms: dict[str, dict] = {}
    tag = f"v{version}" if channel == "stable" else f"v{version}-testing"

    if RELEASE_DIR.exists():
        for f in sorted(RELEASE_DIR.iterdir()):
            if not f.is_file() or f.suffix == ".json":
                continue
            for pk in GO_PLATFORMS:
                if pk in f.name:
                    platforms[pk] = {
                        "url":  f"{GITHUB_RELEASES_BASE}/{tag}/{f.name}",
                        "size": f.stat().st_size,
                    }
                    break

    manifest = {
        "version":   version,
        "channel":   channel,
        "pub_date":  date,
        "notes":     notes or f"tsuki Workstation {version}",
        "platforms": platforms,
    }
    RELEASE_DIR.mkdir(exist_ok=True)
    out = RELEASE_DIR / f"update-{channel}.json"
    out.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    ok(f"Manifiesto → {out.name}  ({len(platforms)} plataformas)")
    for pk, asset in platforms.items():
        sz = f"{asset['size']//1024} KB"
        info(f"  {pk:<20s}  {sz}")
    return str(out)

# ─────────────────────────────────────────────────────────────────────────────
#  COMANDOS
# ─────────────────────────────────────────────────────────────────────────────


# ─────────────────────────────────────────────────────────────────────────────
#  HELPER: encontrar bundle Tauri en BUILD_DIR
# ─────────────────────────────────────────────────────────────────────────────

def _find_tauri_bundle(app_dir_name: str, os_keyword: str) -> tuple[str | None, str | None]:
    """
    Busca el bundle Tauri de app_dir_name para el OS indicado en BUILD_DIR.

    Devuelve (bundle_dir, exe_name) o (None, None).
    El exe_name es el binario principal (sin instaladores msi/nsis/setup).
    """
    matches = list(BUILD_DIR.glob(f"{app_dir_name}-{os_keyword}-*"))
    if not matches:
        return None, None
    bundle = matches[0]
    if not bundle.is_dir():
        return None, None

    ext = ".exe" if os_keyword == "windows" else ""

    # Buscar el ejecutable principal (excluir instaladores internos de Tauri)
    skip_kw = ["setup", "msi", "nsis", "_en-us", "_es-es"]
    for f in bundle.iterdir():
        if not f.is_file():
            continue
        name_low = f.name.lower()
        if any(k in name_low for k in skip_kw):
            continue
        if ext and f.suffix.lower() == ext:
            return str(bundle), f.name
        if not ext and "." not in f.name:
            return str(bundle), f.name

    # Fallback: cualquier .exe / sin extensión que quede
    for f in bundle.iterdir():
        if f.is_file() and ext and f.suffix.lower() == ext:
            return str(bundle), f.name
        if f.is_file() and not ext and "." not in f.name:
            return str(bundle), f.name

    return str(bundle), None


# ─────────────────────────────────────────────────────────────────────────────
#  HELPER: lanzar instalador de plataforma (Windows o Linux)
# ─────────────────────────────────────────────────────────────────────────────

def _run_platform_installer(version: str):
    """
    Genera el instalador nativo según la plataforma del host.
    Llamado tanto desde cmd_build como desde cmd_release.
    """
    sys_name = platform.system()

    if sys_name == "Windows":
        header("installer  —  Windows Setup (Inno Setup)")

        # Daemon: preferir windows-amd64, fallback a cualquier .exe
        daemon_win: Path | None = BUILD_DIR / f"{DAEMON_BIN}-windows-amd64.exe"
        if not daemon_win.exists():
            candidates = list(BUILD_DIR.glob(f"{DAEMON_BIN}-windows-*.exe"))
            daemon_win = candidates[0] if candidates else None

        sg_bundle, sg_exe = _find_tauri_bundle("server-gui", "windows")
        cl_bundle, cl_exe = _find_tauri_bundle("client",     "windows")

        if not daemon_win and not sg_bundle:
            warn("  Nada que empaquetar (daemon y server-gui ausentes) — instalador omitido.")
            return

        create_windows_installer(
            daemon_bin        = str(daemon_win) if daemon_win and daemon_win.exists() else None,
            server_gui_bundle = sg_bundle,
            server_gui_exe    = sg_exe,
            client_bundle     = cl_bundle,
            client_exe        = cl_exe,
            version           = version,
            numeric_version   = _version_to_numeric(version),
        )

    elif sys_name == "Linux":
        header("installer  —  Linux packages (.deb / .rpm / .AppImage)")

        daemon_linux: Path | None = BUILD_DIR / f"{DAEMON_BIN}-linux-amd64"
        if not daemon_linux.exists():
            candidates = list(BUILD_DIR.glob(f"{DAEMON_BIN}-linux-*"))
            daemon_linux = next(
                (c for c in candidates if "amd64" in c.name or "x86" in c.name),
                candidates[0] if candidates else None,
            )

        sg_bundle, sg_exe = _find_tauri_bundle("server-gui", "linux")
        cl_bundle, cl_exe = _find_tauri_bundle("client",     "linux")

        create_linux_packages(
            daemon_bin        = str(daemon_linux) if daemon_linux and Path(str(daemon_linux)).exists() else None,
            server_gui_bundle = sg_bundle,
            server_gui_exe    = sg_exe,
            client_bundle     = cl_bundle,
            client_exe        = cl_exe,
            version           = version,
        )

    else:
        note(f"Instalador no soportado en {sys_name} — solo Windows y Linux.")


def cmd_clean(deep: bool):
    _print_header("→ clean")
    msg = "Esto eliminará dist/ y releases/" + (" y los target/ de Rust." if deep else ".")
    warn(msg)
    ans = input("  ¿Continuar? [s/N] ").strip().lower()
    if ans not in ("s", "si", "y", "yes"):
        print("  Cancelado.")
        sys.exit(0)
    clean(deep=deep)


def cmd_build(args):
    """Build de desarrollo: compila los componentes indicados para el host."""
    global _QUIET, _DRY_RUN
    _QUIET   = getattr(args, "quiet",   False)
    _DRY_RUN = getattr(args, "dry_run", False)

    subtitle = "→ build"
    if args.dev:      subtitle += " [--dev]"
    if _QUIET:        subtitle += " [--quiet]"
    if _DRY_RUN:      subtitle += " [--dry-run]"
    _print_header(subtitle)
    info(f"Host detectado: {bold(HOST_PLATFORM)}")

    # Resolver componentes
    requested_raw = [c for c in args.components if c not in ("build", "release", "clean", "check")]
    if "all" in requested_raw or not requested_raw:
        requested = list(BUILD_ORDER)
    else:
        invalid = [c for c in requested_raw if c not in COMPONENTS]
        if invalid:
            error(f"Componentes desconocidos: {', '.join(invalid)}")
            sys.exit(1)
        requested = requested_raw

    to_build = resolve_order(requested)

    if not args.no_deps_check:
        if not check_dependencies(to_build):
            error("Faltan herramientas. Instálalas y vuelve a intentarlo.")
            sys.exit(1)

    version, commit, date = get_version(args.version)
    note(f"Version: {bold(version)}  |  Commit: {commit}  |  Fecha: {date}")
    print()

    target_platform = args.platform or HOST_PLATFORM
    if target_platform not in GO_PLATFORMS and target_platform not in TAURI_RUST_TARGETS:
        error(f"Plataforma desconocida: {target_platform}")
        sys.exit(1)

    BUILD_DIR.mkdir(exist_ok=True)
    results: dict[str, tuple[bool, float]] = {}
    failed: list[str] = []

    for name in to_build:
        header(f"{name}  —  {COMPONENT_DESC[name]}")
        t0 = time.monotonic()
        success = False

        try:
            if name == "daemon":
                out = build_daemon(target_platform if target_platform in GO_PLATFORMS else HOST_PLATFORM,
                                   version, commit, date)
                success = out is not None

            elif name == "ide":
                success = build_ide(dev=args.dev)

            elif name == "ide-server":
                # ide-server solo tiene sentido en Linux (corre dentro de contenedores Docker).
                # Si el usuario especificó --platform con una plataforma Linux, usarla.
                # Si especificó una plataforma no-Linux, omitir con aviso (no hay binario útil).
                if "linux" in target_platform:
                    out = build_ide_server(target_platform)
                    success = out is not None
                else:
                    note(f"ide-server solo aplica a plataformas Linux; omitido para {target_platform}")
                    success = True

            elif name == "server-gui":
                pk = target_platform if _tauri_can_cross(target_platform) else HOST_PLATFORM
                bundle, _ = build_tauri_app(SERVER_GUI_DIR, pk, version, debug=args.dev)
                if bundle is not None:
                    success = True
                else:
                    warn("Tauri build no disponible — intentando build web-only (Vite)…")
                    success = build_server_gui_web(SERVER_GUI_DIR)

            elif name == "client":
                pk = target_platform if _tauri_can_cross(target_platform) else HOST_PLATFORM
                bundle, _ = build_tauri_app(CLIENT_DIR, pk, version, debug=args.dev)
                success = bundle is not None

        except Exception as e:
            error(f"  Excepción inesperada en {name}: {e}")

        elapsed = time.monotonic() - t0
        results[name] = (success, elapsed)

        if success:
            ok(f"Completado en {elapsed:.1f}s")
        else:
            error(f"Falló después de {elapsed:.1f}s")
            failed.append(name)

    _print_summary(version, results)

    # ── Instalador de plataforma (también en cmd_build para iterar rápido) ────
    _run_platform_installer(version)

    if failed:
        error(f"Componentes fallidos: {', '.join(failed)}")
        sys.exit(1)
    ok(f"Todos los componentes compilados ({len(results) - len(failed)}/{len(results)})")


def _release_daemon_parallel(
    platforms: list[str], version: str, commit: str, date: str, workers: int
) -> dict[str, tuple[bool, float]]:
    """Compila el daemon para múltiples plataformas en paralelo."""
    from concurrent.futures import ThreadPoolExecutor, as_completed

    results: dict[str, tuple[bool, float]] = {}
    done_n = 0
    total  = len(platforms)

    header(f"daemon  —  {total} plataformas Go  ({workers} en paralelo)")
    _progress_bar(0, total)   # inicializar visualmente

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {
            ex.submit(build_daemon, pk, version, commit, date): pk
            for pk in platforms
        }
        for fut in as_completed(futs):
            pk      = futs[fut]
            t0      = time.monotonic()
            try:
                out = fut.result()
            except Exception:
                out = None
            elapsed = time.monotonic() - t0
            success = out is not None
            done_n += 1
            results[f"daemon/{pk}"] = (success, elapsed)
            status = "ok" if success else "fail"
            _print_platform_row(pk, status, elapsed,
                                extra=_progress_bar(done_n, total, w=12))
    return results


def cmd_release(args):
    """
    Release completo:
      - Daemon: todas las plataformas Go (cross-compilation nativa, opcionalmente paralela)
      - IDE: Next.js build
      - ide-server: binario Go para linux-amd64 (imagen Docker)
      - server-gui / client: solo host nativo (cross-OS no soportado en Tauri)
    """
    global _QUIET, _DRY_RUN
    _QUIET   = getattr(args, "quiet",   False)
    _DRY_RUN = getattr(args, "dry_run", False)

    parallel = getattr(args, "parallel", 1)

    _print_header(f"→ release [{args.channel}]" + (" [--quiet]" if _QUIET else ""))
    warn("Se compilará el daemon para TODAS las plataformas Go.")
    warn("server-gui y client solo se compilarán para el host nativo.")
    if parallel > 1:
        info(f"Builds del daemon en paralelo: {parallel} jobs")
    ans = input("  ¿Continuar? [s/N] ").strip().lower()
    if ans not in ("s", "si", "y", "yes"):
        print("  Cancelado.")
        sys.exit(0)

    if not args.no_deps_check:
        if not check_dependencies(list(BUILD_ORDER)):
            error("Faltan herramientas.")
            sys.exit(1)

    clean(deep=False)
    version, commit, date = get_version(args.version)
    if not args.version:
        warn("Versión derivada de git — usa --version X.Y.Z para fijarla.")
    print(f"\n  Versión : {bold(version)}  |  Commit : {commit}")
    print(f"  Canal   : {bold(args.channel)}  |  Fecha  : {date}\n")

    results: dict[str, tuple[bool, float]] = {}

    # ── Daemon: todas las plataformas ─────────────────────────────────────────
    release_plats = [pk for pk in RELEASE_PLATFORMS if pk in GO_PLATFORMS]
    if parallel > 1:
        daemon_results = _release_daemon_parallel(release_plats, version, commit, date, parallel)
        results.update(daemon_results)
    else:
        header(f"daemon  —  {len(release_plats)} plataformas Go")
        for i, pk in enumerate(release_plats, 1):
            t0  = time.monotonic()
            out = build_daemon(pk, version, commit, date)
            elapsed = time.monotonic() - t0
            results[f"daemon/{pk}"] = (out is not None, elapsed)
            status = "ok" if out else "fail"
            _print_platform_row(pk, status, elapsed,
                                extra=_progress_bar(i, len(release_plats), w=12))

    # ── IDE Next.js ───────────────────────────────────────────────────────────
    header("ide  —  Next.js static export")
    t0 = time.monotonic()
    success = build_ide(dev=False)
    results["ide"] = (success, time.monotonic() - t0)

    # ── ide-server (backend Docker) ───────────────────────────────────────────
    header("ide-server  —  Go HTTP+WS backend (linux-amd64)")
    t0  = time.monotonic()
    out = build_ide_server("linux-amd64")
    results["ide-server"] = (out is not None, time.monotonic() - t0)
    if out:
        shutil.copy2(out, RELEASE_DIR / Path(out).name)

    # ── Docker context (producción) ───────────────────────────────────────────
    header("docker-context  —  bundle para imagen de producción")
    t0 = time.monotonic()
    ok_ctx = build_docker_context()
    results["docker-context"] = (ok_ctx, time.monotonic() - t0)

    # ── server-gui Tauri ──────────────────────────────────────────────────────
    header(f"server-gui  —  Tauri ({HOST_PLATFORM})")
    t0 = time.monotonic()
    bundle, _ = build_tauri_app(SERVER_GUI_DIR, HOST_PLATFORM, version, debug=False)
    results["server-gui"] = (bundle is not None, time.monotonic() - t0)

    # ── client Tauri ──────────────────────────────────────────────────────────
    header(f"client  —  Tauri ({HOST_PLATFORM})")
    t0 = time.monotonic()
    bundle, _ = build_tauri_app(CLIENT_DIR, HOST_PLATFORM, version, debug=False)
    results["client"] = (bundle is not None, time.monotonic() - t0)

    # Copiar artefactos del daemon a releases/ para subirlos
    RELEASE_DIR.mkdir(exist_ok=True)
    for f in BUILD_DIR.iterdir():
        if f.is_file() and DAEMON_BIN in f.name:
            shutil.copy2(f, RELEASE_DIR / f.name)

    # Copiar artefactos del daemon a releases/ para subirlos (si no estaban ya)
    RELEASE_DIR.mkdir(exist_ok=True)
    for f in BUILD_DIR.iterdir():
        if f.is_file() and DAEMON_BIN in f.name:
            dst = RELEASE_DIR / f.name
            if not dst.exists():
                shutil.copy2(f, dst)

    # ── Instalador de plataforma ─────────────────────────────────────────────
    skip_installer = getattr(args, "skip_installer", False)
    if not skip_installer:
        _run_platform_installer(version)
    else:
        note("--skip-installer: paso de instalador omitido")

    _print_summary(version, results)

    # Manifiesto de actualizaciones
    generate_update_manifest(version, date, channel=args.channel, notes=args.notes)

    # GitHub Release
    if not args.no_publish and not _DRY_RUN:
        publish_github_release(version, args.channel, args.notes)
    else:
        warn("--no-publish / --dry-run: GitHub Release omitida.")

    blank()
    n_ok   = sum(1 for s, _ in results.values() if s)
    n_fail = len(results) - n_ok
    if n_fail == 0:
        ok(f"Release {bold('v' + version)} {dim(f'({args.channel})')} lista  {dim(SYM_ARROW)}  {n_ok} componentes")
    else:
        warn(f"Release {bold('v' + version)} con {n_fail} fallo(s). Revisa el resumen anterior.")

# ─────────────────────────────────────────────────────────────────────────────
#  INNO SETUP — WINDOWS INSTALLER  (tsuki Workstation Server)
# ─────────────────────────────────────────────────────────────────────────────
#
#  Estructura del instalador:
#    ├─ bin\tsuki-server-daemon.exe   ← servicio Windows
#    ├─ server-gui\*                  ← app de administración Tauri
#    ├─ client\*                      ← cliente nativo (opcional)
#    ├─ redis\*                       ← Redis portable (opcional, bundleado)
#    └─ C:\ProgramData\tsuki\server.key   ← clave maestra AES-256 (generada)
#
#  Flexibilidad:
#    Todos los componentes usan 'skipifsourcedoesntexist', por lo que el
#    instalador se genera incluso si algún binario no compiló. El usuario
#    recibirá lo que haya disponible y el resto se omite sin error fatal.
#
#  Redis:
#    1. Durante el build, se intenta descargar Redis portable (zip).
#    2. Si la descarga falla, el installer lo intenta con winget/chocolatey.
#    3. Si nada está disponible, el [Code] Pascal muestra instrucciones claras.
# ─────────────────────────────────────────────────────────────────────────────

# Redis portable para Windows (tporadowski/redis — sin necesidad de instalador)
_REDIS_WIN_URL  = "https://github.com/tporadowski/redis/releases/download/v5.0.14.1/Redis-x64-5.0.14.1.zip"
_REDIS_WIN_NAME = "Redis-x64-5.0.14.1.zip"


def _version_to_numeric(semver: str) -> str:
    """Convierte X.Y.Z a X.Y.Z.0 para VersionInfoVersion de Inno Setup."""
    import re
    m = re.match(r"(\d+)\.(\d+)\.(\d+)", semver)
    if m:
        return f"{m.group(1)}.{m.group(2)}.{m.group(3)}.0"
    return "1.0.0.0"


def _find_iscc() -> str | None:
    """Devuelve la ruta al compilador ISCC.exe de Inno Setup, o None."""
    # Primero buscar en el PATH (el usuario lo añadió manualmente)
    found = shutil.which("ISCC") or shutil.which("iscc")
    if found:
        return found
    # Rutas de instalación estándar de Inno Setup 5 y 6
    candidates = [
        r"C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        r"C:\Program Files\Inno Setup 6\ISCC.exe",
        r"C:\Program Files (x86)\Inno Setup 5\ISCC.exe",
        r"C:\Program Files\Inno Setup 5\ISCC.exe",
    ]
    # Buscar también en LOCALAPPDATA (instalación por usuario sin privilegios)
    lappdata = os.environ.get("LOCALAPPDATA", "")
    if lappdata:
        candidates += [
            os.path.join(lappdata, "Programs", "Inno Setup 6", "ISCC.exe"),
        ]
    return next((p for p in candidates if os.path.isfile(p)), None)


def _fetch_redis_portable() -> Path | None:
    """
    Descarga Redis portable para Windows a BUILD_DIR/redis-win/.

    Devuelve el directorio con los binarios, o None si falla.
    El zip se cachea en BUILD_DIR para no volver a descargarlo.
    """
    import urllib.request
    import zipfile

    redis_dir = BUILD_DIR / "redis-win"
    # Ya descargado en un build anterior
    if (redis_dir / "redis-server.exe").exists():
        info("Redis portable: ya en caché → redis-win/")
        return redis_dir

    step("Descargando Redis portable para Windows…")
    zip_cache = BUILD_DIR / _REDIS_WIN_NAME
    BUILD_DIR.mkdir(exist_ok=True)

    try:
        if not zip_cache.exists():
            info(f"  URL: {_REDIS_WIN_URL}")
            urllib.request.urlretrieve(_REDIS_WIN_URL, zip_cache)
            ok(f"  Descargado → {zip_cache.name}")
        else:
            info(f"  Usando zip cacheado: {zip_cache.name}")

        redis_dir.mkdir(exist_ok=True)
        with zipfile.ZipFile(zip_cache, "r") as z:
            z.extractall(redis_dir)
        # Algunos zips tienen una carpeta raíz dentro; la aplanamos
        contents = list(redis_dir.iterdir())
        if len(contents) == 1 and contents[0].is_dir():
            for item in contents[0].iterdir():
                shutil.move(str(item), redis_dir / item.name)
            contents[0].rmdir()

        if (redis_dir / "redis-server.exe").exists():
            ok(f"Redis portable extraído → {redis_dir}")
            return redis_dir
        else:
            warn("  El zip de Redis no contiene redis-server.exe en la raíz esperada.")
            return None

    except Exception as e:
        warn(f"  No se pudo descargar Redis: {e}")
        warn("  El instalador intentará winget/chocolatey en el equipo del usuario.")
        if zip_cache.exists():
            zip_cache.unlink(missing_ok=True)
        return None


# ── Inno Setup script ─────────────────────────────────────────────────────────

INNO_SCRIPT_SERVER = r'''
; ─────────────────────────────────────────────────────────────────────────────
;  tsuki Workstation Server — Windows Installer  v@@version@@
;  Generado automáticamente por tools/build.py
;
;  Componentes:
;    daemon      tsuki-server-daemon (servicio Windows)
;    server_gui  Aplicación de administración (Tauri)
;    client      Cliente nativo tsuki (Tauri, opcional)
;    redis       Redis para Windows (base de datos embebida)
;
;  Flexibilidad: todos los archivos llevan 'skipifsourcedoesntexist'.
;  Si un binario no se compiló, el componente se omite sin abortar el setup.
; ─────────────────────────────────────────────────────────────────────────────

#define AppName      "tsuki Workstation"
#define AppVersion   "@@version@@"
#define AppPublisher "@@publisher@@"
#define AppURL       "@@publisher_url@@"
#define ServiceName  "tsuki-server-daemon"

[Setup]
AppId={{3F2A1C8D-9E4B-4D7F-A6C5-1B8E3D2F7A9C}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
DefaultDirName={autopf}\tsuki-workstation
DefaultGroupName={#AppName}
AllowNoIcons=yes
ArchitecturesAllowed=x64compatible arm64
ArchitecturesInstallIn64BitMode=x64compatible arm64
PrivilegesRequired=admin
OutputDir=@@release_dir@@
OutputBaseFilename=tsuki-workstation-Setup-@@version@@-windows-amd64
SetupIconFile=@@icon_file@@
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ChangesEnvironment=yes
UninstallDisplayName={#AppName} {#AppVersion}
UninstallDisplayIcon={app}\bin\tsuki-server-daemon.exe
VersionInfoVersion=@@numeric_version@@
VersionInfoCompany=@@publisher@@
VersionInfoDescription={#AppName} Installer
VersionInfoTextVersion=@@version@@

[Languages]
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Types]
Name: "full";     Description: "Instalación completa (servidor + GUI + cliente + Redis)"
Name: "server";   Description: "Solo servidor (daemon + GUI de administración)"
Name: "custom";   Description: "Instalación personalizada"; Flags: iscustom

[Components]
Name: "daemon";     Description: "tsuki Server Daemon (servicio de fondo)";  Types: full server custom; Flags: fixed
Name: "server_gui"; Description: "GUI de Administración (tsuki Server GUI)"; Types: full server
Name: "redis";      Description: "Redis para Windows (base de datos embebida)"; Types: full server
Name: "client";     Description: "Cliente nativo tsuki";                     Types: full

[Tasks]
Name: "addtopath";   Description: "Agregar {#AppName} al PATH del sistema"; GroupDescription: "Sistema:"; Components: daemon
Name: "autostart";   Description: "Iniciar el servicio automáticamente con Windows"; GroupDescription: "Servicio:"; Components: daemon
Name: "desktopicon"; Description: "Crear icono en el Escritorio"; GroupDescription: "Accesos directos:"; Components: server_gui

[Dirs]
Name: "{app}\bin"
Name: "{app}\server-gui"; Components: server_gui
Name: "{app}\client";     Components: client
Name: "{app}\redis";      Components: redis
Name: "{app}\logs"
Name: "{commonappdata}\tsuki"

[Files]
; ── Daemon ──────────────────────────────────────────────────────────────────
Source: "@@daemon_bin@@"; DestDir: "{app}\bin"; DestName: "tsuki-server-daemon.exe"; \
        Components: daemon; Flags: ignoreversion skipifsourcedoesntexist

; ── Ícono ────────────────────────────────────────────────────────────────────
Source: "@@icon_file@@"; DestDir: "{app}"; DestName: "tsuki-workstation.ico"; \
        Flags: ignoreversion skipifsourcedoesntexist

; ── server-gui bundle ────────────────────────────────────────────────────────
Source: "@@server_gui_bundle@@\*"; DestDir: "{app}\server-gui"; \
        Components: server_gui; \
        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist

; ── client bundle ────────────────────────────────────────────────────────────
Source: "@@client_bundle@@\*"; DestDir: "{app}\client"; \
        Components: client; \
        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist

; ── Redis portable ───────────────────────────────────────────────────────────
Source: "@@redis_dir@@\*"; DestDir: "{app}\redis"; \
        Components: redis; \
        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist

; ── Docker build context ─────────────────────────────────────────────────────
Source: "@@docker_ctx@@\*"; DestDir: "{app}\docker\context"; \
        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist

[Icons]
Name: "{group}\{#AppName} Admin";       Filename: "{app}\server-gui\@@server_gui_exe@@"; Components: server_gui
Name: "{group}\{#AppName} Client";      Filename: "{app}\client\@@client_exe@@";         Components: client
Name: "{group}\Desinstalar {#AppName}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\{#AppName} Admin"; Filename: "{app}\server-gui\@@server_gui_exe@@"; Components: server_gui; Tasks: desktopicon

[Registry]
; PATH
Root: HKLM; Subkey: "SYSTEM\CurrentControlSet\Control\Session Manager\Environment"; \
      ValueType: expandsz; ValueName: "Path"; \
      ValueData: "{olddata};{app}\bin"; \
      Tasks: addtopath; Flags: preservestringtype

; Info de instalación
Root: HKLM; Subkey: "Software\tsuki\Workstation"; \
      ValueType: string; ValueName: "InstallDir"; ValueData: "{app}"; \
      Flags: uninsdeletekey
Root: HKLM; Subkey: "Software\tsuki\Workstation"; \
      ValueType: string; ValueName: "Version";    ValueData: "@@version@@"; \
      Flags: uninsdeletekey
Root: HKLM; Subkey: "Software\tsuki\Workstation"; \
      ValueType: string; ValueName: "ServerKeyPath"; \
      ValueData: "{commonappdata}\tsuki\server.key"; \
      Flags: uninsdeletekey
Root: HKLM; Subkey: "SYSTEM\CurrentControlSet\Control\Session Manager\Environment"; \
      ValueType: expandsz; ValueName: "TSUKI_DOCKER_CONTEXT"; \
      ValueData: "{app}\docker\context"; Flags: uninsdeletevalue

[Run]
; 1. Generar server.key si no existe (ver [Code])
; 2. Instalar y arrancar Redis
Filename: "{app}\redis\redis-server.exe"; \
    Parameters: "--service-install --service-name tsuki-redis --loglevel warning"; \
    StatusMsg: "Instalando servicio Redis…"; \
    Components: redis; Flags: runhidden; \
    Check: RedisNotInstalled
Filename: "net"; Parameters: "start tsuki-redis"; \
    StatusMsg: "Iniciando Redis…"; \
    Components: redis; Flags: runhidden nowait

; 3. Instalar daemon como servicio Windows
Filename: "sc.exe"; \
    Parameters: "create ""{#ServiceName}"" binPath= ""{app}\bin\tsuki-server-daemon.exe"" start= auto DisplayName= ""tsuki Server Daemon"""; \
    StatusMsg: "Registrando servicio tsuki-server-daemon…"; \
    Components: daemon; Flags: runhidden; \
    Check: DaemonNotInstalled
Filename: "sc.exe"; Parameters: "description ""{#ServiceName}"" ""tsuki Workstation backend daemon"""; \
    Components: daemon; Flags: runhidden nowait
Filename: "net"; Parameters: "start {#ServiceName}"; \
    StatusMsg: "Iniciando tsuki-server-daemon…"; \
    Components: daemon; Flags: runhidden nowait; \
    Tasks: autostart

; 4. Abrir la GUI al finalizar
Filename: "{app}\server-gui\@@server_gui_exe@@"; \
    Description: "Abrir {#AppName} Admin ahora"; \
    Flags: nowait postinstall skipifsilent; \
    Components: server_gui; \
    Check: ServerGuiExists

[UninstallRun]
Filename: "net";   Parameters: "stop {#ServiceName}";   Flags: runhidden; RunOnceId: "StopDaemon"
Filename: "sc.exe"; Parameters: "delete ""{#ServiceName}"""; Flags: runhidden; RunOnceId: "DelDaemon"
Filename: "net";   Parameters: "stop tsuki-redis";      Flags: runhidden; RunOnceId: "StopRedis"; Components: redis
Filename: "{app}\redis\redis-server.exe"; \
    Parameters: "--service-uninstall --service-name tsuki-redis"; \
    Flags: runhidden; RunOnceId: "DelRedis"; Components: redis

[Code]
// ═════════════════════════════════════════════════════════════════════════════
//  Página de configuración avanzada del servidor
// ═════════════════════════════════════════════════════════════════════════════
var
  CfgPage:        TWizardPage;
  lblPort:        TLabel;
  edPort:         TEdit;
  lblRedisPass:   TLabel;
  edRedisPass:    TEdit;
  lblAdminUser:   TLabel;
  edAdminUser:    TEdit;
  lblAdminPass:   TLabel;
  edAdminPass:    TEdit;
  chkHttps:       TCheckBox;
  chkStartOnBoot: TCheckBox;

// ─── Helpers ─────────────────────────────────────────────────────────────────
function BoolStr(b: Boolean): String;
begin
  if b then Result := 'true' else Result := 'false';
end;

function ServiceExists(const svcName: String): Boolean;
var
  r: Integer;
begin
  ShellExec('', 'sc.exe', 'query "' + svcName + '"',
            '', SW_HIDE, ewWaitUntilTerminated, r);
  Result := (r = 0);
end;

function DaemonNotInstalled: Boolean;
begin Result := not ServiceExists('{#ServiceName}'); end;

function RedisNotInstalled: Boolean;
begin Result := not ServiceExists('tsuki-redis'); end;

function ServerGuiExists: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\server-gui\@@server_gui_exe@@'));
end;

// ─── Generar server.key (32 bytes aleatorios) ─────────────────────────────────
procedure GenerateServerKey;
var
  keyPath:    String;
  ResultCode: Integer;
begin
  keyPath := ExpandConstant('{commonappdata}\tsuki\server.key');
  if FileExists(keyPath) then
  begin
    // Ya existe — no sobreescribir (protege datos cifrados en Redis)
    Exit;
  end;
  ForceDirectories(ExpandConstant('{commonappdata}\tsuki'));
  // Inno Setup Pascal no expone Randomize/Random de Delphi.
  // Usamos PowerShell + RNGCryptoServiceProvider para obtener
  // 32 bytes criptográficamente seguros y escribirlos directamente.
  Exec('powershell.exe',
    '-NoProfile -NonInteractive -Command ' +
    '"$b = New-Object byte[] 32; ' +
    '[Security.Cryptography.RNGCryptoServiceProvider]::Create().GetBytes($b); ' +
    '[IO.File]::WriteAllBytes(' + Chr(39) + keyPath + Chr(39) + ', $b)"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

// ─── Crear config.toml inicial ───────────────────────────────────────────────
procedure WriteServerConfig;
var
  cfgPath: String;
  lines:   TStringList;
begin
  cfgPath := ExpandConstant('{commonappdata}\tsuki\config.toml');
  if FileExists(cfgPath) then Exit;  // no sobreescribir config existente

  lines := TStringList.Create;
  try
    lines.Add('[server]');
    lines.Add('port = ' + edPort.Text);
    lines.Add('https = ' + BoolStr(chkHttps.Checked));
    lines.Add('');
    lines.Add('[redis]');
    lines.Add('addr     = "127.0.0.1:6379"');
    if edRedisPass.Text <> '' then
      lines.Add('password = "' + edRedisPass.Text + '"')
    else
      lines.Add('password = ""');
    lines.Add('');
    lines.Add('[paths]');
    lines.Add('workspace_base_dir = "' + ExpandConstant('{commonappdata}\tsuki\workspaces') + '"');
    lines.Add('server_key         = "' + ExpandConstant('{commonappdata}\tsuki\server.key') + '"');
    lines.Add('firecracker_bin    = ""');
    lines.Add('');
    lines.Add('[defaults]');
    lines.Add('suspension_timeout = 300');
    lines.SaveToFile(cfgPath);
  finally
    lines.Free;
  end;
end;

// ─── Crear usuario admin inicial ─────────────────────────────────────────────
//  Se pasa como env var al daemon en el primer arranque.
//  El daemon detecta TSUKI_INIT_ADMIN y crea el usuario automáticamente.
procedure WriteAdminEnv;
var
  envPath: String;
  lines:   TStringList;
begin
  if (edAdminUser.Text = '') or (edAdminPass.Text = '') then Exit;
  envPath := ExpandConstant('{commonappdata}\tsuki\init.env');
  lines := TStringList.Create;
  try
    lines.Add('TSUKI_INIT_ADMIN_USER=' + edAdminUser.Text);
    lines.Add('TSUKI_INIT_ADMIN_PASS=' + edAdminPass.Text);
    lines.SaveToFile(envPath);
  finally
    lines.Free;
  end;
end;

// ─── Crear página de configuración ───────────────────────────────────────────
procedure InitializeWizard;
var y: Integer;
begin
  CfgPage := CreateCustomPage(
    wpSelectComponents,
    'Configuración del Servidor',
    'Ajusta el puerto, la base de datos y el usuario administrador inicial'
  );
  y := 8;

  // ── Puerto HTTP ────────────────────────────────────────────────────────────
  lblPort := TLabel.Create(CfgPage);
  lblPort.Parent := CfgPage.Surface;
  lblPort.Caption := 'Puerto HTTP del servidor:';
  lblPort.Top := y; lblPort.Left := 0; lblPort.AutoSize := True;

  edPort := TEdit.Create(CfgPage);
  edPort.Parent := CfgPage.Surface;
  edPort.Top := y + 18; edPort.Left := 0; edPort.Width := 100;
  edPort.Text := '7780';
  y := y + 52;

  // ── HTTPS ──────────────────────────────────────────────────────────────────
  chkHttps := TCheckBox.Create(CfgPage);
  chkHttps.Parent := CfgPage.Surface;
  chkHttps.Top := y; chkHttps.Left := 0;
  chkHttps.Width := CfgPage.SurfaceWidth;
  chkHttps.Caption := 'Habilitar HTTPS (requiere certificado SSL en config)';
  chkHttps.Checked := False;
  y := y + 28;

  // ── Contraseña Redis ───────────────────────────────────────────────────────
  lblRedisPass := TLabel.Create(CfgPage);
  lblRedisPass.Parent := CfgPage.Surface;
  lblRedisPass.Caption := 'Contraseña de Redis (dejar vacío para sin contraseña):';
  lblRedisPass.Top := y; lblRedisPass.Left := 0; lblRedisPass.AutoSize := True;

  edRedisPass := TEdit.Create(CfgPage);
  edRedisPass.Parent := CfgPage.Surface;
  edRedisPass.Top := y + 18; edRedisPass.Left := 0;
  edRedisPass.Width := CfgPage.SurfaceWidth;
  edRedisPass.PasswordChar := '*';
  y := y + 52;

  // ── Usuario administrador ──────────────────────────────────────────────────
  lblAdminUser := TLabel.Create(CfgPage);
  lblAdminUser.Parent := CfgPage.Surface;
  lblAdminUser.Caption := 'Usuario administrador inicial:';
  lblAdminUser.Top := y; lblAdminUser.Left := 0; lblAdminUser.AutoSize := True;

  edAdminUser := TEdit.Create(CfgPage);
  edAdminUser.Parent := CfgPage.Surface;
  edAdminUser.Top := y + 18; edAdminUser.Left := 0;
  edAdminUser.Width := Round(CfgPage.SurfaceWidth / 2) - 4;
  edAdminUser.Text := 'admin';

  lblAdminPass := TLabel.Create(CfgPage);
  lblAdminPass.Parent := CfgPage.Surface;
  lblAdminPass.Caption := 'Contraseña (mín. 12 caracteres):';
  lblAdminPass.Top := y; lblAdminPass.Left := Round(CfgPage.SurfaceWidth / 2) + 4;
  lblAdminPass.AutoSize := True;

  edAdminPass := TEdit.Create(CfgPage);
  edAdminPass.Parent := CfgPage.Surface;
  edAdminPass.Top := y + 18; edAdminPass.Left := Round(CfgPage.SurfaceWidth / 2) + 4;
  edAdminPass.Width := Round(CfgPage.SurfaceWidth / 2) - 4;
  edAdminPass.PasswordChar := '*';
  y := y + 52;

  // ── Inicio automático ──────────────────────────────────────────────────────
  chkStartOnBoot := TCheckBox.Create(CfgPage);
  chkStartOnBoot.Parent := CfgPage.Surface;
  chkStartOnBoot.Top := y; chkStartOnBoot.Left := 0;
  chkStartOnBoot.Width := CfgPage.SurfaceWidth;
  chkStartOnBoot.Caption := 'Iniciar tsuki-server-daemon automáticamente con Windows';
  chkStartOnBoot.Checked := True;
end;

// ─── Validación ───────────────────────────────────────────────────────────────
function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = CfgPage.ID then
  begin
    if (edPort.Text = '') or (StrToIntDef(edPort.Text, 0) < 1) or
       (StrToIntDef(edPort.Text, 0) > 65535) then
    begin
      MsgBox('El puerto debe ser un número entre 1 y 65535.', mbError, MB_OK);
      Result := False; Exit;
    end;
    if edAdminUser.Text = '' then
    begin
      MsgBox('El nombre de usuario administrador no puede estar vacío.', mbError, MB_OK);
      Result := False; Exit;
    end;
    if (edAdminPass.Text <> '') and (Length(edAdminPass.Text) < 12) then
    begin
      MsgBox('La contraseña del administrador debe tener al menos 12 caracteres.', mbError, MB_OK);
      Result := False; Exit;
    end;
  end;
end;

// ─── Post-instalación ──────────────────────────────────────────────────────────
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    GenerateServerKey;
    WriteServerConfig;
    WriteAdminEnv;

    // Guardar configuración elegida en el registro
    RegWriteStringValue(HKLM, 'Software\tsuki\Workstation', 'Port',       edPort.Text);
    RegWriteStringValue(HKLM, 'Software\tsuki\Workstation', 'ConfigFile',
                        ExpandConstant('{commonappdata}\tsuki\config.toml'));

    // Ajustar tipo de inicio del servicio daemon según la elección del usuario
    if not chkStartOnBoot.Checked then
      ShellExec('', 'sc.exe',
                'config "{#ServiceName}" start= demand',
                '', SW_HIDE, ewWaitUntilTerminated, ResultCode);

    // Configurar Redis con contraseña si se especificó
    if edRedisPass.Text <> '' then
    begin
      // Escribir redis.conf mínimo con requirepass
      SaveStringToFile(
        ExpandConstant('{app}\redis\redis.conf'),
        'requirepass ' + edRedisPass.Text + #13#10 +
        'bind 127.0.0.1' + #13#10 +
        'loglevel warning' + #13#10,
        False
      );
    end;

    // Crear directorio de workspaces
    ForceDirectories(ExpandConstant('{commonappdata}\tsuki\workspaces'));
  end;
end;

function InitializeSetup: Boolean;
begin
  Result := True;
end;
'''


def create_windows_installer(
    daemon_bin:       str | None,
    server_gui_bundle: str | None,
    server_gui_exe:   str | None,
    client_bundle:    str | None,
    client_exe:       str | None,
    version:          str,
    numeric_version:  str,
) -> str | None:
    """
    Genera el script Inno Setup (.iss) y lo compila con ISCC.exe.

    Parámetros:
      daemon_bin        Ruta al tsuki-server-daemon-windows-amd64.exe (o None)
      server_gui_bundle Directorio bundle de server-gui (o None)
      server_gui_exe    Nombre del .exe dentro del bundle (o None)
      client_bundle     Directorio bundle de client (o None)
      client_exe        Nombre del .exe del cliente (o None)
      version           Versión semver (p.ej. "1.2.3")
      numeric_version   Versión numérica para Inno (p.ej. "1.2.3.0")

    Flexibilidad:
      Todos los archivos usan 'skipifsourcedoesntexist'. Si un binario es
      None, se pasa una ruta dummy que no existe y Inno la omite sin error.

    Devuelve la ruta al .iss generado, o None si ISCC no está disponible.
    """
    step("Creando instalador Windows (Inno Setup)")

    def _w(p: str | None) -> str:
        """Convierte separadores a backslash para el .iss, o ruta dummy si None."""
        if not p:
            return str(BUILD_DIR / "__missing__")
        return str(p).replace("/", "\\")

    # Buscar ícono en los lugares habituales del proyecto
    icon_candidates = [
        SERVER_GUI_DIR / "src-tauri" / "icons" / "icon.ico",
        ROOT / "assets" / "icon.ico",
        ROOT / "icon.ico",
    ]
    icon_file = next((str(p) for p in icon_candidates if p.exists()), "")
    if not icon_file:
        warn("  Ícono no encontrado — el instalador usará el icono por defecto de Inno.")
        icon_file = str(BUILD_DIR / "__missing__.ico")   # skipifsourcedoesntexist lo omite

    # Intentar descargar Redis portable para bundlearlo
    redis_dir = _fetch_redis_portable()
    redis_dir_str = _w(str(redis_dir) if redis_dir else None)

    # Sustituciones para el template Inno
    subs = {
        "@@version@@":          version,
        "@@numeric_version@@":  numeric_version,
        "@@publisher@@":        PUBLISHER,
        "@@publisher_url@@":    PUBLISHER_URL,
        "@@daemon_bin@@":       _w(daemon_bin),
        "@@server_gui_bundle@@": _w(server_gui_bundle),
        "@@server_gui_exe@@":   server_gui_exe or "tsuki-server-gui.exe",
        "@@client_bundle@@":    _w(client_bundle),
        "@@client_exe@@":       client_exe or "tsuki-client.exe",
        "@@redis_dir@@":        redis_dir_str,
        "@@icon_file@@":        _w(icon_file),
        "@@release_dir@@":      _w(str(RELEASE_DIR)),
        "@@docker_ctx@@": _w(str(DOCKER_CTX_DIR)),
    }

    # Comentar la línea del bundle de client si no hay bundle
    iss = INNO_SCRIPT_SERVER
    if not client_bundle:
        iss = iss.replace(
            'Source: "@@client_bundle@@\\*"; DestDir: "{app}\\client"; \\\n'
            '        Components: client; \\\n'
            '        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist',
            '; client bundle no compilado en este sistema'
        )
    if not server_gui_bundle:
        iss = iss.replace(
            'Source: "@@server_gui_bundle@@\\*"; DestDir: "{app}\\server-gui"; \\\n'
            '        Components: server_gui; \\\n'
            '        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist',
            '; server-gui bundle no compilado en este sistema'
        )
    if not redis_dir:
        iss = iss.replace(
            'Source: "@@redis_dir@@\\*"; DestDir: "{app}\\redis"; \\\n'
            '        Components: redis; \\\n'
            '        Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist',
            '; Redis portable no descargado — se usará winget/choco en el equipo destino'
        )

    for k, v in subs.items():
        iss = iss.replace(k, v)

    iss_path = ROOT / "tsuki-workstation-setup.iss"
    iss_path.write_text(iss, encoding="utf-8")
    info(f"Script Inno Setup escrito → {iss_path.name}")

    # Informe de qué se incluye
    ok(f"  daemon:     {'incluido' if daemon_bin else 'FALTA (se omitirá)'}")
    ok(f"  server-gui: {'incluido' if server_gui_bundle else 'FALTA (se omitirá)'}")
    ok(f"  client:     {'incluido' if client_bundle else 'FALTA (se omitirá)'}")
    ok(f"  Redis:      {'bundleado' if redis_dir else 'no bundleado (winget/choco en destino)'}")

    # Buscar y ejecutar ISCC
    iscc = _find_iscc()
    if not iscc:
        warn("ISCC (Inno Setup) no encontrado.")
        warn("Instala Inno Setup desde: https://jrsoftware.org/isdl.php")
        warn("O usa winget:  winget install JRSoftware.InnoSetup")
        warn(f"Luego compila manualmente:")
        warn(f'  "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe" "{iss_path}"')
        return str(iss_path)

    info(f"ISCC → {iscc}")
    try:
        run([iscc, str(iss_path)])
        ok(f"Instalador creado → tsuki-workstation-Setup-{version}-windows-amd64.exe")
    except subprocess.CalledProcessError as e:
        warn(f"ISCC falló (exit={e.returncode}). Revisa el .iss generado.")
        warn(f"  {iss_path}")

    return str(iss_path)


# ─────────────────────────────────────────────────────────────────────────────
#  CLI PARSING
# ─────────────────────────────────────────────────────────────────────────────

def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python tools/build.py",
        description="tsuki Workstation Build System",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "command", nargs="?", default="build",
        # Sin choices: también se aceptan nombres de componente directamente,
        # p.ej. "python tools/build.py daemon ide" (ver lógica en main())
        help="Comando: build, release, clean, check "
             "— o nombre de componente directo (default: build)",
    )
    parser.add_argument(
        "components", nargs="*", metavar="COMPONENTE",
        help=f"Componentes: {', '.join(COMPONENTS)} o 'all' (default: all)",
    )
    parser.add_argument("--list",    action="store_true", help="Lista componentes y sale")
    parser.add_argument("--check",   action="store_true", help="Solo verifica dependencias")
    parser.add_argument("--dev",     action="store_true", help="Modo desarrollo (debug / watch)")
    parser.add_argument("--version", metavar="X.Y.Z",     help="Fuerza una versión específica")
    parser.add_argument("--channel", default="stable", choices=["stable", "testing"],
                        help="Canal de publicación (default: stable)")
    parser.add_argument("--notes",   default="",  metavar="TEXT", help="Notas de la release")
    parser.add_argument("--no-publish",  action="store_true", help="No crear GitHub Release")
    parser.add_argument("--no-deps-check", action="store_true",
                        help="Omite la verificación de herramientas")
    parser.add_argument("--deep",    action="store_true",
                        help="Limpieza profunda (también borra target/ de Rust y .next/)")
    parser.add_argument("--platform", metavar="PLAT",
                        help=f"Plataforma objetivo: {', '.join(GO_PLATFORMS)}")
    parser.add_argument("--quiet", "-q", action="store_true",
                        help="Suprime stdout/stderr de subprocesos (muestra solo en fallo)")
    parser.add_argument("--dry-run", action="store_true",
                        help="Imprime los comandos sin ejecutarlos")
    parser.add_argument("--parallel", "-j", type=int, default=1, metavar="N",
                        help="Jobs paralelos para cross-builds del daemon (default: 1)")
    parser.add_argument("--skip-installer", action="store_true",
                        help="Omite la generación del instalador nativo (release)")
    return parser

# ─────────────────────────────────────────────────────────────────────────────
#  MAIN
# ─────────────────────────────────────────────────────────────────────────────

def main() -> int:
    global _QUIET, _DRY_RUN
    parser = _build_arg_parser()
    args   = parser.parse_args()

    # ── Aplicar flags globales ────────────────────────────────────────────────
    _QUIET   = getattr(args, "quiet",   False)
    _DRY_RUN = getattr(args, "dry_run", False)

    # ── Soporte de componente directo como primer argumento ───────────────────
    # Permite: "python tools/build.py daemon ide"
    #          "python tools/build.py server-gui --dev"
    # Si el primer positional es un nombre de componente (no un comando real),
    # lo movemos al frente de la lista de componentes y usamos 'build'.
    _REAL_COMMANDS = {"build", "release", "clean", "check"}
    if args.command and args.command not in _REAL_COMMANDS:
        if args.command in COMPONENTS:
            args.components = [args.command] + list(args.components or [])
            args.command = "build"
        else:
            error(f"Comando u componente desconocido: '{args.command}'")
            error(f"Comandos:    {', '.join(sorted(_REAL_COMMANDS))}")
            error(f"Componentes: {', '.join(COMPONENTS)}")
            return 1

    # ── --list ────────────────────────────────────────────────────────────────
    if args.list:
        _print_header()
        header("Componentes disponibles")
        col_w = max(len(n) for n in BUILD_ORDER) + 2
        for name in BUILD_ORDER:
            req  = COMPONENT_REQUIRES.get(name, [])
            desc = COMPONENT_DESC[name]
            req_s = f"  {dim('← ' + ', '.join(req))}" if req else ""
            print(f"  {accent(name):<{col_w + 10}}  {white(desc)}{req_s}")
        blank()
        header("Plataformas Go  (daemon / ide-server)")
        for pk in GO_PLATFORMS:
            host_mark = f"  {green('← host')}" if pk == HOST_PLATFORM else ""
            print(f"  {cyan(pk)}{host_mark}")
        blank()
        header("Plataformas Tauri  (server-gui / client)")
        for pk, rt in TAURI_RUST_TARGETS.items():
            can  = _tauri_can_cross(pk)
            mark = green("disponible") if can else dim("cross-OS, omitido")
            print(f"  {cyan(pk):<28s}  {dim(rt):<45s}  {mark}")
        blank()
        header("Flags útiles")
        flags = [
            ("-q / --quiet",          "suprime stdout/stderr de subprocesos"),
            ("--dry-run",             "imprime comandos sin ejecutarlos"),
            ("-j N / --parallel N",   "cross-builds del daemon en paralelo"),
            ("--skip-installer",      "omite el instalador nativo en release"),
            ("--dev",                 "modo desarrollo (debug / watch)"),
            ("--deep",                "limpieza profunda"),
        ]
        for flag, desc in flags:
            print(f"  {accent(flag):<36s}  {dim(desc)}")
        blank()
        return 0

    # ── --check ──────────────────────────────────────────────────────────────
    if args.check or args.command == "check":
        comps = [c for c in args.components if c in COMPONENTS] or list(BUILD_ORDER)
        all_ok = check_dependencies(comps)
        return 0 if all_ok else 1

    # ── clean ─────────────────────────────────────────────────────────────────
    if args.command == "clean":
        cmd_clean(args.deep)
        return 0

    # ── release ───────────────────────────────────────────────────────────────
    if args.command == "release":
        cmd_release(args)
        return 0

    # ── build (default) ───────────────────────────────────────────────────────
    cmd_build(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())