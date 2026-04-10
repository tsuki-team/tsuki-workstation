# Plan de adaptación del IDE para modo web (tsuki Workstation)

> Basado en `docs/WORKSTATION_LLM.md` y el código actual de `ide/`. El IDE ya funciona como app Tauri de escritorio. Este plan describe cómo convertirlo en la capa de presentación web que vive dentro de cada microVM y sirve a navegadores y al cliente nativo.

---

## Contexto y premisa

El IDE **no se mueve al servidor como monolito**: ya está ahí. Cada microVM arranca `ide-server` (Go) que sirve el export estático de Next.js en el puerto 3000. Lo que hay que hacer es:

1. Eliminar toda dependencia de Tauri en el path web.
2. Añadir autenticación por token de sesión.
3. Mover toda la persistencia de `localStorage` al servidor.
4. Separar los preajustes de usuario (por-usuario, en servidor) de la configuración global del workspace.
5. Añadir soporte para modo mono-proyecto y multi-proyecto según `ProjectConfig.mode`.
6. Hacer independiente el estado de cada workstation (Code / Sandbox / Export) por usuario.
7. Añadir colaboración en tiempo real (Yjs + WebSocket E2E), presencia y chat.
8. Adaptar la UI al entorno browser (sin barra de título nativa, sin controles de ventana).

El archivo `ide/src/lib/web-adapter.ts` ya existe como shim parcial. Este plan lo completa.

---

## Fase 0 — Preparación y flags de entorno

**Objetivo:** distinguir en tiempo de build si el IDE compila para desktop (Tauri) o para web (servidor).

### 0.1 — Variable de entorno de build

```js
// ide/next.config.js
const isWeb = process.env.TSUKI_TARGET === 'web'
module.exports = {
  output: 'export',
  env: { TSUKI_TARGET: isWeb ? 'web' : 'desktop' },
}
```

En el Dockerfile, añadir `ENV TSUKI_TARGET=web` antes del `RUN npm run build` en el stage `ide-builder`.

### 0.2 — Shim de Tauri completo (`web-adapter.ts`)

Completar `ide/src/lib/web-adapter.ts` para que todas las llamadas a `@tauri-apps/*` tengan implementación web alternativa usando `fetch` e `ide-server`. El criterio de activación:

```ts
export const IS_WEB = (process.env.TSUKI_TARGET === 'web')
  || (typeof window !== 'undefined' && !('__TAURI__' in window))
```

---

## Fase 1 — Autenticación y sesión

**Objetivo:** el IDE no carga hasta que el usuario esté autenticado. La identidad del usuario es el ancla de todas las fases siguientes (preajustes, estado de workstation, colaboración).

### 1.1 — Pantalla de login

Crear `ide/src/components/screens/LoginScreen.tsx`:

- Campos: usuario, contraseña, código TOTP (si `totp_required`).
- `POST /api/auth/login` al daemon. Login exitoso → token en cookie `HttpOnly; Secure; SameSite=Strict`.
- El token se renueva con `POST /api/auth/refresh` antes de expirar (cada 8h).

### 1.2 — Guard de autenticación

En `ide/src/app/page.tsx`, en modo web, comprobar `GET /api/auth/me` antes de renderizar nada. `401` → redirigir a `/login`.

### 1.3 — Intercepción de sesión expirada

Envolver los `fetch` de `web-adapter.ts` en un interceptor que detecte `401` y muestre un modal de re-login sin perder el estado del editor (el Y.Doc sigue en memoria).

### 1.4 — Generación del par X25519

Al primer login en un nuevo navegador, generar el par de claves E2E:

```ts
const keyPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveKey'])
// Clave privada: exportar, cifrar con PBKDF2(password) + AES-256-GCM, guardar en
// sessionStorage cifrado (nunca en localStorage sin cifrar).
// Clave pública: PUT /api/auth/public-key
```

---

## Fase 2 — Persistencia en servidor (reemplazar localStorage)

**Objetivo:** el IDE actualmente guarda todo en `localStorage` del navegador (perfiles, settings, proyectos recientes, circuito del sandbox). En modo web eso es inútil: el usuario puede conectarse desde distintos navegadores. Todo debe vivir en el servidor.

### 2.1 — Capa de persistencia abstracta

Crear `ide/src/lib/storage.ts` con la misma interfaz pero con dos implementaciones:

```ts
interface IStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  del(key: string): Promise<void>
}

// Desktop: lee/escribe localStorage (comportamiento actual)
class LocalStorage implements IStorage { ... }

// Web: GET/PUT contra ide-server, con el token de sesión en la cabecera
class RemoteStorage implements IStorage { ... }

export const storage: IStorage = IS_WEB ? new RemoteStorage() : new LocalStorage()
```

Reemplazar todos los `localStorage.getItem` / `localStorage.setItem` del store por llamadas a `storage`.

### 2.2 — Endpoints en ide-server

```
GET  /internal/prefs/:key    → devuelve el valor guardado para el usuario autenticado
PUT  /internal/prefs/:key    → guarda el valor
DEL  /internal/prefs/:key    → borra el valor
```

`ide-server` almacena en `/workspace/.tsuki/users/<username>/prefs/<key>.json`. El espacio de claves es por-usuario, no compartido entre usuarios del mismo workspace.

### 2.3 — Qué se persiste dónde

| Dato | Desktop | Web |
|------|---------|-----|
| Preajustes de usuario (tema, iconos, fuente, atajos) | `localStorage` | `/internal/prefs/user-preset` |
| Workstation activo (Code/Sandbox/Export) | `useState` efímero | `/internal/prefs/workstation-state` |
| Proyectos recientes | `localStorage` | `/internal/prefs/recent-projects` |
| Circuito del sandbox | `localStorage` | `/internal/prefs/sandbox-circuit:<project>` |
| Y.Doc (documentos colaborativos) | — | `/internal/ydoc/:file` |
| Historial de chat | — | `/internal/chat/history` |
| Config global del workspace (board, lenguaje, modo) | Tauri FS | daemon vía Redis |

---

## Fase 3 — Preajustes dinámicos por usuario

**Objetivo:** cada usuario tiene sus propios ajustes visuales independientes. Los ajustes globales del workspace son compartidos y gestionados por el daemon.

### 3.1 — Separación de configuración

El store actual mezcla preferencias de usuario con configuración del workspace. En modo web se separan explícitamente en dos tipos:

**Preajustes de usuario** — por-usuario, persistidos en `/internal/prefs/user-preset`:

```ts
interface UserPreset {
  ideTheme:        string     // id de IDE_THEMES
  syntaxTheme:     string     // id de SYNTAX_THEMES
  iconPack:        string     // id de ICON_PACKS
  fontSize:        number
  fontRendering:   'auto' | 'crisp' | 'smooth' | 'subpixel'
  compactMode:     boolean
  language:        'en' | 'es'
  sidebarWidth:    number
  keyBindings:     Record<string, string>  // acción → atajo personalizado
  adaptiveSidebar: boolean
  // Colaboración
  cursorColor?:    string     // override del color derivado automáticamente
  showPresence:    boolean    // mostrar/ocultar cursores de otros usuarios
}
```

**Configuración global del workspace** — compartida, gestionada por el daemon vía Redis:

```ts
interface WorkspaceConfig {
  board:       string
  language:    ProjectLanguage
  mode:        ProjectMode   // 'single' | 'multi'
  packages:    string[]
  // Opciones de compilación
  cppStd?:     string
  optimize?:   string
  extraFlags?: string
}
```

### 3.2 — Carga de preajustes al iniciar sesión

Al autenticarse, antes de renderizar el IDE:

1. `GET /internal/prefs/user-preset` → aplicar tema, fuente, iconos inmediatamente.
2. Si no existe (primer login del usuario en este workspace), usar los defaults del store y persistir.
3. Cada `updateSetting` que afecte a `UserPreset` escribe en `/internal/prefs/user-preset` de forma debounced (300ms) para no saturar el servidor.

### 3.3 — Pantalla de Settings en modo web

Reorganizar `SettingsScreen.tsx` para modo web eliminando todas las pestañas de escritorio (`cli`, `updates`, `developer`, `export`, `experiments`) y estructurando en tres pestañas:

```
[ Apariencia ]  [ Editor ]  [ Colaboración ]
```

- **Apariencia**: tema IDE, tema de sintaxis, pack de iconos, fuente, tamaño, compact mode, idioma.
- **Editor**: atajos de teclado, autoguardado, opciones LSP, ancho de sidebar.
- **Colaboración**: color de cursor (override), visibilidad de cursores ajenos, notificaciones de presencia.

La configuración global del workspace (board, lenguaje, packages) se accede desde un botón `[⚙ Proyecto]` en el top bar, no desde Settings de usuario.

---

## Fase 4 — Modo mono-proyecto y multi-proyecto

**Objetivo:** el campo `project.mode` del workspace (`'single'` o `'multi'`, definido en el daemon) determina cómo el IDE presenta la gestión de proyectos.

### 4.1 — `mode = 'single'`

Un solo proyecto tsuki en el workspace. Comportamiento idéntico al IDE de escritorio:

- El explorador de archivos muestra directamente el árbol del único proyecto.
- El top bar muestra `nombre-workspace / archivo-activo` (sin selector de proyecto).
- Al conectarse, `ide-server` devuelve el proyecto cargado automáticamente vía `GET /internal/project`.
- No se pasa por `WelcomeScreen` ni `NewProjectModal` al entrar.

### 4.2 — `mode = 'multi'`

Múltiples proyectos tsuki en subdirectorios de `/workspace/`. El flujo cambia:

- Al conectarse, el IDE muestra `ProjectPickerScreen` (nuevo componente) en lugar del IDE directamente. Lista los proyectos existentes vía `GET /internal/projects` y permite crear uno nuevo.
- El top bar muestra un selector de proyecto: `[nombre-proyecto ▾]`. Al hacer clic se abre un menú para cambiar de proyecto o crear uno nuevo.
- Cambiar de proyecto llama a `loadFromDisk` del nuevo directorio y resetea las pestañas abiertas.

```
GET  /internal/projects          → lista de proyectos en /workspace/
POST /internal/projects          → crear nuevo directorio de proyecto
DEL  /internal/projects/:name    → borrar proyecto (requiere confirmación)
GET  /internal/project           → proyecto activo del usuario (guardado en prefs)
```

### 4.3 — Colaboración en modo multi

La colaboración (Yjs, cursores, chat) es por proyecto. El canal WebSocket incluye el nombre del proyecto:

```
wss://<host>/ws/collab?workspace_id=<id>&project=<nombre>&token=<token>
```

Dos usuarios en proyectos distintos del mismo workspace no comparten cursores ni chat.

### 4.4 — Adaptación de `NewProjectModal`

En modo web, `NewProjectModal` crea el proyecto en `/workspace/<nombre>/` vía `POST /internal/projects` en lugar de llamar a Tauri `fs`.

---

## Fase 5 — Workstations independientes por usuario

**Objetivo:** en el IDE de escritorio el workstation activo (Code / Sandbox / Export) es un estado local de ventana. En modo web, con múltiples usuarios conectados, cada usuario tiene su propio workstation activo de forma completamente independiente: uno puede estar en Sandbox mientras otro está en Code.

### 5.1 — Workstations siempre activos en modo web

En `IdeScreen.tsx`, los workstations en modo web están siempre habilitados sin necesidad de activar el flag de experimentos:

```ts
const workstationsEnabled = IS_WEB
  || (settings.experimentsEnabled && settings.expWorkstationsEnabled)
```

### 5.2 — Estado de workstation persistido por usuario

Al cambiar de workstation, guardar en los preajustes del usuario para restaurar al reconectar:

```ts
setWorkstation(ws)
storage.set('workstation-state', { active: ws, projectId: currentProjectId })

// Al cargar:
const saved = await storage.get('workstation-state')
if (saved?.projectId === currentProjectId) setWorkstation(saved.active)
```

### 5.3 — Indicadores en el CollabPanel

En la lista de usuarios del panel de colaboración, mostrar el workstation actual de cada uno:

```
● alice   [Code]    [Follow]
● bob     [Sandbox] [Follow]
● carol   [Code]    [Follow]
```

Este dato viaja como evento outer del WebSocket (no cifrado, es solo metadato de presencia):

```
user:workstation  { username, workstation: 'code' | 'sandbox' | 'export' }
```

### 5.4 — Follow User cross-workstation

Si un usuario sigue a otro con Follow User y el seguido cambia de workstation, el seguidor cambia automáticamente al mismo workstation antes de sincronizar el viewport.

---

## Fase 6 — WebSocket de colaboración y presencia

**Objetivo:** canal de comunicación en tiempo real entre todos los usuarios del workspace/proyecto.

### 6.1 — Conexión

```
wss://<host>/ws/collab?workspace_id=<id>&project=<nombre>&token=<token>
```

El daemon autentica el token, valida el acceso al workspace y enruta al canal `workspace_id:project`.

### 6.2 — Establecimiento de sesión E2E

Siguiendo el protocolo de la doc:

1. El daemon envía las claves públicas X25519 de los usuarios conectados al canal.
2. El cliente ejecuta ECDH con cada clave pública + HKDF para derivar la `workspace_session_key`.
3. Los mensajes de colaboración se cifran con AES-256-GCM antes de enviarse.

Todo en `ide/src/lib/crypto.ts` (ya existe, ampliar).

### 6.3 — `CollabSocket`

Crear `ide/src/lib/collabSocket.ts`:

```ts
class CollabSocket extends EventEmitter {
  // Presencia (outer, sin cifrar)
  onUserJoin(cb: (u: UserPresence) => void)
  onUserLeave(cb: (username: string) => void)
  onUserWorkstation(cb: (username: string, ws: Workstation) => void)
  // Upload relay (outer)
  onUploadLog(cb: (line: string) => void)
  onUploadDone(cb: (ok: boolean, error?: string) => void)
  // E2E
  sendE2E(type: string, payload: object): void
  onE2E(type: string, cb: (payload: object, sender: string) => void)
}
```

---

## Fase 7 — Edición colaborativa (Yjs)

**Objetivo:** múltiples usuarios editando el mismo archivo ven los cambios del otro en tiempo real sin conflictos.

### 7.1 — Dependencias

```bash
npm install yjs y-codemirror.next
```

### 7.2 — Provider con cifrado E2E

Crear `ide/src/lib/YjsCollabProvider.ts`. Los `doc:patch` de Yjs se cifran antes de enviarse:

```ts
ydoc.on('update', (update: Uint8Array) => {
  collabSocket.sendE2E('doc:patch', { file: currentFile, ops: Array.from(update) })
})
collabSocket.onE2E('doc:patch', ({ file, ops }) => {
  if (file === currentFile) Y.applyUpdate(ydoc, new Uint8Array(ops))
})
```

### 7.3 — Integración con CodeMirror

En `CodeEditor.tsx`, cuando `IS_WEB`, conectar `yCollab(ytext, awareness, { undoManager })` de `y-codemirror.next`. El awareness lleva la posición del cursor y se cifra E2E antes de enviarse.

### 7.4 — Persistencia del Y.Doc

```
GET  /internal/ydoc/:encodedFile    → estado del Y.Doc (base64)
POST /internal/ydoc/save            → { file, state: base64 }
```

Al abrir un archivo, el IDE recupera el estado persistido para inicializar el doc antes de conectar el provider. Se guarda cada 30s y en `user:leave`.

---

## Fase 8 — Cursores, presencia visual y Follow User

### 8.1 — Cursores remotos en CodeMirror

Decoraciones de CodeMirror para dibujar el cursor de cada usuario remoto con color único (hash del username → HSL) y etiqueta con su nombre.

```ts
collabSocket.onE2E('cursor:move', ({ file, line, col }, sender) => {
  if (file === currentFile) updateRemoteCursor(sender, line, col)
})
```

### 8.2 — Follow User

- `[Follow X]` → envía `follow:start { target_username }` vía E2E.
- El seguidor recibe `viewport { file, scroll }` y salta al mismo punto.
- Si el seguido cambia de workstation, el seguidor cambia también (Fase 5.4).
- El seguido puede emitir `follow:stop` para expulsar al seguidor.

---

## Fase 9 — Panel de colaboración (usuarios + chat)

### 9.1 — `CollabPanel`

Crear `ide/src/components/other/CollabPanel.tsx` — columna derecha del IDE en modo web:

```
+---------------------------+
| Usuarios (3)              |
| ● alice  [Code]  [Follow] |
| ● bob    [Sand]  [Follow] |
| ● carol  [Code]  [Follow] |
+---------------------------+
| Chat                      |
| alice: listo              |
| bob: revisa línea 42      |
| [Escribe un mensaje...]   |
+---------------------------+
```

### 9.2 — Mensajes de chat (E2E)

```ts
collabSocket.sendE2E('chat:message', { text, timestamp: Date.now() })
collabSocket.onE2E('chat:message', ({ text, timestamp }, sender) => {
  appendChatMessage(sender, text, timestamp)
})
```

Historial persistido vía `GET /internal/chat/history` y `POST /internal/chat/history`.

### 9.3 — Botón Users en el top bar

`[Users: N]` en la zona derecha del top bar abre/cierra el `CollabPanel`. El número `N` se actualiza con `user:join` / `user:leave` del WebSocket.

---

## Fase 10 — Upload de firmware

### 10.1 — Opción A: puerto serie del servidor

1. `GET /api/workspaces/:id/ports` → lista de puertos del servidor.
2. Usuario selecciona un puerto.
3. `POST /api/workspaces/:id/upload { port, board }`.
4. Salida de `tsuki-flash` llega al IDE por WebSocket como `upload:log` / `upload:done`.

### 10.2 — Opción B: Web Serial API (placa en el ordenador del usuario)

Solo si `'serial' in navigator` (Chrome / Edge).

1. Compilar en el microVM y descargar el `.hex`/`.bin` vía `GET /api/workspaces/:id/firmware`.
2. Verificar SHA-256 del binario en el cliente.
3. `avrdude` / `esptool` compilados a WebAssembly escriben el firmware.

El dropdown `[Upload ▾]` solo muestra la opción B si la Web Serial API está disponible.

---

## Fase 11 — Adaptación de la UI al entorno web

**Objetivo:** eliminar todos los artefactos de ventana de escritorio y adaptar el layout para el navegador.

### 11.1 — `AppChrome` modo web

En `AppChrome.tsx`, cuando `IS_WEB`:

- **Eliminar**: controles de ventana (minimize / maximize / close), `data-tauri-drag-region`, `WebkitAppRegion: drag`, botón de toggle de tema del top bar.
- **Añadir** en la zona derecha del top bar:
  - `[Users: N]` — abre/cierra el `CollabPanel`.
  - `[avatar]` — menú de usuario: ver perfil, ir a Settings, logout.
  - `[⚙]` — Settings de usuario (Apariencia, Editor, Colaboración).

Layout resultante del top bar web:

```
+------------------------------------------------------------------+
|  [=] tsuki  [nombre-proyecto ▾]  main.go  [Check] [Build]       |
|                                            [Flash] [Monitor]     |
|                                [Upload ▾] [Users: 3] [av] [⚙]  |
+------------------------------------------------------------------+
```

En modo `single`, `[nombre-proyecto ▾]` es solo texto sin menú desplegable. En modo `multi`, es el selector de proyecto activo.

### 11.2 — Flujo de entrada sin WelcomeScreen

En modo web no hay pantalla de bienvenida. El flujo es lineal:

```
/login
  → carga de preajustes de usuario
  → (single) IDE directo con proyecto cargado
  → (multi)  ProjectPickerScreen → IDE
```

`WelcomeScreen` y `SplashScreen` no se renderizan en el path web.

### 11.3 — Viewport dinámico

Usar `100dvh` (dynamic viewport height) en el contenedor raíz cuando `IS_WEB` para evitar el problema de las barras de navegador dinámicas en mobile/tablet:

```ts
// En ide/src/app/layout.tsx o en el contenedor raíz del IDE:
style={{ height: IS_WEB ? '100dvh' : '100vh' }}
```

### 11.4 — Responsive mínimo

El IDE no es una app mobile, pero debe funcionar en portátiles pequeños (≥ 1024px) y tablets en landscape (≥ 768px). Para anchos entre 768 y 1024px:

- Sidebar izquierda se colapsa automáticamente (`adaptiveSidebar` ya existe, activar por defecto en web).
- `CollabPanel` se convierte en un drawer deslizante desde la derecha en lugar de columna fija.
- `BottomPanel` reduce su altura mínima a 120px.

### 11.5 — Título de pestaña del navegador

```ts
// En CodeEditor.tsx, al cambiar el archivo activo:
document.title = `${activeFile} — ${workspaceName} · tsuki`
```

---

## Fase 12 — ide-server: endpoints nuevos

Todos los endpoints que `ide/ide-server/main.go` debe implementar:

| Método | Ruta | Descripción |
|--------|------|-------------|
| `GET` | `/internal/prefs/:key` | Preferencia de usuario por clave |
| `PUT` | `/internal/prefs/:key` | Guardar preferencia de usuario |
| `DEL` | `/internal/prefs/:key` | Borrar preferencia de usuario |
| `GET` | `/internal/projects` | Lista de proyectos (modo multi) |
| `POST` | `/internal/projects` | Crear proyecto (modo multi) |
| `DEL` | `/internal/projects/:name` | Borrar proyecto (modo multi) |
| `GET` | `/internal/project` | Proyecto activo del usuario (modo single o prefs) |
| `GET` | `/internal/ydoc/:file` | Estado del Y.Doc de un archivo |
| `POST` | `/internal/ydoc/save` | Persistir estado del Y.Doc |
| `GET` | `/internal/chat/history` | Historial de chat |
| `POST` | `/internal/chat/history` | Añadir mensaje al historial |
| `GET` | `/api/workspaces/:id/ports` | Puertos serie del servidor |
| `GET` | `/api/workspaces/:id/firmware` | Firmware compilado para Web Serial |

Los endpoints `/internal/*` son accesibles solo desde dentro del microVM. Los `/api/*` son accesibles desde el exterior, autenticados por el daemon.

---

## Orden de implementación recomendado

```
Fase 0  →  Fase 1  →  Fase 2  →  Fase 3  →  Fase 11
  (2h)       (1d)       (1d)       (4h)        (4h)
                  ↓
              Fase 4  →  Fase 5
               (4h)       (4h)
                  ↓
              Fase 6  →  Fase 7  →  Fase 8  →  Fase 9
               (1d)       (1d)       (4h)       (4h)
                                         ↓
                                    Fase 10  →  Fase 12
                                      (1d)        (4h)
```

**Total estimado: ~2 semanas de trabajo.**

El camino crítico es Fases 0 → 1 → 2 → 6: sin autenticación, persistencia remota y WebSocket, nada es funcional. Las Fases 3, 4 y 11 se pueden desarrollar en paralelo una vez que la Fase 2 esté lista. Las Fases 7–9 comparten el canal de la Fase 6 y se pueden paralelizar entre sí.

---

## Archivos clave a modificar o crear

| Archivo | Cambio |
|---------|--------|
| `ide/next.config.js` | Variable `TSUKI_TARGET` |
| `ide/src/lib/web-adapter.ts` | Shim completo de Tauri para web |
| `ide/src/lib/storage.ts` | **Nuevo** — capa abstracta local vs remota |
| `ide/src/lib/collabSocket.ts` | **Nuevo** — WebSocket + E2E |
| `ide/src/lib/YjsCollabProvider.ts` | **Nuevo** — Yjs con cifrado E2E |
| `ide/src/lib/crypto.ts` | Ampliar con X25519 + HKDF + AES-GCM |
| `ide/src/lib/store.ts` | Separar `UserPreset` / `WorkspaceConfig`; reemplazar `localStorage` por `storage` |
| `ide/src/components/screens/LoginScreen.tsx` | **Nuevo** |
| `ide/src/components/screens/ProjectPickerScreen.tsx` | **Nuevo** — selector para modo multi |
| `ide/src/components/screens/SettingsScreen.tsx` | Tres pestañas web (Apariencia, Editor, Colaboración) |
| `ide/src/components/screens/IdeScreen.tsx` | Workstations siempre activos en web; integrar CollabPanel |
| `ide/src/components/other/CollabPanel.tsx` | **Nuevo** — usuarios + workstation indicator + chat |
| `ide/src/components/other/CodeEditor.tsx` | Integrar Yjs + cursores remotos |
| `ide/src/components/shared/AppChrome.tsx` | Top bar web (sin controles de ventana, con Users + avatar + ⚙) |
| `ide/src/app/page.tsx` | Guard de autenticación + routing según modo single/multi |
| `ide/ide-server/main.go` | Todos los endpoints de la Fase 12 |
| `daemon/docker/workspace/Dockerfile` | `ENV TSUKI_TARGET=web` en stage `ide-builder` |