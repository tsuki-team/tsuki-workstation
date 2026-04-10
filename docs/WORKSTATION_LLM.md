# tsuki Workstation — LLM Reference

> Léelo junto a `docs/LLM.md` del proyecto tsuki base antes de trabajar en este proyecto. La premisa fundamental: el IDE **vive en el servidor dentro de un microVM**, el cliente y el navegador son únicamente ventanas hacia él. El servidor se controla mediante una **aplicación GUI de escritorio**, no un CLI ni un panel web.

---

## ¿Qué es tsuki Workstation?

tsuki Workstation es la edición Pro de tsuki, orientada a desarrollo colaborativo y centralizado. Sustituye el IDE de escritorio local (Tauri + Next.js) por un **servidor GUI** (`tsuki-server`) que:

- Hostea proyectos tsuki de forma aislada mediante **microVMs Firecracker**
- Sirve el IDE como aplicación web accesible desde navegador o cliente nativo
- Gestiona usuarios, grupos, licencias y workspaces de forma centralizada
- Habilita colaboración en tiempo real con cifrado de extremo a extremo
- Se administra mediante una **aplicación GUI de escritorio** instalada en el servidor

El stack de tsuki base (`tsuki-core`, `tsuki-flash`, `tsuki-cli`) se reutiliza íntegramente dentro de cada workspace.

---

## Stack tecnológico

| Capa | Tecnología | Notas |
|---|---|---|
| Servidor GUI | **Tauri + React** | App de escritorio instalada en el servidor para administrarlo |
| Backend del servidor | **Go** | Proceso de background (`tsuki-server-daemon`); binario único |
| Base de datos | **Redis** | Usuarios, sesiones, configuración, metadatos. Datos cifrados en reposo |
| Virtualización | **Firecracker** (microVMs) | Un microVM por workspace; aislamiento total |
| IDE en servidor | **Next.js** (reutilizado de `ide/`) | Servido desde dentro del microVM; el cliente solo renderiza |
| Cliente nativo | **Tauri** ligero | Solo una webview hacia el IDE del servidor |
| Web access | Navegador estándar | Acceso directo vía URL al IDE servido |
| Colaboración real-time | **WebSockets sobre TLS 1.3** | Eventos cifrados E2E |
| Sincronización de documentos | **Yjs (CRDT)** | Edición colaborativa; integración nativa con CodeMirror/Monaco |
| Activación / licencias | Sistema propio | Requerido en el servidor; cliente sin licencia |

---

## Arquitectura general

```
+------------------------------------------------------------------+
|                        MAQUINA SERVIDOR                          |
|                                                                  |
|  +----------------------------------+                            |
|  |  tsuki-server GUI (Tauri+React)  |  <- app de escritorio      |
|  |  Panel de admin visual           |     instalada en el server |
|  +---------------+------------------+                            |
|                  | IPC                                           |
|  +---------------v------------------+                            |
|  |  tsuki-server-daemon (Go)        |                            |
|  |  Auth / Users / License          |                            |
|  |  Workspace Manager / Redis       |                            |
|  +---------------+------------------+                            |
|       Firecracker API |                                          |
|    +------------------+------------------+                       |
|    v                  v                  v                       |
|  +----------+   +----------+   +----------+                     |
|  |microVM A |   |microVM B |   |microVM C |                     |
|  |tsuki-core|   |tsuki-core|   |tsuki-core|                     |
|  |tsuki-flas|   |tsuki-flas|   |tsuki-flas|                     |
|  |IDE(Next) |   |IDE(Next) |   |IDE(Next) |                     |
|  +----------+   +----------+   +----------+                     |
|        172.16.x.x (red interna, sin internet por defecto)        |
+------------------------------------------------------------------+
         ^  TLS 1.3 + E2E         ^  TLS 1.3 + E2E
         |                        |
  +------+------+         +-------+------+
  | tsuki-client|         |  Navegador   |
  |  (Tauri)    |         |  (Chrome /   |
  |  sidebar +  |         |   Firefox)   |
  |  webview    |         +--------------+
  +-------------+
```

---

## Interfaz de usuario — diseno y layouts

Esta seccion define los layouts de las tres superficies de UI. Mantener la estetica del IDE tsuki original (paleta, tipografia, sistema de iconos).

### 1. tsuki-server GUI — App de administracion (Tauri + React)

La app de servidor es una aplicacion de escritorio GUI instalada en la maquina servidor. **No es un CLI ni un panel web.** El administrador la usa para controlar todo.

#### Layout principal — Grid de workspaces

```
+----------------------------------------------------------+
|  . . .   tsuki Workstation Server            [-][o][x]  |
+----------------------------------------------------------+
|  [avatar]  Admin          [bell] [Settings]  [License]  |
+----------+-----------------------------------------------+
|          |  Workspaces                       [+ New]    |
|  Nav     | +----------+ +----------+ +----------+       |
|  ---     | | card     | | card     | | card     |       |
|  [WS]    | | fw-teamA | | fw-teamB | | personal |       |
|  [Users] | | 3/5 usr  | | 1/5 usr  | | 0/5 usr  |       |
|  [Lic]   | | running  | | running  | | stopped  |       |
|  [Stats] | +----------+ +----------+ +----------+       |
|  [Conf]  | +----------+ +----------+                    |
|          | | card     | | + New    |                    |
|          | | sensors  | | workspace|                    |
|          | | 0/5 usr  | |          |                    |
|          | | suspended| |          |                    |
|          | +----------+ +----------+                    |
+----------+-----------------------------------------------+
```

**Workspace card** — unidad visual del grid:
- Nombre del workspace
- Indicador de usuarios activos (`X/5`)
- Estado del microVM: `running` | `suspended` | `stopped`
- Click -> abre panel de detalle del workspace (panel lateral o modal)
- Menu contextual (...): Start / Stop / Suspend / Edit / Delete

#### Panel de detalle de workspace

```
+------------------------------------+
| firmware-teamA                [x]  |
| --------------------------------   |
| Estado:    Running                 |
| Usuarios activos: 3 / 5            |
| CPU: 34%  RAM: 210MB / 512MB       |
|                                    |
| Usuarios con acceso:               |
|  [alice] [bob] [carol]             |
|                                    |
| Acceso:   Web  Client              |
| Modo:     Multi-proyecto           |
| Board:    Arduino Uno              |
|                                    |
| [Start] [Suspend] [Stop]           |
| [Edit config] [Delete]             |
+------------------------------------+
```

#### Setup wizard (primera ejecucion)

Pantalla fullscreen, pasos numerados, misma estetica que el IDE:

```
Paso 1/4 — Crear usuario admin
Paso 2/4 — Configurar servidor (puerto, HTTPS, Redis, Firecracker)
Paso 3/4 — Activar licencia
Paso 4/4 — (Opcional) Crear primer workspace
```

---

### 2. tsuki-client — Cliente nativo (Tauri)

El cliente es una app de escritorio ligera. **Solo es una ventana.** Contiene una sidebar izquierda con la lista de workspaces guardados y una webview principal que carga el IDE del workspace seleccionado.

```
+-------------------------------------------------------------+
|  . . .   tsuki client                          [-][o][x]   |
+--------------+----------------------------------------------+
|  Workspaces  |                                              |
|  ----------  |                                              |
|  +----------+|                                              |
|  |fw-teamA  ||                                              |
|  |● alice   ||     [ webview -> IDE del workspace ]         |
|  +----------+|                                              |
|  +----------+|                                              |
|  |fw-teamB  ||                                              |
|  |○ offline ||                                              |
|  +----------+|                                              |
|  +----------+|                                              |
|  |personal  ||                                              |
|  |○ offline ||                                              |
|  +----------+|                                              |
|              |                                              |
|  [+ Add]     |                                              |
|  [Scan net]  |                                              |
|  ----------  |                                              |
|  [Settings]  |                                              |
+--------------+----------------------------------------------+
```

**Workspace item en sidebar:**
- Nombre del workspace
- Estado: `● conectado` | `○ offline` | `! error`
- Usuario activo (si hay sesion guardada)
- Click -> conectar/cambiar al workspace en la webview

**Acciones sidebar:**
- `[+ Add]` -> modal: URL del servidor + workspace + usuario + contrasena
- `[Scan net]` -> escaneo de red mDNS (ver seccion Conexion)
- `[Settings]` -> configuracion local del cliente: tema, iconos, atajos, credenciales guardadas

---

### 3. IDE del workspace (Next.js, servido desde el microVM)

El IDE vive en el servidor. El cliente y el navegador solo lo renderizan. Reutiliza la base de `ide/` del proyecto tsuki con adaptaciones para modo servidor y colaboracion.

```
+------------------------------------------------------------------+
|  [=] tsuki  fw-teamA / main.go   [Build] [Upload v] [Users: 3]  |  <- top bar
+-----------+--------------------------------------------+---------+
|           |                                            |         |
|  File     |                                            |  Chat / |
|  Explorer |      EDITOR (CodeMirror/Monaco)             |  Users  |
|           |                                            |  -----  |
|  src/     |  func setup() {                            |  alice  |
|  +main.go |    arduino.Serial.begin(9600)               |  bob    |
|  build/   |  }  <- cursor alice                        |  carol  |
|           |                                            |         |
|           |  func loop() {                             | [Follow]|
|           |    ...                                     |  -----  |
|           |  }                                         |  Chat   |
|           |                                            | alice:ok|
|           |                                            | [msg..] |
+-----------+--------------------------------------------+---------+
|  Terminal / Serial output / Build log                            |
+------------------------------------------------------------------+
```

#### Top bar del IDE

- **Logo + nombre de workspace / archivo activo**
- `[Build]` — compila el proyecto
- `[Upload v]` — dropdown con las opciones A/B/C de subida (visibles segun contexto)
- `[Users: N]` — indicador de usuarios conectados; click -> abre/cierra panel Chat/Users
- `[Gear]` — configuracion del proyecto (board, language, packages, opciones de compilacion)

#### Panel Chat / Users (columna derecha)

- Lista de usuarios conectados con avatar, nombre y color de cursor
- Boton `[Follow X]` para activar follow-user
- Chat de texto en tiempo real (cifrado E2E)

#### Configuraciones accesibles desde el IDE (solo de proyecto)

```
- Nombre del proyecto
- Board (placa)
- Lenguaje (go | python | cpp | ino)
- Paquetes tsukilib instalados
- Opciones de compilacion (cpp_std, optimize, extra_flags, source_map)
```

Las configuraciones **de cliente** (tema, iconos, atajos) solo se cambian en la app cliente, nunca desde el IDE.

---

## Flujo de primera instalacion (tsuki-server)

### 1. Instalacion

El usuario ejecuta el **installer grafico** (`.exe` en Windows, `.deb`/`.rpm`/`.AppImage` en Linux):

- Instala Redis si no esta presente
- Descarga e instala Firecracker
- Instala el daemon `tsuki-server-daemon` como servicio del sistema (systemd / Windows Service)
- Instala la app GUI `tsuki-server` en el escritorio
- Al terminar, lanza la GUI automaticamente -> wizard de primera configuracion

### 2. Setup wizard

La GUI detecta que no hay estado en Redis y lanza el wizard en pantalla completa.

#### Paso 1 — Usuario Admin

```
Nombre de usuario : admin
Contrasena        : ************  (minimo 12 caracteres, 1 mayuscula, 1 numero, 1 simbolo)
Confirmar         : ************
Email             : admin@empresa.com
Foto de perfil    : [Seleccionar archivo] o [Skip]
```

El usuario `admin` es el superusuario. No puede eliminarse.

#### Paso 2 — Configuracion del servidor

```yaml
puerto_http:        7780
habilitar_https:    true
certificado_ssl:    /path/to/cert.pem   # o [Generar self-signed]
clave_ssl:          /path/to/key.pem
redis_url:          redis://localhost:6379
redis_password:     ************
firecracker_bin:    /usr/bin/firecracker
workspace_base_dir: /var/tsuki/workspaces/
suspension_timeout: 300   # segundos de inactividad antes de suspender VM
```

#### Paso 3 — Activacion de licencia

```
Clave de licencia: TSUKI-XXXX-XXXX-XXXX-XXXX
[Activar en linea]   [Activar con archivo .lic (offline)]
```

Sin licencia -> modo trial (1 workspace, 2 simultaneos, 10 registrados).

#### Paso 4 — Primer workspace (opcional)

El wizard ofrece crear el primer workspace. Puede saltarse y hacerlo despues.

---

## Sistema de usuarios

### Modelo de datos (Redis — campos sensibles cifrados con AES-256-GCM)

```
users:<u>:password     -> Argon2id hash
users:<u>:email        -> cifrado
users:<u>:avatar       -> base64 | URL
users:<u>:role         -> admin | member
users:<u>:totp_secret  -> cifrado (2FA TOTP, opcional)
users:<u>:totp_enabled -> bool
users:<u>:workspaces   -> SET de workspace IDs
users:<u>:public_key   -> clave publica X25519 (para E2E)
users:<u>:failed_logins -> int (con TTL 15min)
users:<u>:locked       -> bool
users:index            -> SET de todos los usernames

groups:<g>:members    -> SET de usernames
groups:<g>:workspaces -> SET de workspace IDs
groups:index          -> SET de todos los groupnames

sessions:<token>      -> JSON { username, workspace_id, created_at, client_pub_key, rotates_at }
                          TTL: configurable (default 24h)
```

### Roles

| Rol | Capacidades |
|---|---|
| `admin` | Todo: workspaces, usuarios, licencia, configuracion global |
| `member` | Acceder a los workspaces asignados; sin acceso al panel de admin |

---

## Workspaces

### Concepto

Un **workspace** es un entorno de desarrollo aislado ejecutado dentro de un microVM Firecracker, con:

- Un proyecto tsuki (o multiples en modo multiproyecto)
- `tsuki-core`, `tsuki-flash` y el IDE (Next.js) servido internamente
- Su propio filesystem persistente cifrado con LUKS2

### Formulario de creacion

```yaml
name:        "firmware-equipo-A"
description: "Workspace del equipo de firmware"

acceso:
  users:          [alice, bob, carol]
  groups:         [firmware-team]
  access_methods: [web, client]

proyecto:
  mode:     single | multi
  board:    uno
  language: go | python | cpp | ino
  packages: []

vm:
  memory_mb: 512
  vcpus:     2
  disk_gb:   5
  encrypted: true
```

### Limites por workspace

| Parametro | Limite |
|---|---|
| Usuarios simultaneos conectados | **5** |
| Usuarios registrados por workspace | **20** |

### Ciclo de vida del microVM

```
Workspace created  -> microVM provisioned
                   -> Filesystem cifrado LUKS2 inicializado
                   -> Clave LUKS guardada (cifrada) en Redis

User connects      -> microVM starts (si suspendido)
                   -> WebSocket E2E session established

All users leave    -> microVM suspendido tras timeout (default: 5 min)

Workspace deleted  -> microVM destruido
                   -> Filesystem eliminado (wipe seguro: 3 pasadas)
                   -> Claves LUKS y Redis keys purgadas
```

---

## Seguridad — modelo completo

### Principios generales

1. **Cifrado en transito**: TLS 1.3 obligatorio para todo el trafico HTTP y WebSocket. No se acepta TLS < 1.2.
2. **Cifrado en reposo**: Redis cifrado con AES-256-GCM a nivel de campo; filesystems de microVMs cifrados con LUKS2.
3. **Cifrado de extremo a extremo (E2E)**: los mensajes de colaboracion (doc patches, chat) se cifran con claves que el servidor nunca posee en texto plano.
4. **Aislamiento**: cada workspace corre en su propio microVM Firecracker. No hay filesystem compartido entre workspaces.
5. **Minimo privilegio**: el daemon corre con usuario de sistema sin root salvo capabilities especificas para Firecracker (`CAP_NET_ADMIN`, `CAP_SYS_KVM`).

### TLS

```
- Version minima: TLS 1.2; forzar TLS 1.3 en produccion
- Cipher suites: TLS_AES_256_GCM_SHA384, TLS_CHACHA20_POLY1305_SHA256
- Certificate pinning en tsuki-client: el cliente fija el fingerprint del certificado en el
  primer acceso (TOFU — Trust On First Use) y lo valida en conexiones posteriores
- HSTS: max-age=63072000; includeSubDomains; preload
```

### Cifrado E2E (colaboracion y chat)

El E2E garantiza que el servidor retransmite mensajes de colaboracion sin poder leer su contenido.

#### Establecimiento de claves

```
1. Cada usuario genera un par X25519 en el cliente/navegador al registrarse o primer login
   - Clave publica -> se envia al servidor, guardada en Redis (users:<u>:public_key)
   - Clave privada -> nunca sale del cliente; almacenada localmente cifrada con
     la contrasena del usuario (PBKDF2 + AES-256-GCM)

2. Al entrar a un workspace con N usuarios:
   - El cliente obtiene las claves publicas de los demas usuarios del workspace
   - Se genera una "workspace session key" usando ECDH (X25519) + HKDF
   - Cada participante recibe la session key cifrada con su clave publica (sobre TLS)

3. Los mensajes de colaboracion se cifran con la session key (AES-256-GCM) ANTES de enviar
   - El servidor ve bytes cifrados y actua como relay opaco
   - Si un nuevo usuario se une, se renegocia la session key
```

#### Estructura de mensaje E2E sobre WebSocket

```typescript
// Outer (visible al servidor — solo routing):
{
  type:         "e2e",
  workspace_id: string,
  sender:       string,   // username en claro (para routing)
  payload:      string,   // base64(AES-256-GCM(JSON del evento real))
  nonce:        string,   // base64(96-bit nonce)
  tag:          string    // base64(GCM auth tag)
}

// Inner (descifrado solo en el cliente):
{ type: "doc:patch",    file: string, ops: Uint8Array }   // Yjs update
{ type: "cursor:move",  file: string, line: number, col: number }
{ type: "cursor:sel",   file: string, anchor: number, head: number }
{ type: "chat:message", text: string, timestamp: string }
{ type: "follow:start", target_username: string }
{ type: "viewport",     file: string, scroll: number }
```

### Autenticacion y sesiones

```
- Contrasenas hasheadas con Argon2id (memory=64MB, iterations=3, parallelism=2)
- Tokens de sesion: 256 bits de entropia (crypto/rand); opacos, almacenados en Redis con TTL
- Rotacion automatica cada 8h de actividad; token viejo queda invalido inmediatamente
- 2FA opcional por usuario: TOTP (RFC 6238, 30s, SHA-1, 6 digitos); compatible con Google
  Authenticator, Authy, etc.
- Rate limiting en login: 5 intentos fallidos por IP en 15 min; bloqueo exponencial
- Rate limiting por username: 10 intentos fallidos -> cuenta bloqueada hasta reset por admin
```

### Cifrado en reposo

```
Redis:
  - Campos sensibles (passwords, emails, totp_secrets) se cifran con AES-256-GCM
    antes de escribir en Redis
  - Clave maestra: generada aleatoriamente en el installer, guardada en
    /etc/tsuki/server.key (chmod 600, chown tsuki:tsuki); nunca en Redis
  - Redis configurado con requirepass y bind 127.0.0.1

Filesystems de microVMs:
  - Cada VM tiene su propio volumen LUKS2 (AES-256-XTS) con clave aleatoria unica
  - La clave LUKS de cada workspace se almacena cifrada en Redis (con la clave maestra)
  - En eliminacion de workspace: se elimina la clave LUKS de Redis, luego wipe del volumen
```

### Seguridad de red y HTTP headers

```
Content-Security-Policy:  default-src 'self'
X-Frame-Options:          DENY
X-Content-Type-Options:   nosniff
Referrer-Policy:          no-referrer
Permissions-Policy:       serial=(self), usb=(), camera=()
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload

CORS: solo origenes explicitamente configurados por el admin; no se permite wildcard

Rate limiting general:
  - 100 req/min por IP en endpoints API
  - WebSocket: maximo 500 mensajes/segundo por conexion (proteccion contra flood)

Firewall de VMs:
  - Las VMs no tienen salida a internet por defecto
  - Trafico entre VMs bloqueado por defecto (iptables/nftables en el host)
  - Puerto serie del servidor: solo accesible desde la VM del workspace asignado
```

### Auditoria

```
Todos los eventos de seguridad se loggean en Redis (TTL configurable, default 90 dias):

audit:<timestamp>:<uuid> -> {
  event:     login_success | login_failed | workspace_created | user_deleted |
             upload_started | license_changed | config_changed | session_revoked,
  username:  string,
  ip:        string,
  workspace: string | null,
  details:   {},
  timestamp: ISO string
}

El admin puede ver el log de auditoria en la GUI y exportarlo a CSV/JSON.
```

### Otras protecciones

- **Input sanitization**: todos los inputs se sanitizan antes de pasarlos a Redis, comandos de sistema o filesystem
- **Path traversal**: las rutas de archivos dentro de las VMs se validan contra el directorio raiz del workspace; no se permite `../`
- **Command injection**: parametros a `tsuki-core` y `tsuki-flash` se pasan como arrays de argumentos, nunca interpolados en strings de shell
- **Integridad de binarios**: `tsuki-core` y `tsuki-flash` en la imagen base de las VMs tienen firma SHA-256 verificada en el arranque
- **Isolation total**: un workspace no puede acceder al filesystem ni a la memoria de otro workspace

---

## Sistema de licencias

### Modelo

La licencia esta ligada al **hardware fingerprint** del servidor (MAC de la interfaz principal + UUID de CPU + hostname). No es transferible sin proceso de migracion.

### Modos de activacion

#### Online
```
1. tsuki-server contacta https://license.tsuki.dev/v1/activate
2. Envia: { key, hardware_fingerprint, version }
3. Recibe: { token (JWT RS256 firmado), expires, features }
4. Token guardado en Redis (cifrado)
```

#### Offline
```
1. Admin genera fingerprint: [Exportar fingerprint] -> machine.fp
2. Envia machine.fp al equipo de tsuki
3. Recibe archivo .lic (JWT firmado offline)
4. Admin importa el .lic en la GUI: [Importar .lic]
```

### Validacion continua

- Revalidacion cada 24h (online)
- 3 fallos consecutivos -> **modo gracia** (72h): workspaces existentes siguen, no se crean nuevos
- El cliente nativo **no requiere licencia**

### Redis — claves de licencia

```
license:key          -> clave original (cifrada)
license:token        -> JWT firmado (cifrado)
license:hardware     -> fingerprint
license:expires      -> ISO timestamp
license:status       -> active | grace | expired | trial
license:checked_at   -> ISO timestamp
license:grace_count  -> int (fallos consecutivos de revalidacion)
```

### Modo trial

Sin licencia: **1 workspace**, **2 usuarios simultaneos**, **10 registrados**, sin E2E (solo TLS).

---

## Conexion al workspace

### Metodo 1: Navegador

El usuario navega a `https://<servidor>:<puerto>/ws/<workspace-name>`.

```
1. Servidor sirve pantalla de login (HTTPS)
2. Usuario introduce usuario + contrasena (+ codigo TOTP si 2FA activo)
3. Login exitoso -> token de sesion en cookie HttpOnly, Secure, SameSite=Strict
4. Navegador genera par X25519, envia clave publica al servidor
5. Servidor distribuye claves publicas de los otros usuarios del workspace al navegador
6. Se establece la session key E2E (ECDH + HKDF)
7. IDE carga; WebSocket sobre TLS; mensajes cifrados E2E
```

### Metodo 2: Cliente nativo (tsuki-client)

#### Anadir workspace manualmente

```
Modal [+ Add workspace]
  URL del servidor : https://192.168.1.50:7780
  Workspace        : firmware-equipo-A
  Usuario          : alice
  Contrasena       : ************
  [Guardar credenciales localmente (cifradas con keychain del SO)] [si]
  [Conectar]
```

#### Escaneo de red

```
[Scan network]
  -> mDNS (.local) + UDP broadcast en puerto configurado del servidor
  -> tsuki-server responde con: { server_name, version, cert_fingerprint }
  -> El cliente verifica el fingerprint del certificado (TOFU)
  -> El cliente intenta autenticar con las credenciales guardadas
  -> Si el login es exitoso, muestra los workspaces accesibles para ese usuario
  -> El usuario selecciona el workspace y se conecta
```

El servidor nunca confirma si un workspace existe a usuarios sin acceso (respuesta generica 403).

---

## Colaboracion en tiempo real

### Cursores de usuario

- Cada usuario conectado ve los cursores de los demas en el editor
- Cursor con color unico por usuario y etiqueta con su nombre
- Posicion sincronizada en tiempo real; el evento va cifrado E2E

### Funcion "Follow user"

```
Panel de usuarios -> [Follow alice]
-> Tu viewport (archivo abierto + scroll + posicion) se sincroniza con alice
-> alice ve un indicador "bob te sigue"
-> [Unfollow] para desvincularse; alice puede [Expulsar seguidor]
```

### Edicion colaborativa (Yjs)

- **Yjs** con provider WebSocket custom: los mensajes Yjs se cifran E2E antes de enviarse
- El servidor actua de relay opaco; no descifra el contenido de los documentos
- El estado del Y.Doc se persiste periodicamente en el filesystem cifrado del microVM
- Resolucion automatica de conflictos por CRDT

### Chat del workspace

- Chat de texto en tiempo real en el panel derecho del IDE
- Mensajes cifrados E2E (misma session key que la colaboracion)
- Historial persistido en el microVM (cifrado en reposo)

### Eventos WebSocket

Todos los eventos de colaboracion van cifrados E2E dentro del campo `payload` del mensaje outer.
El servidor solo ve el tipo "e2e", workspace_id, sender, y los bytes cifrados.

Eventos outer (visibles al servidor — solo metadatos de routing):
```
user:join    { username, avatar, color }    // metadato de presencia; no E2E
user:leave   { username }                   // metadato de presencia; no E2E
upload:log   { line: string }               // stream de output de flash; no E2E
upload:done  { success, error? }            // no E2E
```

Eventos inner cifrados E2E (descifrados solo en el cliente):
```
doc:patch    { file, ops: Uint8Array }      // Yjs update
cursor:move  { file, line, col }
cursor:sel   { file, anchor, head }
follow:start { target_username }
follow:stop
viewport     { file, scroll }
chat:message { text, timestamp }
```

---

## Subida de codigo a la placa

El dropdown `[Upload v]` en el top bar del IDE muestra solo las opciones disponibles segun el contexto:

### Opcion A — Subir al servidor (puerto serie del servidor)

> Disponible: **navegador y cliente nativo**. La placa esta conectada al servidor.

```
1. Usuario selecciona [Upload -> Server port]
2. IDE muestra los puertos serie del servidor disponibles para el workspace
3. POST /api/workspaces/:id/upload { port: "COM3", board: "uno" }
4. El daemon ejecuta tsuki-flash dentro del microVM con el puerto serie passthrough al host
5. Output streameado al IDE via WebSocket
```

### Opcion B — Subir desde el navegador (Web Serial API)

> Disponible: **solo navegador con Web Serial API** (Chrome, Edge). La placa esta en el ordenador del usuario.

```
1. Usuario selecciona [Upload -> Browser serial]
2. El IDE solicita permiso de puerto serie (navigator.serial.requestPort())
3. El servidor compila en el microVM y devuelve el .hex/.bin
4. El cliente verifica el hash SHA-256 del .hex/.bin antes de flashear
5. avrdude/esptool compilados a WebAssembly escriben el firmware en la placa
```

Solo aparece si `'serial' in navigator`.

### Opcion C — Subir desde el cliente nativo

> Disponible: **solo cliente nativo (tsuki-client)**. La placa esta en el ordenador del usuario.

```
1. Usuario selecciona [Upload -> Local (client)]
2. El servidor compila en el microVM y devuelve el .hex/.bin al cliente (sobre TLS)
3. El cliente descarga (y cachea) los binarios tsuki-flash del workspace
   - Los binarios se verifican por hash SHA-256 antes de ejecutarlos
4. El cliente ejecuta tsuki-flash localmente, apuntando al puerto serie local
5. Output de flash enviado al IDE via WebSocket
```

### Tabla de disponibilidad

| Opcion | Navegador | Cliente nativo | Placa conectada a |
|---|---|---|---|
| A — Servidor | Si | Si | Servidor |
| B — Browser serial | Si (Chrome/Edge) | No | Ordenador del usuario |
| C — Cliente local | No | Si | Ordenador del usuario |

---

## Redis — esquema de claves completo

```
# Configuracion global
config:server         -> JSON { port, https, ssl_cert, ssl_key, redis_url, firecracker_bin,
                                 workspace_base_dir, suspension_timeout, cors_origins, ... }
# La clave maestra de cifrado NO se guarda en Redis; se lee de /etc/tsuki/server.key

# Licencia
license:key           -> cifrado
license:token         -> JWT firmado, cifrado
license:hardware      -> fingerprint
license:expires       -> ISO timestamp
license:status        -> active | grace | expired | trial
license:checked_at    -> ISO timestamp
license:grace_count   -> int

# Usuarios
users:<u>:password    -> Argon2id hash
users:<u>:email       -> cifrado
users:<u>:avatar      -> base64 | URL
users:<u>:role        -> admin | member
users:<u>:totp_secret -> cifrado
users:<u>:totp_enabled -> bool
users:<u>:public_key  -> clave publica X25519 (texto plano; es publica)
users:<u>:workspaces  -> SET de workspace IDs
users:<u>:failed_logins -> int (TTL 15min)
users:<u>:locked      -> bool
users:index           -> SET de todos los usernames

# Grupos
groups:<g>:members    -> SET de usernames
groups:<g>:workspaces -> SET de workspace IDs
groups:index          -> SET de todos los groupnames

# Sesiones (con TTL)
sessions:<token>      -> JSON { username, workspace_id, created_at, client_pub_key, rotates_at }

# Workspaces
workspaces:<id>:meta  -> JSON { name, description, mode, project, vm, access_methods, created_at }
workspaces:<id>:users -> SET de usernames con acceso
workspaces:<id>:groups -> SET de groupnames con acceso
workspaces:<id>:active -> SET de tokens de sesion activos
workspaces:<id>:vm_state -> running | suspended | stopped
workspaces:<id>:vm_ip -> IP interna del microVM (e.g., 172.16.0.5)
workspaces:<id>:luks_key -> clave LUKS cifrada con la clave maestra del servidor
workspaces:index      -> SET de todos los workspace IDs

# Auditoria (TTL 90 dias por defecto)
audit:<timestamp>:<uuid> -> JSON { event, username, ip, workspace, details, timestamp }
```

---

## API REST del daemon (resumen)

Todas las rutas requieren `Authorization: Bearer <token>` salvo `/api/auth/login` y `/api/auth/totp`.

```
# Auth
POST   /api/auth/login           { username, password } -> { token, totp_required? }
POST   /api/auth/totp            { token_provisional, code } -> { token }
POST   /api/auth/logout
GET    /api/auth/me
POST   /api/auth/refresh         -> { token }  (rota el token)
POST   /api/auth/keys            { public_key }  (registrar/actualizar clave X25519)

# Usuarios y grupos
GET    /api/users                (admin)
POST   /api/users                { username, password, email, role }
PUT    /api/users/:id
DELETE /api/users/:id            (admin)
POST   /api/users/:id/revoke-sessions  (admin)
GET    /api/groups
POST   /api/groups               { name, members[] }
PUT    /api/groups/:name/members { add[], remove[] }
DELETE /api/groups/:name         (admin)

# Workspaces
GET    /api/workspaces
POST   /api/workspaces           { name, users[], groups[], access_methods[], project, vm } (admin)
GET    /api/workspaces/:id
PUT    /api/workspaces/:id       (admin)
DELETE /api/workspaces/:id       (admin)
POST   /api/workspaces/:id/start    (admin)
POST   /api/workspaces/:id/suspend  (admin)
POST   /api/workspaces/:id/stop     (admin)
GET    /api/workspaces/:id/keys     -> { users: { username: public_key }[] }
POST   /api/workspaces/:id/upload   { port, board } -> stream
GET    /api/workspaces/:id/ports    -> [puertos serie del servidor disponibles]
GET    /api/workspaces/:id/binary   -> .hex/.bin compilado (opciones B y C)
GET    /api/workspaces/:id/flash-binary -> binario tsuki-flash (opcion C)

# Licencia y config
GET    /api/license
POST   /api/license/activate     { key } | { file: base64 }  (admin)
POST   /api/license/deactivate   (admin)
GET    /api/license/fingerprint  -> { fp }
GET    /api/config               (admin)
PUT    /api/config               (admin)
GET    /api/audit                (admin, paginado)
GET    /api/audit/export         -> CSV | JSON  (admin)
```

---

## Firecracker — gestion de microVMs

### Flujo de creacion de VM

```
1. Generar UUID para el workspace
2. Crear volumen LUKS2 cifrado (clave aleatoria de 256 bits)
3. Guardar clave LUKS cifrada (con clave maestra) en Redis
4. Imagen base: rootfs con tsuki-core + tsuki-flash + Node.js + Next.js IDE
   (imagen verificada por firma SHA-256)
5. Montar overlay: rootfs read-only + volumen LUKS read-write
6. Configurar Firecracker: kernel, rootfs, overlay, red, recursos, puerto serie si aplica
7. Arrancar la VM; health check hasta que el IDE responde
8. Registrar IP interna en Redis
```

### Networking de VMs

- Cada VM recibe IP en `172.16.0.0/16` (subred configurable)
- El daemon hace de reverse proxy + WebSocket proxy: `https://<servidor>/ws/<id>/*` -> `http://172.16.x.x:<port>/`
- VMs sin acceso a internet por defecto; configurable por admin para descargas de paquetes
- Trafico entre VMs bloqueado por defecto (iptables/nftables en el host)

### Snapshots y persistencia

- Filesystem de datos persistido en el volumen LUKS2
- Snapshots Firecracker (estado de memoria) para suspension/reanudacion instantanea
- Snapshots guardados en `workspace_base_dir/<id>/snapshot/`

---

## Estructura del proyecto tsuki Workstation

```
tsuki-workstation/
+-- server-daemon/              # tsuki-server-daemon (Go)
|   +-- main.go
|   +-- auth/                   # login, sesiones, Argon2id, TOTP, rate limiting
|   +-- users/                  # CRUD usuarios y grupos
|   +-- workspaces/             # Gestion de workspaces
|   +-- license/                # Activacion y validacion de licencia
|   +-- vm/                     # Interfaz con Firecracker API
|   +-- redis/                  # Capa de acceso a Redis (cifrado en reposo)
|   +-- websocket/              # Relay E2E: recibe bytes cifrados, los retransmite
|   +-- crypto/                 # AES-256-GCM, Argon2id, X25519, HKDF utils
|   +-- serial/                 # Gestion de puertos serie del servidor
|   +-- proxy/                  # Reverse proxy HTTP + WebSocket hacia microVMs
|   +-- audit/                  # Log de auditoria
|   +-- api/                    # REST API routes
|
+-- server-gui/                 # tsuki-server GUI (Tauri + React)
|   +-- src/
|   |   +-- App.tsx
|   |   +-- components/
|   |   |   +-- WorkspaceGrid/  # Grid de cards de workspaces
|   |   |   +-- WorkspaceCard/  # Card individual con estado de VM
|   |   |   +-- WorkspaceDetail/# Panel de detalle
|   |   |   +-- SetupWizard/    # Wizard de primera configuracion
|   |   |   +-- UserManager/    # CRUD usuarios y grupos
|   |   |   +-- License/        # Pantalla de licencia
|   |   |   +-- AuditLog/       # Visor de auditoria
|   |   |   +-- Settings/       # Configuracion global del servidor
|   |   +-- lib/
|   |       +-- api.ts          # Llamadas al daemon (IPC Tauri o HTTP localhost)
|   |       +-- store.ts        # Zustand
|   +-- src-tauri/
|       +-- main.rs             # Tauri commands (IPC con el daemon)
|
+-- client/                     # tsuki-client (Tauri)
|   +-- src/
|   |   +-- App.tsx
|   |   +-- components/
|   |   |   +-- Sidebar/        # Lista de workspaces + Add/Scan/Settings
|   |   |   +-- WorkspaceItem/  # Item de sidebar con estado
|   |   |   +-- AddWorkspace/   # Modal anadir workspace
|   |   |   +-- NetworkScan/    # mDNS scan + resultados
|   |   |   +-- Settings/       # Config local del cliente
|   |   +-- lib/
|   |       +-- workspaces.ts   # Lista de workspaces guardados (keychain del SO)
|   |       +-- scan.ts         # mDNS + UDP broadcast
|   |       +-- crypto.ts       # X25519 keypair, derivacion session key
|   |       +-- serial.ts       # tsuki-flash local (opcion C)
|   +-- src-tauri/
|       +-- main.rs             # Tauri: webview, keychain, serial port
|
+-- ide/                        # IDE (Next.js) servido desde los microVMs
|   +-- src/
|   |   +-- components/
|   |   |   +-- TopBar/         # Barra superior
|   |   |   +-- Editor/         # CodeMirror/Monaco + Yjs
|   |   |   +-- FileExplorer/   # Arbol de archivos
|   |   |   +-- Terminal/       # Terminal (xterm.js)
|   |   |   +-- Collaboration/  # Cursores, presencia, follow-user
|   |   |   +-- Chat/           # Chat E2E
|   |   |   +-- Upload/         # Panel upload A/B/C
|   |   |   +-- Settings/       # Settings de proyecto
|   |   +-- lib/
|   |       +-- yjs.ts          # Yjs provider con E2E sobre WebSocket
|   |       +-- crypto.ts       # X25519, ECDH, HKDF, AES-256-GCM
|   |       +-- websocket.ts    # WS client + cifrado/descifrado E2E
|   |       +-- store.ts        # Zustand (sin Tauri; fetch/WS)
|   |       +-- serial-web.ts   # Web Serial API (opcion B)
|   +-- package.json
|
+-- shared/                     # Tipos compartidos (TypeScript)
|   +-- types/
|       +-- workspace.ts
|       +-- user.ts
|       +-- license.ts
|       +-- ws-events.ts
|       +-- crypto.ts
|
+-- installer/
|   +-- server/
|   |   +-- windows/            # .exe (WiX) — instala daemon + GUI
|   |   +-- linux/              # .deb, .rpm, .AppImage
|   +-- client/
|       +-- windows/            # .exe — solo el cliente
|       +-- linux/              # .deb, .AppImage
|
+-- docs/
    +-- LLM.md                  # Este archivo
    +-- QUICKSTART.md
    +-- API.md
    +-- SECURITY.md
```

---

## Instaladores

### tsuki-server installer (instala daemon + GUI)

**Linux**:
```
1. Instala Redis (apt/yum si no esta presente)
2. Instala Firecracker + kernel vmlinux
3. Copia tsuki-server-daemon -> /usr/local/bin/
4. Genera /etc/tsuki/server.key (256 bits, chmod 600, chown tsuki:tsuki)
5. Crea usuario de sistema: tsuki
6. Instala systemd service: tsuki-server.service (usuario: tsuki)
7. Instala la GUI como app de escritorio
8. Lanza la GUI al terminar -> wizard de primera configuracion
```

**Windows**:
```
1. Instala Redis for Windows / WSL2 con Redis
2. Instala Firecracker en WSL2
3. Genera C:\ProgramData\tsuki\server.key
4. Instala tsuki-server-daemon como Windows Service
5. Instala la GUI (acceso directo en escritorio y menu inicio)
6. Lanza la GUI al terminar -> wizard de primera configuracion
```

### tsuki-client installer (sin licencia)

```
- Instala la app cliente (Tauri)
- Acceso directo en escritorio y menu de aplicaciones
- No instala Redis, Firecracker ni daemon
- Abre directamente la sidebar con boton [+ Add workspace]
```

---

## Estetica

tsuki Workstation mantiene la estetica del IDE tsuki original en todas sus superficies:

- Misma paleta de colores, tipografia y sistema de iconos que `ide/`
- GUI del servidor: mismo lenguaje de componentes (cards, sidebar nav, modales)
- Pantalla de login (web y cliente): minimalista, misma familia visual
- Setup wizard: pasos numerados, misma estetica
- Temas: `dark` | `light` | `tsuki-classic` — configurables localmente en el cliente o globalmente por el admin en el servidor

---

## Decisiones de implementacion pendientes

| Decision | Opciones | Recomendacion |
|---|---|---|
| Runtime del daemon | Go / Node.js | **Go** — binario unico, concurrencia nativa, mejor rendimiento |
| GUI del servidor | Tauri + React / Electron | **Tauri** — consistencia con IDE base, menor footprint |
| Sincronizacion docs | Yjs / ShareDB | **Yjs** — CRDT, soporte nativo en CodeMirror/Monaco |
| E2E key exchange | X25519+HKDF / Signal Protocol | **X25519+HKDF** — mas simple, suficiente para este caso de uso |
| Cifrado en reposo Redis | AES-256-GCM por campo / Redis TLS | **AES-256-GCM por campo** — mas granular |
| Web Serial avrdude | Web Serial API / WASM | **Web Serial API** para Chrome/Edge; WASM como fallback experimental |
| VMs en Windows | WSL2+Firecracker / QEMU | Firecracker en WSL2; documentar QEMU como fallback |

---

## Glosario

| Termino | Definicion |
|---|---|
| `tsuki-server-daemon` | Proceso Go de background: Redis, VMs, API REST, WebSocket relay |
| `tsuki-server GUI` | App de escritorio Tauri+React para administrar el servidor visualmente |
| `tsuki-client` | App de escritorio Tauri ligera: sidebar + webview al IDE |
| workspace | Entorno de desarrollo aislado en un microVM Firecracker |
| microVM | Instancia Firecracker con filesystem LUKS2 cifrado |
| session key | Clave AES-256-GCM derivada por ECDH; el servidor nunca la conoce |
| follow-user | Funcion de colaboracion: sincronizar viewport con el de otro usuario |
| opcion A/B/C | Las tres modalidades de subida de firmware a la placa |
| modo gracia | 72h tras fallos de revalidacion de licencia; workspaces existentes siguen |
| modo trial | Sin licencia: limites reducidos, sin E2E |
| TOFU | Trust On First Use: el cliente fija el fingerprint TLS en el primer acceso |
| Argon2id | Algoritmo de hashing de contrasenas resistente a GPU y side-channel |
| X25519 | ECDH sobre Curve25519 para intercambio de claves E2E |
| HKDF | Derivacion de la session key a partir del secreto ECDH |
| LUKS2 | Cifrado de volumenes Linux para los filesystems de los microVMs |
