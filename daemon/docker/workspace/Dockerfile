# tsuki/workspace — entorno de desarrollo con el tsuki IDE integrado.
#
# Arquitectura multi-stage:
#   1. ide-builder      — compila el frontend Next.js (export estático)
#   2. server-builder   — compila el ide-server Go (HTTP + WebSocket)
#   3. tsuki-builder    — compila tsuki-core y tsuki-flash (Rust)
#   4. runtime          — imagen final con todas las herramientas de desarrollo
#                         + archivos estáticos del IDE + binarios
#
# El contexto de build DEBE ser la raíz del repositorio tsuki-workstation.
#
# Construir manualmente (desde la raíz del repo):
#   docker build -t tsuki/workspace:latest \
#     -f daemon/docker/workspace/Dockerfile .
#
# El daemon lo construye automáticamente con la misma invocación.

# ── Stage 1: Build Next.js static export ──────────────────────────────────────
FROM node:20-alpine AS ide-builder

WORKDIR /build

# Copiar manifiestos antes del resto para aprovechar el caché de capas.
COPY ide/package.json ide/package-lock.json* ide/yarn.lock* ./ide/

WORKDIR /build/ide
RUN npm ci --prefer-offline 2>/dev/null || npm install

WORKDIR /build
COPY ide/next.config.js       ide/next.config.js
COPY ide/tsconfig.json        ide/tsconfig.json
COPY ide/tailwind.config.ts   ide/tailwind.config.ts
COPY ide/postcss.config.js    ide/postcss.config.js
COPY ide/public/              ide/public/
COPY ide/src/                 ide/src/

WORKDIR /build/ide
# Comunicar al build de Next.js que este es el target web (no desktop/Tauri)
ENV TSUKI_TARGET=web
# src-tauri no se necesita para el export web.
RUN rm -rf src-tauri

# Construir el export estático.
RUN npm run build

# ── Stage 2: Build ide-server Go binary ───────────────────────────────────────
FROM golang:1.22-alpine AS server-builder

WORKDIR /build/ide-server

COPY ide/ide-server/go.mod ./
# go mod tidy descarga dependencias y genera go.sum si no existe.
RUN go mod tidy

COPY ide/ide-server/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o ide-server .

# ── Stage 3: Build tsuki-core and tsuki-flash (Rust) ──────────────────────────
FROM rust:1.85-slim AS tsuki-builder

# Dependencias del sistema para la compilación de Rust
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Copiar el crate de tsuki (tsuki-core y tsuki-flash comparten el mismo Cargo.toml)
COPY tsuki/Cargo.toml ./
COPY tsuki/src/       src/
COPY tsuki/flash/     flash/

# Precalentar el caché de dependencias antes de copiar el código fuente.
# (requiere un src/main.rs y flash/main.rs de placeholder para que cargo fetch funcione)
RUN cargo fetch --locked 2>/dev/null || cargo fetch

# Compilar ambos binarios en modo release con máxima optimización.
RUN cargo build --release --bin tsuki-core --bin tsuki-flash

# ── Stage 4: Runtime image ────────────────────────────────────────────────────
FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive

# Herramientas base + entorno de desarrollo
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl wget \
    build-essential gcc g++ make cmake ninja-build \
    python3 python3-pip python3-venv \
    ca-certificates gnupg \
    openssh-client \
    zsh \
    && apt-get install -y --no-install-recommends zsh-syntax-highlighting || true \
    && rm -rf /var/lib/apt/lists/*

# Go 1.22
ARG GO_VERSION=1.22.2
RUN curl -sSL "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
    | tar -C /usr/local -xz
ENV PATH="/usr/local/go/bin:${PATH}"
ENV GOPATH="/root/go"
ENV PATH="${GOPATH}/bin:${PATH}"

# Node.js 20 (para proyectos JavaScript dentro del workspace)
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Arduino CLI (ignorar fallos de descarga de cores — se pueden instalar después)
RUN curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh \
    | sh -s -- --bindir /usr/local/bin \
    && arduino-cli core update-index \
    && arduino-cli core install arduino:avr arduino:samd \
    || true

# Directorio de trabajo del workspace (montado desde el host por el daemon)
RUN mkdir -p /workspace

# ── Artefactos de cada stage ──────────────────────────────────────────────────

# IDE frontend (archivos estáticos Next.js)
COPY --from=ide-builder    /build/ide/out              /app/out

# Servidor IDE (Go HTTP + WebSocket)
COPY --from=server-builder /build/ide-server/ide-server /usr/local/bin/ide-server

# Transpilador tsuki-core (Go → C++ para Arduino)
COPY --from=tsuki-builder  /build/target/release/tsuki-core  /usr/local/bin/tsuki-core

# Flasher tsuki-flash (compilar y cargar firmware a la placa)
COPY --from=tsuki-builder  /build/target/release/tsuki-flash /usr/local/bin/tsuki-flash

WORKDIR /workspace

# Symlink tsuki → tsuki-core para uso conveniente en el workspace.
RUN ln -s /usr/local/bin/tsuki-core /usr/local/bin/tsuki

# Shell restringida tsuki-shell (zsh interactivo con comandos peligrosos bloqueados).
RUN cat > /usr/local/bin/tsuki-shell << 'SHELL_EOF'
#!/bin/zsh
# tsuki-shell — restricted interactive shell for workstation users
# Prevents common container escape attempts while staying usable.

export TSUKI_SHELL=1
export TERM=xterm-256color

# ── Aesthetic prompt ────────────────────────────────────────────────────────
autoload -Uz colors && colors
setopt PROMPT_SUBST

# Project name from CWD
_tsuki_project() {
  local p=${PWD##*/}
  [[ "$PWD" == /workspace* ]] && echo "%F{#60a5fa}${p}%f" || echo "%F{#6b7280}${p}%f"
}

PROMPT='%F{#6b7280}┌%f %F{#a78bfa}tsuki%f %F{#6b7280}·%f $(_tsuki_project) %F{#6b7280}·%f %F{#4ade80}%~%f
%F{#6b7280}└%f%F{#60a5fa}❯%f '
RPROMPT='%F{#6b7280}%D{%H:%M}%f'

# ── Restricted set of blocked commands ──────────────────────────────────────
_block() {
  echo "tsuki-shell: '$1' is not available in this environment" >&2
  return 1
}

# Block dangerous system commands
for _cmd in sudo su chmod chown mount umount insmod rmmod modprobe \
            iptables ip6tables nft ufw firewalld systemctl service \
            docker podman kubectl helm curl wget nc netcat nmap \
            python3 node npm pip pip3; do
  eval "function $_cmd() { _block '$_cmd'; }"
done

# Restrict PATH to safe executables only
export PATH=/workspace/bin:/usr/local/bin:/usr/bin:/bin

# Restrict write access outside /workspace (advisory — not enforced by OS)
# Users can still write in /workspace and /tmp
function cd() {
  builtin cd "$@"
  if [[ "$PWD" != /workspace* && "$PWD" != /tmp* && "$PWD" != "$HOME"* ]]; then
    echo "tsuki-shell: navigating outside workspace — read-only advisory" >&2
  fi
}

# ── Quality of life ──────────────────────────────────────────────────────────
setopt AUTO_CD
setopt HIST_IGNORE_DUPS
setopt SHARE_HISTORY
HISTFILE=/workspace/.tsuki/.zsh_history
HISTSIZE=500
SAVEHIST=500
mkdir -p /workspace/.tsuki 2>/dev/null

# Aliases
alias ls='ls --color=auto -F'
alias ll='ls -lah --color=auto'
alias la='ls -A'
alias ..='cd ..'
alias grep='grep --color=auto'
alias g='git'
alias tsuki-core='tsuki-core'

# ── Syntax highlighting (if available) ──────────────────────────────────────
[[ -f /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh ]] && \
  source /usr/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh

# ── Welcome message ──────────────────────────────────────────────────────────
echo ""
echo "\033[38;5;141m  tsuki workspace\033[0m \033[38;5;242m· type 'help' for available tools\033[0m"
echo ""

# ── cd to workspace ──────────────────────────────────────────────────────────
[[ -d /workspace ]] && builtin cd /workspace

SHELL_EOF
RUN chmod +x /usr/local/bin/tsuki-shell

# Registrar tsuki-shell como shell válida en el sistema.
RUN echo '/usr/local/bin/tsuki-shell' >> /etc/shells

# El ide-server escucha en el puerto 3000 (sin autenticación —
# la seguridad la gestiona tsuki-server-daemon mediante tokens de sesión).
EXPOSE 3000

# Arrancar el IDE server apuntando a los archivos estáticos y al directorio workspace.
CMD ["/usr/local/bin/ide-server", \
     "-port",    "3000", \
     "-static",  "/app/out", \
     "-workdir", "/workspace"]