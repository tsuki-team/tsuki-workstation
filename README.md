# tsuki Workstation

> Edición Pro de tsuki — IDE colaborativo centralizado con microVMs Firecracker.

## Módulos

| Directorio    | Descripción                                              |
|---------------|----------------------------------------------------------|
| `daemon/`     | `tsuki-server-daemon` — proceso Go (auth, VMs, API, WS) |
| `server-gui/` | App de escritorio Tauri+React para administrar el server |
| `client/`     | Cliente nativo Tauri (sidebar + webview al IDE)          |
| `ide/`        | IDE Next.js servido desde cada microVM                   |
| `shared/`     | Tipos TypeScript compartidos                             |
| `installer/`  | Instaladores para server y client                        |
| `docs/`       | Documentación                                            |

## Quickstart

```bash
# Daemon
cd daemon && go build ./cmd/tsuki-server-daemon

# Server GUI
cd server-gui && npm install && npm run tauri dev

# Client
cd client && npm install && npm run tauri dev

# IDE
cd ide && npm install && npm run dev
```
