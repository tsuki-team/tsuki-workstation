//! tsuki-server-gui — Tauri backend
//!
//! Responsabilidades:
//!  - Gestión del proceso daemon (start / stop / health-check)
//!  - Control del servicio del sistema (systemd en Linux, SCM en Windows)
//!  - Diálogos nativos (abrir / guardar archivos, elegir directorios)
//!  - Operaciones de filesystem que el webview no puede hacer (leer rutas, etc.)
//!  - Abrir URLs en el navegador del sistema
//!  - Información de plataforma y versión
//!
//! El frontend habla con el daemon directamente vía HTTP REST.
//! Los comandos Tauri solo cubren lo que el webview no puede hacer por sí solo.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs,
    net::TcpStream,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Mutex,
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

// ── Estado global del daemon (cuando se inicia como subprocess) ───────────────

/// PID del proceso daemon lanzado directamente (no como servicio de sistema).
struct DaemonPid(Mutex<Option<u32>>);

// ── Tipos compartidos ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStatus {
    /// El daemon responde en el puerto configurado.
    pub reachable: bool,
    /// Estado del servicio de sistema (systemd / SCM).
    /// Puede ser "active", "inactive", "failed", "unknown", "not-installed".
    pub system_service: String,
    /// true si el daemon fue lanzado como subprocess por esta GUI.
    pub subprocess_running: bool,
    /// PID del subprocess (si aplica).
    pub subprocess_pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformInfo {
    /// "linux" | "windows" | "macos"
    pub os: &'static str,
    /// Hostname de la máquina.
    pub hostname: String,
    /// Versión de la app GUI.
    pub app_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileFilter {
    pub name:       String,
    pub extensions: Vec<String>,
}

// ── Utilidades internas ───────────────────────────────────────────────────────

fn tcp_reachable(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().unwrap(),
        Duration::from_millis(800),
    )
    .is_ok()
}

fn shell_run(program: &str, args: &[&str]) -> (bool, String, String) {
    let mut cmd = Command::new(program);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match cmd.output() {
        Ok(o) => (
            o.status.success(),
            String::from_utf8_lossy(&o.stdout).trim().to_string(),
            String::from_utf8_lossy(&o.stderr).trim().to_string(),
        ),
        Err(e) => (false, String::new(), e.to_string()),
    }
}

// ── Comandos: health / daemon ─────────────────────────────────────────────────

/// Comprueba si el daemon está escuchando en el puerto dado.
#[tauri::command]
fn check_daemon(port: u16) -> bool {
    tcp_reachable(port)
}

/// Devuelve el estado completo del daemon: alcanzabilidad, servicio del sistema
/// y subprocess lanzado por esta GUI.
#[tauri::command]
fn get_service_status(port: u16, pid_state: State<DaemonPid>) -> ServiceStatus {
    let reachable = tcp_reachable(port);

    let system_service: String = {
        #[cfg(target_os = "linux")]
        {
            let (_, stdout, _) = shell_run("systemctl", &["is-active", "tsuki-server"]);
            stdout
        }
        #[cfg(target_os = "windows")]
        {
            let (ok, stdout, _) = shell_run("sc", &["query", "tsuki-server-daemon"]);
            if ok {
                if stdout.contains("RUNNING") { "active".into() } else { "inactive".into() }
            } else {
                "not-installed".into()
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        { "unknown".into() }
    };

    let guard = pid_state.0.lock().unwrap();
    let subprocess_pid = *guard;
    let subprocess_running = subprocess_pid
        .map(|pid| {
            #[cfg(unix)]
            { shell_run("kill", &["-0", &pid.to_string()]).0 }
            #[cfg(windows)]
            {
                let (ok, stdout, _) = shell_run(
                    "tasklist",
                    &["/FI", &format!("PID eq {pid}"), "/NH"],
                );
                ok && stdout.contains(&pid.to_string())
            }
            #[cfg(not(any(unix, windows)))]
            { false }
        })
        .unwrap_or(false);

    ServiceStatus { reachable, system_service, subprocess_running, subprocess_pid }
}

/// Devuelve la ruta del archivo de log del daemon subprocess.
/// En Windows usa LOCALAPPDATA (escribible sin admin) en vez de ProgramData.
fn daemon_log_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var("LOCALAPPDATA")
            .or_else(|_| std::env::var("ProgramData"))
            .unwrap_or_else(|_| r"C:\ProgramData".into());
        PathBuf::from(base).join("tsuki").join("daemon.log")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("/var/log/tsuki/daemon.log")
    }
}

/// Busca el PID del proceso que tiene `port` en LISTEN y lo mata.
/// Devuelve Ok(true) si encontró y mató algo, Ok(false) si no había nadie,
/// Err si encontró un PID pero no pudo matarlo.
fn kill_port_owner(port: u16) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        // netstat -ano muestra líneas como:
        //   TCP    0.0.0.0:7780    0.0.0.0:0    LISTENING    1234
        let (_, stdout, _) = shell_run("netstat", &["-ano"]);
        let target = format!(":{port}");
        for line in stdout.lines() {
            let cols: Vec<&str> = line.split_whitespace().collect();
            // cols: [proto, local, foreign, state, pid]
            if cols.len() < 5 { continue; }
            if !cols[1].ends_with(&target) { continue; }
            if cols[3] != "LISTENING" { continue; }
            let pid = cols[4];
            let (ok, _, err) = shell_run("taskkill", &["/PID", pid, "/F"]);
            if ok {
                return Ok(true);
            } else {
                return Err(format!("taskkill /PID {pid} falló: {err}"));
            }
        }
        Ok(false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        // ss o lsof para obtener el PID
        let (ok, stdout, _) = shell_run("ss", &["-tlnp", &format!("sport = :{port}")]);
        if ok {
            // Formato: LISTEN 0 128 0.0.0.0:7780 ... users:(("daemon",pid=1234,...))
            if let Some(pid_str) = stdout
                .split("pid=")
                .nth(1)
                .and_then(|s| s.split([',', ')']).next())
            {
                let (kill_ok, _, err) = shell_run("kill", &["-TERM", pid_str.trim()]);
                if kill_ok { return Ok(true); }
                else { return Err(format!("kill {pid_str} falló: {err}")); }
            }
        }
        Ok(false)
    }
}

/// Lanza el daemon como subprocess (útil en desarrollo o si no hay servicio de sistema).
///
/// Flujo:
///   1. Si el daemon ya responde en el puerto → devuelve 0 (nada que hacer).
///   2. Si el puerto está ocupado pero no responde (proceso zombie / instancia
///      anterior colgada) → mata ese proceso y espera 500 ms.
///   3. Lanza el nuevo proceso redirigiendo stdout/stderr al log de diagnóstico.
#[tauri::command]
fn start_daemon(bin_path: String, port: Option<u16>, pid_state: State<DaemonPid>) -> Result<u32, String> {
    let port = port.unwrap_or(7780);

    // Guardia: si ya responde, no lanzamos otro.
    if tcp_reachable(port) {
        return Ok(0);
    }

    // El puerto puede estar ocupado por una instancia anterior que no responde
    // (colgada, zombificada, o en medio de un shutdown). La matamos antes de
    // intentar el bind para evitar "Only one usage of each socket address".
    match kill_port_owner(port) {
        Ok(true) => {
            // Dar tiempo al SO para liberar el socket.
            std::thread::sleep(Duration::from_millis(600));
        }
        Ok(false) => {}
        Err(e) => {
            // No bloqueamos el arranque, pero lo anotamos en el resultado.
            eprintln!("[GUI] Aviso: kill_port_owner: {e}");
        }
    }

    let path = PathBuf::from(&bin_path);
    if !path.exists() {
        return Err(format!("Binario no encontrado: {bin_path}"));
    }

    // Redirigir stdout/stderr del subprocess al archivo de log para que todos
    // los mensajes de arranque queden capturados incluso si el daemon peta
    // antes de abrir su propio archivo de log.
    // Si no hay permisos para crear el log (p. ej. Access denied en ProgramData),
    // el daemon se lanza igualmente — simplemente sus logs van a /dev/null en vez
    // de perderse con un error que impide el arranque.
    let log_path = daemon_log_path();
    if let Some(dir) = log_path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let (stdout_stdio, stderr_stdio) = match fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        Ok(f) => match f.try_clone() {
            Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
            Err(e) => {
                eprintln!("[GUI] Aviso: no se pudo clonar el handle del log: {e}; usando null");
                (Stdio::null(), Stdio::null())
            }
        },
        Err(e) => {
            eprintln!("[GUI] Aviso: no se pudo abrir log del daemon en {}: {e}; usando null", log_path.display());
            (Stdio::null(), Stdio::null())
        }
    };

    let mut daemon_cmd = Command::new(&path);
    daemon_cmd.stdout(stdout_stdio).stderr(stderr_stdio);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        daemon_cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let child = daemon_cmd
        .spawn()
        .map_err(|e| format!("Error al lanzar el daemon: {e}"))?;
    let pid = child.id();
    *pid_state.0.lock().unwrap() = Some(pid);
    Ok(pid)
}

/// Detiene el subprocess del daemon lanzado por esta GUI.
#[tauri::command]
fn stop_daemon(pid_state: State<DaemonPid>) -> Result<(), String> {
    let mut guard = pid_state.0.lock().unwrap();
    if let Some(pid) = *guard {
        #[cfg(unix)]
        { shell_run("kill", &["-SIGTERM", &pid.to_string()]); }
        #[cfg(windows)]
        { shell_run("taskkill", &["/PID", &pid.to_string(), "/F"]); }
        *guard = None;
        Ok(())
    } else {
        Err("No hay subprocess activo iniciado por esta GUI".into())
    }
}

/// Reinicia el servicio del sistema (systemd / SCM).
#[tauri::command]
fn restart_system_service() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let (ok, _, err) = shell_run("systemctl", &["restart", "tsuki-server"]);
        if ok { Ok(()) } else { Err(err) }
    }
    #[cfg(target_os = "windows")]
    {
        shell_run("net", &["stop", "tsuki-server-daemon"]);
        let (ok, _, err) = shell_run("net", &["start", "tsuki-server-daemon"]);
        if ok { Ok(()) } else { Err(err) }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    { Err("Reinicio de servicio no soportado en esta plataforma".into()) }
}

/// Habilita el servicio del sistema para arrancar automáticamente con el sistema.
#[tauri::command]
fn enable_system_service() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let (ok, _, err) = shell_run("systemctl", &["enable", "--now", "tsuki-server"]);
        if ok { Ok(()) } else { Err(err) }
    }
    #[cfg(not(target_os = "linux"))]
    { Err("Solo disponible en Linux (systemd)".into()) }
}

// ── Comandos: información de plataforma ──────────────────────────────────────

#[tauri::command]
fn get_platform_info(app: AppHandle) -> PlatformInfo {
    PlatformInfo {
        os: {
            #[cfg(target_os = "linux")]   { "linux"   }
            #[cfg(target_os = "windows")] { "windows" }
            #[cfg(target_os = "macos")]   { "macos"   }
            #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
            { "unknown" }
        },
        hostname: hostname::get()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string(),
        app_version: app.package_info().version.to_string(),
    }
}

// ── Comandos: browser ─────────────────────────────────────────────────────────

/// Abre una URL en el navegador por defecto del sistema operativo.
#[tauri::command]
fn open_in_browser(url: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    { Command::new("xdg-open").arg(&url).spawn().map_err(|e| e.to_string())?; }
    #[cfg(target_os = "macos")]
    { Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?; }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/c", "start", "", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── Comandos: diálogos nativos de archivos ────────────────────────────────────

/// Abre un diálogo nativo "Abrir archivo".
/// Devuelve la ruta elegida o None si el usuario canceló.
#[tauri::command]
async fn pick_file(
    app: AppHandle,
    title: String,
    filters: Vec<FileFilter>,
) -> Option<String> {
    let mut builder = app.dialog().file().set_title(&title);
    for f in &filters {
        let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        builder = builder.add_filter(&f.name, &exts);
    }
    builder
        .blocking_pick_file()
        .map(|p| p.to_string())
}

/// Abre un diálogo nativo "Seleccionar carpeta".
/// Devuelve la ruta elegida o None si el usuario canceló.
#[tauri::command]
async fn pick_directory(app: AppHandle, title: String) -> Option<String> {
    app.dialog()
        .file()
        .set_title(&title)
        .blocking_pick_folder()
        .map(|p| p.to_string())
}

/// Lee un archivo de disco y lo devuelve como Base64.
/// Útil para importar archivos .lic o certificados SSL desde el frontend.
#[tauri::command]
fn read_file_as_base64(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path)
        .map_err(|e| format!("Error leyendo {path}: {e}"))?;
    Ok(B64.encode(&bytes))
}

/// Lee un archivo de texto de disco.
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path)
        .map_err(|e| format!("Error leyendo {path}: {e}"))
}

/// Abre un diálogo "Guardar archivo" nativo y escribe el contenido en la ruta elegida.
/// Devuelve la ruta donde se guardó, o None si el usuario canceló.
#[tauri::command]
async fn save_text_file(
    app: AppHandle,
    content: String,
    default_name: String,
    filters: Vec<FileFilter>,
) -> Result<Option<String>, String> {
    let mut builder = app
        .dialog()
        .file()
        .set_title("Guardar archivo")
        .set_file_name(&default_name);
    for f in &filters {
        let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        builder = builder.add_filter(&f.name, &exts);
    }

    let chosen = builder.blocking_save_file();
    if let Some(path) = chosen {
        let path_str = path.to_string();
        std::fs::write(&path_str, content)
            .map_err(|e| format!("Error escribiendo {path_str}: {e}"))?;
        Ok(Some(path_str))
    } else {
        Ok(None)
    }
}

/// Comprueba si un path existe en el filesystem.
#[tauri::command]
fn path_exists(path: String) -> bool {
    PathBuf::from(&path).exists()
}

// ── Comandos: rutas de configuración ─────────────────────────────────────────

/// Directorio de datos de la app (logs, configuración local, etc.).
#[tauri::command]
fn get_app_data_dir(app: AppHandle) -> Result<String, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

/// Ruta por defecto de la clave maestra del servidor.
#[tauri::command]
fn get_default_server_key_path() -> &'static str {
    #[cfg(target_os = "windows")] { r"C:\ProgramData\tsuki\server.key" }
    #[cfg(not(target_os = "windows"))] { "/etc/tsuki/server.key" }
}

/// Ruta por defecto del binario del daemon.
/// En debug: el binario del monorepo tiene prioridad sobre el instalado,
/// de modo que `go build` en daemon/ se recoge automáticamente sin admin.
/// En release: el binario instalado tiene prioridad (comportamiento normal).
#[tauri::command]
fn get_default_daemon_path() -> String {
    #[cfg(target_os = "windows")]
    {
        let installed = r"C:\Program Files\tsuki-workstation\bin\tsuki-server-daemon.exe";

        // En builds de desarrollo preferimos el binario del monorepo para
        // que `go build` se recoja sin necesitar copiar a Program Files.
        #[cfg(debug_assertions)]
        if let Ok(exe) = std::env::current_exe() {
            if let Some(root) = exe
                .ancestors()
                .find(|p| p.join("daemon").join("go.mod").exists())
            {
                let dev_bin = root.join("daemon").join("tsuki-server-daemon.exe");
                if dev_bin.exists() {
                    return dev_bin.to_string_lossy().to_string();
                }
            }
        }

        if std::path::Path::new(installed).exists() {
            return installed.to_string();
        }
        // Fallback dev en release: buscar en el monorepo igualmente
        if let Ok(exe) = std::env::current_exe() {
            if let Some(root) = exe
                .ancestors()
                .find(|p| p.join("daemon").join("go.mod").exists())
            {
                let dev_bin = root.join("daemon").join("tsuki-server-daemon.exe");
                if dev_bin.exists() {
                    return dev_bin.to_string_lossy().to_string();
                }
            }
        }
        installed.to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let installed = "/usr/local/bin/tsuki-server-daemon";
        if std::path::Path::new(installed).exists() {
            return installed.to_string();
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(root) = exe
                .ancestors()
                .find(|p| p.join("daemon").join("go.mod").exists())
            {
                let dev_bin = root.join("daemon").join("tsuki-server-daemon");
                if dev_bin.exists() {
                    return dev_bin.to_string_lossy().to_string();
                }
            }
        }
        installed.to_string()
    }
}

// ── Comandos: ventana ─────────────────────────────────────────────────────────

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.minimize(); }
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_maximized().unwrap_or(false) { let _ = w.unmaximize(); }
        else { let _ = w.maximize(); }
    }
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.close(); }
}

// ── Diagnóstico ───────────────────────────────────────────────────────────────

/// Devuelve la ruta del archivo de log del daemon para que el frontend pueda
/// mostrársela al usuario.
#[tauri::command]
fn get_daemon_log_path() -> String {
    daemon_log_path().to_string_lossy().to_string()
}

/// Lee las últimas `lines` líneas del log del daemon. Útil para mostrar
/// el estado en la GUI sin abrir un editor externo.
#[tauri::command]
fn read_daemon_log_tail(lines: Option<usize>) -> String {
    let n = lines.unwrap_or(100);
    let path = daemon_log_path();
    match fs::read_to_string(&path) {
        Ok(content) => {
            let all: Vec<&str> = content.lines().collect();
            let start = all.len().saturating_sub(n);
            all[start..].join("\n")
        }
        Err(e) => format!("[GUI] No se pudo leer {}: {e}", path.display()),
    }
}

// ── Entry point ───────────────────────────────────────────────────────────────

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .manage(DaemonPid(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            // Daemon / servicio del sistema
            check_daemon,
            get_service_status,
            start_daemon,
            stop_daemon,
            restart_system_service,
            enable_system_service,
            // Plataforma
            get_platform_info,
            // Navegador
            open_in_browser,
            // Diálogos y filesystem
            pick_file,
            pick_directory,
            read_file_as_base64,
            read_text_file,
            save_text_file,
            path_exists,
            // Rutas de configuración
            get_app_data_dir,
            get_default_server_key_path,
            get_default_daemon_path,
            // Diagnóstico
            get_daemon_log_path,
            read_daemon_log_tail,
            // Controles de ventana (para chrome personalizado)
            window_minimize,
            window_toggle_maximize,
            window_close,
        ])
        .run(tauri::generate_context!())
        .expect("error arrancando tsuki-server GUI");
}