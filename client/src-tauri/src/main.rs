#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! tsuki-client — Tauri v2 backend
//!
//! El cliente usa localStorage para persistencia y fetch() para comunicarse
//! con los daemons remotos. Los comandos Tauri solo cubren lo que el webview
//! no puede hacer por sí solo (acceso al keychain, información del sistema).
//!
//! El trabajo de guardar/cargar workspaces y escanear la red se hace
//! directamente en el frontend (JS) mediante Web Crypto y fetch.

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            app_version,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar tsuki-client");
}

/// Devuelve la versión del bundle al frontend.
#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
