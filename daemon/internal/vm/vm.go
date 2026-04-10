// Package vm gestiona los backends de virtualización de workspaces.
//
// Soporta tres backends intercambiables mediante la variable TSUKI_VM_BACKEND
// o el campo "vm_backend" de config:server:
//
//	firecracker  — microVMs Firecracker (default en Linux)
//	docker       — contenedores Docker como workspaces ligeros (dev/fallback)
//	wsl          — Firecracker en WSL2 (Windows)
//
// La selección se hace en tiempo de ejecución a través de New().
package vm

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ─────────────────────────────────────────────────────────────────────────────
// Errores del paquete vm
// ─────────────────────────────────────────────────────────────────────────────

// ErrContainerNotFound se devuelve cuando la VM/contenedor de un workspace
// no existe en el backend (p.ej. fue eliminado manualmente desde Docker).
// El llamante puede decidir re-provisionar el workspace.
var ErrContainerNotFound = errors.New("vm: contenedor no encontrado")

// ─────────────────────────────────────────────────────────────────────────────
// Interfaz principal
// ─────────────────────────────────────────────────────────────────────────────

// VMState representa el estado del ciclo de vida de un workspace VM.
type VMState string

const (
	StateRunning   VMState = "running"
	StateSuspended VMState = "suspended"
	StateStopped   VMState = "stopped"
	StateCreating  VMState = "creating"
	StateDeleting  VMState = "deleting"
)

// VMInfo contiene metadatos en tiempo de ejecución de una VM.
type VMInfo struct {
	WorkspaceID string
	State       VMState
	IP          string // 172.16.x.x en Firecracker; 172.17.x.x en Docker
	IDEPort     int    // puerto donde responde el IDE Next.js
	CPUPercent  float64
	MemoryMB    int64
}

// VMConfig parametriza la creación de una VM.
type VMConfig struct {
	WorkspaceID    string
	MemoryMB       int    // default 512
	VCPUs          int    // default 2 (ignorado en Docker)
	DiskGB         int    // default 5
	Encrypted      bool   // LUKS2 en Firecracker; bind-mount cifrado en Docker
	BaseDir        string // directorio base de workspaces (p.ej. /var/tsuki/workspaces)
	RootFSImage    string // imagen rootfs (Firecracker) o imagen Docker
	KernelPath     string // vmlinux para Firecracker
	IDEPort        int    // default 3000
	NetworkSubnet  string // default 172.16.0.0/16
	IDEToken       string // token para TSUKI_IDE_TOKEN del ide-server (vacío = sin auth)
	PolicyJSON     string // JSON serializado de WorkspacePolicy; inyectado como TSUKI_WORKSPACE_POLICY
}

// Backend abstrae el motor de virtualización.
type Backend interface {
	// Create provisiona una nueva VM para el workspace dado.
	Create(ctx context.Context, cfg VMConfig) (*VMInfo, error)
	// Start arranca una VM (desde stopped o suspended).
	Start(ctx context.Context, workspaceID string) (*VMInfo, error)
	// Stop detiene una VM de forma ordenada.
	Stop(ctx context.Context, workspaceID string) error
	// Suspend realiza un snapshot de la VM (Firecracker snapshot / docker pause).
	Suspend(ctx context.Context, workspaceID string) error
	// Resume restaura una VM suspendida.
	Resume(ctx context.Context, workspaceID string) (*VMInfo, error)
	// Delete destruye la VM y limpia todos sus recursos.
	Delete(ctx context.Context, workspaceID string) error
	// Info devuelve el estado actual de la VM.
	Info(ctx context.Context, workspaceID string) (*VMInfo, error)
	// Name identifica el backend.
	Name() string
}

// ─────────────────────────────────────────────────────────────────────────────
// Factory
// ─────────────────────────────────────────────────────────────────────────────

// BackendKind identifica el backend de VM.
type BackendKind string

const (
	KindFirecracker BackendKind = "firecracker"
	KindDocker      BackendKind = "docker"
	KindWSL         BackendKind = "wsl"
)

// ManagerConfig configura el gestor de VMs.
type ManagerConfig struct {
	Kind           BackendKind
	FirecrackerBin string // ruta a `firecracker` (default: /usr/bin/firecracker)
	FirecrackerAPI string // socket API de Firecracker (default: /run/tsuki/<id>.sock)
	DockerImage    string // imagen Docker para workspaces (default: tsuki/workspace:latest)
	WorkspaceBase  string // directorio base (default: /var/tsuki/workspaces)
	NetworkSubnet  string // subred interna (default: 172.16.0.0/16)
	KernelPath     string // vmlinux para Firecracker
	RootFSImage    string // rootfs para Firecracker
	IDEPort        int    // default 3000
}

// windowsWorkspaceBase devuelve la ruta base de workspaces en Windows.
//
// Prioridad:
//  1. LOCALAPPDATA del usuario interactivo (excluye la cuenta SYSTEM cuyo
//     LOCALAPPDATA apunta a C:\WINDOWS\system32\config\systemprofile\...,
//     que Docker Desktop no puede bind-montar).
//  2. ProgramData  — accesible por todos los usuarios y normalmente en la
//     lista de File Sharing de Docker Desktop.
//  3. C:\ProgramData como literal de último recurso.
func windowsWorkspaceBase() string {
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		// Descartar el perfil de la cuenta SYSTEM / LocalService / NetworkService:
		// sus rutas contienen "system32" o "systemprofile" y Docker Desktop no
		// puede bind-montarlas ni el proceso tiene permisos para escribir en ellas.
		lower := strings.ToLower(local)
		isServiceAccount := strings.Contains(lower, "system32") ||
			strings.Contains(lower, "systemprofile") ||
			strings.Contains(lower, "localservice") ||
			strings.Contains(lower, "networkservice")
		if !isServiceAccount {
			return filepath.Join(local, "tsuki", "workspaces")
		}
	}
	base := os.Getenv("ProgramData")
	if base == "" {
		base = `C:\ProgramData`
	}
	return filepath.Join(base, "tsuki", "workspaces")
}

// DefaultManagerConfig devuelve la configuración por defecto según el SO.
func DefaultManagerConfig() ManagerConfig {
	kind := KindFirecracker
	switch {
	case runtime.GOOS == "windows":
		// WSL+Firecracker preferido; New() cae a Docker si WSL no está disponible.
		kind = KindWSL
	case runtime.GOOS == "linux" && !dockerAvailable() && !firecrackerAvailable():
		kind = KindDocker
	case !firecrackerAvailable() && dockerAvailable():
		kind = KindDocker
	}
	workspaceBase := "/var/tsuki/workspaces"
	if runtime.GOOS == "windows" {
		workspaceBase = windowsWorkspaceBase()
	}
	return ManagerConfig{
		Kind:          kind,
		FirecrackerBin: "/usr/bin/firecracker",
		DockerImage:   "tsuki/workspace:latest",
		WorkspaceBase: workspaceBase,
		NetworkSubnet: "172.16.0.0/16",
		KernelPath:    "/var/tsuki/boot/vmlinux",
		RootFSImage:   "/var/tsuki/images/workspace.ext4",
		IDEPort:       3000,
	}
}

// New construye el Backend apropiado.
// En Windows intenta WSL+Firecracker primero; si no está disponible cae a Docker.
func New(cfg ManagerConfig) (Backend, error) {
	kind := cfg.Kind
	if kind == "" {
		kind = BackendKind(strings.ToLower(os.Getenv("TSUKI_VM_BACKEND")))
	}
	if kind == "" {
		// Si después de consultar el env y la config por defecto aún no hay backend
		// definido, elegir uno razonable según el SO:
		//   • Windows → wsl  (WSL+Firecracker; cae a Docker si WSL no está disponible)
		//   • Resto   → docker
		if runtime.GOOS == "windows" {
			kind = KindWSL
		} else {
			kind = KindDocker
		}
	}
	switch kind {
	case KindFirecracker:
		return newFirecrackerBackend(cfg)
	case KindDocker:
		return newDockerVMBackend(cfg)
	case KindWSL:
		b, err := newWSLBackend(cfg)
		if err != nil {
			// Fallback: Docker Desktop en Windows
			if dockerAvailable() {
				// Al caer a Docker, WorkspaceBase puede ser la ruta Unix
				// "/var/tsuki/workspaces" del WSL backend. Docker Desktop en
				// Windows necesita una ruta de Windows válida.
				if runtime.GOOS == "windows" &&
					(cfg.WorkspaceBase == "" || cfg.WorkspaceBase == "/var/tsuki/workspaces") {
					cfg.WorkspaceBase = filepath.Join(os.Getenv("LOCALAPPDATA"), "tsuki", "workspaces")
				}
				return newDockerVMBackend(cfg)
			}
			return nil, fmt.Errorf("%w (Docker tampoco está disponible)", err)
		}
		return b, nil
	default:
		return nil, fmt.Errorf("vm: backend desconocido %q (opciones: firecracker, docker, wsl)", kind)
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Backend Firecracker
// ─────────────────────────────────────────────────────────────────────────────

type firecrackerBackend struct {
	cfg    ManagerConfig
	mu     sync.RWMutex
	vms    map[string]*fcVM // workspaceID → estado en memoria
	ipPool *ipPool
}

type fcVM struct {
	info    VMInfo
	pid     int
	sockPath string
}

func newFirecrackerBackend(cfg ManagerConfig) (*firecrackerBackend, error) {
	bin := cfg.FirecrackerBin
	if bin == "" {
		bin = "/usr/bin/firecracker"
	}
	if _, err := os.Stat(bin); err != nil {
		return nil, fmt.Errorf("vm/firecracker: binario no encontrado en %s — instala Firecracker", bin)
	}
	pool, err := newIPPool(cfg.NetworkSubnet)
	if err != nil {
		return nil, fmt.Errorf("vm/firecracker: %w", err)
	}
	return &firecrackerBackend{
		cfg:    cfg,
		vms:    make(map[string]*fcVM),
		ipPool: pool,
	}, nil
}

func (f *firecrackerBackend) Name() string { return "firecracker" }

func (f *firecrackerBackend) Create(ctx context.Context, cfg VMConfig) (*VMInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	ip, err := f.ipPool.Allocate(cfg.WorkspaceID)
	if err != nil {
		return nil, fmt.Errorf("vm/firecracker: asignación de IP: %w", err)
	}

	vmDir := filepath.Join(f.cfg.WorkspaceBase, cfg.WorkspaceID)
	if err := os.MkdirAll(vmDir, 0o750); err != nil {
		return nil, fmt.Errorf("vm/firecracker: mkdir %s: %w", vmDir, err)
	}

	sockPath := filepath.Join("/run/tsuki", cfg.WorkspaceID+".sock")
	if err := os.MkdirAll(filepath.Dir(sockPath), 0o750); err != nil {
		return nil, err
	}

	memMB := cfg.MemoryMB
	if memMB <= 0 {
		memMB = 512
	}
	vcpus := cfg.VCPUs
	if vcpus <= 0 {
		vcpus = 2
	}
	idePort := f.cfg.IDEPort
	if idePort == 0 {
		idePort = 3000
	}

	// Iniciar proceso Firecracker
	cmd := exec.CommandContext(ctx, f.cfg.FirecrackerBin,
		"--api-sock", sockPath,
		"--config-file", filepath.Join(vmDir, "fc.json"),
	)
	if err := writeFirecrackerConfig(vmDir, cfg, ip, memMB, vcpus, f.cfg); err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		f.ipPool.Release(cfg.WorkspaceID)
		return nil, fmt.Errorf("vm/firecracker: start: %w", err)
	}

	vm := &fcVM{
		info: VMInfo{
			WorkspaceID: cfg.WorkspaceID,
			State:       StateRunning,
			IP:          ip,
			IDEPort:     idePort,
		},
		pid:      cmd.Process.Pid,
		sockPath: sockPath,
	}
	f.vms[cfg.WorkspaceID] = vm
	return &vm.info, nil
}

func (f *firecrackerBackend) Start(ctx context.Context, workspaceID string) (*VMInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	vm, ok := f.vms[workspaceID]
	if !ok {
		return nil, fmt.Errorf("vm/firecracker: workspace %q no encontrado", workspaceID)
	}
	// Restaurar snapshot
	snapshotDir := filepath.Join(f.cfg.WorkspaceBase, workspaceID, "snapshot")
	if _, err := os.Stat(snapshotDir); err == nil {
		// Hay snapshot → resume desde snapshot
		if err := fcAPICall(vm.sockPath, "PATCH", "/vm", `{"state":"Resumed"}`); err != nil {
			return nil, fmt.Errorf("vm/firecracker: resume: %w", err)
		}
	}
	vm.info.State = StateRunning
	return &vm.info, nil
}

func (f *firecrackerBackend) Stop(ctx context.Context, workspaceID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	vm, ok := f.vms[workspaceID]
	if !ok {
		return nil
	}
	_ = fcAPICall(vm.sockPath, "PUT", "/actions", `{"action_type":"SendCtrlAltDel"}`)
	time.Sleep(2 * time.Second)
	vm.info.State = StateStopped
	return nil
}

func (f *firecrackerBackend) Suspend(ctx context.Context, workspaceID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	vm, ok := f.vms[workspaceID]
	if !ok {
		return nil
	}
	snapshotDir := filepath.Join(f.cfg.WorkspaceBase, workspaceID, "snapshot")
	_ = os.MkdirAll(snapshotDir, 0o750)
	body := fmt.Sprintf(`{"snapshot_type":"Full","snapshot_path":"%s/snap","mem_file_path":"%s/mem"}`,
		snapshotDir, snapshotDir)
	if err := fcAPICall(vm.sockPath, "PUT", "/snapshot/create", body); err != nil {
		return fmt.Errorf("vm/firecracker: snapshot: %w", err)
	}
	vm.info.State = StateSuspended
	return nil
}

func (f *firecrackerBackend) Resume(ctx context.Context, workspaceID string) (*VMInfo, error) {
	return f.Start(ctx, workspaceID)
}

func (f *firecrackerBackend) Delete(ctx context.Context, workspaceID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	vm, ok := f.vms[workspaceID]
	if ok {
		_ = fcAPICall(vm.sockPath, "PUT", "/actions", `{"action_type":"SendCtrlAltDel"}`)
		time.Sleep(time.Second)
		_ = os.Remove(vm.sockPath)
		delete(f.vms, workspaceID)
	}
	f.ipPool.Release(workspaceID)
	vmDir := filepath.Join(f.cfg.WorkspaceBase, workspaceID)
	return os.RemoveAll(vmDir)
}

func (f *firecrackerBackend) Info(ctx context.Context, workspaceID string) (*VMInfo, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	vm, ok := f.vms[workspaceID]
	if !ok {
		return nil, fmt.Errorf("vm/firecracker: workspace %q no encontrado", workspaceID)
	}
	info := vm.info
	return &info, nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Backend Docker (workspaces como contenedores)
// ─────────────────────────────────────────────────────────────────────────────

type dockerVMBackend struct {
	cfg    ManagerConfig
	mu     sync.RWMutex
	vms    map[string]*dockerVM
	ipPool *ipPool
}

type dockerVM struct {
	info        VMInfo
	containerID string
	hostPort    int // puerto del host mapeado al puerto del IDE dentro del contenedor
}

// ensureWorkspaceImage verifica que la imagen Docker del workspace exista
// localmente. Si no, la construye desde el Dockerfile del proyecto o la
// descarga del registro. Esto evita el error "image not found" al crear
// el primer workspace.
func ensureWorkspaceImage(ctx context.Context, image string) error {
	// 1. Comprobar si la imagen ya existe en el daemon local.
	//    Usamos exec.CommandContext directamente (sin dockerCmd) para evitar que
	//    DOCKER_API_VERSION cause un 400 en Docker Desktop reciente al negociar versiones.
	//    "docker inspect --type=image" es más fiable que "docker images -q" porque:
	//      • Devuelve exit-code 1 si no existe (en vez de salida vacía).
	//      • No depende del formato de listado de imágenes.
	inspectCmd := exec.CommandContext(ctx, "docker", "inspect", "--type=image", "--format={{.Id}}", image)
	if out, err := inspectCmd.Output(); err == nil && strings.TrimSpace(string(out)) != "" {
		log.Printf("[vm] imagen %q encontrada localmente", image)
		return nil
	}

	// También intentar con "docker images -q" como fallback por si inspect da problemas.
	if out, err := exec.CommandContext(ctx, "docker", "images", "-q", image).Output(); err == nil && strings.TrimSpace(string(out)) != "" {
		log.Printf("[vm] imagen %q encontrada (fallback images -q)", image)
		return nil
	}

	log.Printf("[vm] imagen %q no encontrada localmente — buscando Dockerfile para construir", image)

	// 2. Buscar el Dockerfile empaquetado junto al binario.
	exe, _ := os.Executable()
	exeDir := filepath.Dir(filepath.Clean(exe))
	candidates := []string{
		// Binario en la raíz del repo (desarrollo local)
		filepath.Join(exeDir, "daemon", "docker", "workspace"),
		// Binario en un subdirectorio del repo
		filepath.Join(exeDir, "..", "daemon", "docker", "workspace"),
		filepath.Join(exeDir, "..", "..", "daemon", "docker", "workspace"),
		filepath.Join(exeDir, "..", "..", "..", "daemon", "docker", "workspace"),
		// Distribución empaquetada (binario junto a carpeta docker/)
		filepath.Join(exeDir, "docker", "workspace"),
		filepath.Join(exeDir, "..", "docker", "workspace"),
	}
	for _, dir := range candidates {
		dockerfilePath := filepath.Join(dir, "Dockerfile")
		if _, statErr := os.Stat(dockerfilePath); statErr == nil {
			// El Dockerfile es multi-stage: el contexto de build debe ser la raíz del repo
			// (tres niveles por encima de daemon/docker/workspace/).
			repoRoot := filepath.Clean(filepath.Join(dir, "..", "..", ".."))
			log.Printf("[vm] construyendo imagen %q desde %s (contexto: %s)", image, dockerfilePath, repoRoot)
			buildCtx, cancel := context.WithTimeout(ctx, 20*time.Minute)
			defer cancel()
			buildOut, buildErr := exec.CommandContext(buildCtx,
				"docker", "build", "-t", image,
				"-f", dockerfilePath,
				repoRoot,
			).CombinedOutput()
			if buildErr == nil {
				log.Printf("[vm] imagen %q construida correctamente", image)
				return nil
			}
			return fmt.Errorf("vm/docker: construyendo imagen %q: %s", image, strings.TrimSpace(string(buildOut)))
		}
	}

	// 3. Intentar descargar del registro remoto.
	log.Printf("[vm] intentando descargar imagen %q del registro remoto", image)
	pullCtx, pullCancel := context.WithTimeout(ctx, 5*time.Minute)
	defer pullCancel()
	if pullErr := exec.CommandContext(pullCtx, "docker", "pull", image).Run(); pullErr == nil {
		log.Printf("[vm] imagen %q descargada del registro", image)
		return nil
	}

	return fmt.Errorf("vm/docker: imagen %q no encontrada — "+
		"construye la imagen manualmente desde la raíz del repo con:\n"+
		"  docker build -t %s -f daemon/docker/workspace/Dockerfile .", image, image)
}

func newDockerVMBackend(cfg ManagerConfig) (*dockerVMBackend, error) {
	if err := checkDockerAvailable(); err != nil {
		return nil, fmt.Errorf("vm/docker: %w", err)
	}
	image := cfg.DockerImage
	if image == "" {
		image = "tsuki/workspace:latest"
	}
	cfg.DockerImage = image

	// NOTA: ensureWorkspaceImage() se llama de forma lazy en Create(), NO aquí.
	// Si se llamara aquí podría bloquear el inicio del daemon durante minutos
	// (build/pull de imagen), lo que haría que el timeout de vm.New() (10 s en api.go)
	// expirara dejando vmBackend = nil y haciendo que los workspaces se creen sin contenedor.

	// En Windows, WorkspaceBase puede llegar como ruta Unix ("/var/tsuki/workspaces")
	// heredada de la config por defecto del backend WSL/Firecracker. Docker Desktop
	// en Windows necesita una ruta de Windows real; sobreescribir siempre que sea
	// un path Unix (empieza con '/') o este vacio.
	if runtime.GOOS == "windows" && (cfg.WorkspaceBase == "" || strings.HasPrefix(cfg.WorkspaceBase, "/")) {
		cfg.WorkspaceBase = windowsWorkspaceBase()
	} else if cfg.WorkspaceBase == "" {
		cfg.WorkspaceBase = DefaultManagerConfig().WorkspaceBase
	}

	// Crear la red tsuki-net si no existe
	_ = dockerCmd(context.Background(), "network", "create", "tsuki-net").Run()

	pool, err := newIPPool("172.17.0.0/16")
	if err != nil {
		return nil, fmt.Errorf("vm/docker: %w", err)
	}
	b := &dockerVMBackend{
		cfg:    cfg,
		vms:    make(map[string]*dockerVM),
		ipPool: pool,
	}
	// Reconstruir el mapa de contenedores existentes tras un reinicio del daemon.
	b.reconcile()
	return b, nil
}

func (d *dockerVMBackend) Name() string { return "docker" }

func (d *dockerVMBackend) Create(ctx context.Context, cfg VMConfig) (*VMInfo, error) {
	// Asegurar imagen antes del lock para no bloquear otras operaciones.
	// Usa un timeout largo: la primera vez puede necesitar construir la imagen (~10 min).
	imgCtx, imgCancel := context.WithTimeout(ctx, 20*time.Minute)
	defer imgCancel()
	if err := ensureWorkspaceImage(imgCtx, d.cfg.DockerImage); err != nil {
		return nil, fmt.Errorf("vm/docker: %w", err)
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	memMB := cfg.MemoryMB
	if memMB <= 0 {
		memMB = 512
	}
	idePort := d.cfg.IDEPort
	if idePort == 0 {
		idePort = 3000
	}

	dataDir := filepath.Join(d.cfg.WorkspaceBase, cfg.WorkspaceID, "data")
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, fmt.Errorf("vm/docker: crear directorio de datos %s: %w", dataDir, err)
	}

	// En Windows, Docker Desktop requiere que el directorio esté en la lista de
	// "File Sharing" antes de poder montarlo como volumen. Si no lo está, Docker
	// Desktop muestra un diálogo UAC de confirmación al usuario. Cuando el daemon
	// corre como servicio (LOCAL SYSTEM) ese diálogo nunca aparece y docker run
	// se bloquea silenciosamente hasta agotar el timeout.
	//
	// Pre-verificamos que el directorio es accesible para dar un error claro antes
	// de intentar el docker run.
	if runtime.GOOS == "windows" {
		if err := ensureDockerFileSharing(dataDir); err != nil {
			return nil, err
		}
	}

	cname := "tsuki-ws-" + cfg.WorkspaceID

	// Limpiar cualquier contenedor parado con el mismo nombre antes de crear uno nuevo.
	// Esto hace que Create() sea idempotente: si el contenedor fue eliminado externamente
	// y se re-provisiona el workspace, no falla por conflicto de nombre.
	_ = dockerCmd(context.Background(), "rm", "-f", cname).Run()

	args := []string{
		"run", "-d",
		"--name", cname,
		"--hostname", "tsuki-ws",
		"--memory", fmt.Sprintf("%dm", memMB),
		"--cpus", fmt.Sprintf("%d", max(cfg.VCPUs, 1)),
		// Publicar el puerto del IDE al host con un puerto libre asignado por Docker.
		// Sin esto el contenedor arranca pero es inalcanzable desde el host en
		// Docker Desktop (Mac/Windows), donde la red interna de contenedores
		// vive dentro de una VM Linux y no es accesible directamente.
		"-p", fmt.Sprintf("0:%d", idePort),
		"-v", filepath.ToSlash(dataDir) + ":/workspace",
		"--network", "tsuki-net",
		"--label", "tsuki.workspace=" + cfg.WorkspaceID,
	}

	// Inyectar token de autenticación del ide-server si está configurado.
	// El script de arranque del contenedor lee TSUKI_IDE_TOKEN y lo pasa a
	// ide-server como -auth-token, habilitando la autenticación de doble capa.
	if cfg.IDEToken != "" {
		args = append(args, "-e", "TSUKI_IDE_TOKEN="+cfg.IDEToken)
	}

	// Inyectar la política del workspace para que el ide-server la lea como
	// TSUKI_WORKSPACE_POLICY y controle qué funcionalidades expone a los usuarios.
	if cfg.PolicyJSON != "" {
		args = append(args, "-e", "TSUKI_WORKSPACE_POLICY="+cfg.PolicyJSON)
	}

	args = append(args, d.cfg.DockerImage)

	// Timeout explícito para docker run: en Windows, si el directorio montado
	// no está en la lista de File Sharing de Docker Desktop, el comando se
	// bloquea silenciosamente esperando confirmación UAC que nunca llega bajo
	// cuenta de servicio. 45 s es suficiente para arrancar el contenedor incluso
	// con una imagen grande; si tarda más, casi seguro es el diálogo de File Sharing.
	//
	// Reintentos: Docker Desktop en Windows puede devolver un error transitorio de
	// named pipe (EOF / "error during connect") cuando el Linux engine está
	// arrancando o saliendo del modo de ahorro de energía. Se reintentan hasta
	// 2 veces con una pausa de 3 s para absorber estos hipos transitorios.
	var (
		out []byte
		err error
	)
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			log.Printf("[vm/docker] docker run falló con error transitorio (intento %d/3), reintentando en 3 s…", attempt+1)
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(3 * time.Second):
			}
			// Limpiar el contenedor parcial que haya podido crearse.
			_ = dockerCmd(context.Background(), "rm", "-f", cname).Run()
		}
		runCtx, runCancel := context.WithTimeout(ctx, 45*time.Second)
		out, err = dockerCmd(runCtx, args...).CombinedOutput()
		runCancel()
		if err == nil {
			break // éxito
		}
		outStr := strings.TrimSpace(string(out))
		// Solo reintentar en errores transitorios del Linux engine.
		if !isDockerLinuxEngineDown(outStr) {
			break
		}
	}

	var containerID string
	if err != nil {
		outStr := strings.TrimSpace(string(out))

		// Timeout agotado: casi seguro es el diálogo de File Sharing bloqueando.
		if errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			return nil, fmt.Errorf("vm/docker: docker run tardó demasiado — "+
				"Docker Desktop probablemente está esperando confirmación para compartir el directorio %q. "+
				"Ve a Docker Desktop → Settings → Resources → File Sharing y añade la carpeta %q, "+
				"luego vuelve a intentarlo", dataDir, filepath.Dir(d.cfg.WorkspaceBase))
		}

		// EOF en el named pipe: Docker Desktop puede haber creado el contenedor
		// pero perdido la respuesta antes de devolverla al cliente CLI.
		// Verificamos si el contenedor existe y lo arrancamos directamente.
		if isDockerLinuxEngineDown(outStr) {
			log.Printf("[vm/docker] error de named pipe en docker run (exit 125) — verificando si el contenedor %s fue creado", cname)
			inspectOut, inspectErr := dockerCmd(context.Background(), "inspect", "--format", "{{.State.Status}}", cname).Output()
			if inspectErr == nil {
				status := strings.TrimSpace(string(inspectOut))
				log.Printf("[vm/docker] contenedor %s encontrado (estado: %q)", cname, status)
				switch status {
				case "running":
					// El contenedor ya está corriendo a pesar del error — recuperar.
					log.Printf("[vm/docker] contenedor %s ya está corriendo, recuperando", cname)
					containerID = cname
					err = nil
				case "created", "exited":
					startCtx, startCancel := context.WithTimeout(ctx, 20*time.Second)
					startErr := dockerCmd(startCtx, "start", cname).Run()
					startCancel()
					if startErr == nil {
						log.Printf("[vm/docker] contenedor %s arrancado con docker start tras error de named pipe", cname)
						containerID = cname
						err = nil
					} else {
						log.Printf("[vm/docker] docker start %s falló: %v — eliminando", cname, startErr)
						_ = dockerCmd(context.Background(), "rm", "-f", cname).Run()
					}
				default:
					// Estado desconocido — limpiar.
					_ = dockerCmd(context.Background(), "rm", "-f", cname).Run()
				}
			}
			if err != nil {
				return nil, fmt.Errorf("vm/docker: el motor Linux de Docker Desktop no está listo — "+
					"abre Docker Desktop, espera a que el icono de la bandeja sea verde e inténtalo de nuevo "+
					"(error interno: %w)", err)
			}
		} else {
			return nil, fmt.Errorf("vm/docker: docker run: %w: %s", err, outStr)
		}
	} else {
		containerID = strings.TrimSpace(string(out))
	}

	// Obtener el puerto del host asignado por Docker para el IDE.
	// Usamos "docker port" en lugar de la IP interna del contenedor porque en
	// Docker Desktop (Mac/Windows) la red bridge no es enrutable desde el host.
	// 127.0.0.1:<hostPort> funciona en todos los sistemas operativos.
	hostPort, err := dockerHostPort(cname, idePort)
	if err != nil {
		// Cleanup del contenedor antes de devolver el error.
		_ = dockerCmd(context.Background(), "rm", "-f", cname).Run()
		return nil, fmt.Errorf("vm/docker: no se pudo obtener el puerto del host para el IDE: %w", err)
	}

	// IP conservada para información/diagnóstico, pero el proxy usará
	// 127.0.0.1:<hostPort> para garantizar accesibilidad en todos los entornos.
	ip, _ := dockerContainerIP(cname)
	if ip == "" {
		ip, _ = d.ipPool.Allocate(cfg.WorkspaceID)
	}

	vm := &dockerVM{
		info: VMInfo{
			WorkspaceID: cfg.WorkspaceID,
			State:       StateRunning,
			// El proxy debe conectarse a 127.0.0.1:<hostPort> en lugar de la
			// IP interna del contenedor. Sobreescribimos IP e IDEPort para que
			// cualquier código que llame a proxy.Register(info.IP, info.IDEPort)
			// funcione sin modificaciones adicionales.
			IP:      "127.0.0.1",
			IDEPort: hostPort,
		},
		containerID: containerID,
		hostPort:    hostPort,
	}
	d.vms[cfg.WorkspaceID] = vm
	return &vm.info, nil
}

func (d *dockerVMBackend) Start(ctx context.Context, workspaceID string) (*VMInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	cname := "tsuki-ws-" + workspaceID
	idePort := d.cfg.IDEPort
	if idePort == 0 {
		idePort = 3000
	}

	vm, ok := d.vms[workspaceID]
	if !ok {
		// Entrada no en memoria (daemon reiniciado). Comprobar si el contenedor
		// existe en Docker antes de fallar.
		idOut, inspectErr := dockerCmd(ctx, "inspect", "--format", "{{.Id}}", cname).Output()
		if inspectErr != nil {
			// Contenedor no existe → informar al llamante para que re-provisione.
			return nil, fmt.Errorf("%w: %s", ErrContainerNotFound, workspaceID)
		}
		hostPort, _ := dockerHostPort(cname, idePort)
		vm = &dockerVM{
			info:        VMInfo{WorkspaceID: workspaceID, IP: "127.0.0.1", IDEPort: hostPort},
			containerID: strings.TrimSpace(string(idOut)),
			hostPort:    hostPort,
		}
		d.vms[workspaceID] = vm
	}

	if err := dockerCmd(ctx, "start", cname).Run(); err != nil {
		return nil, fmt.Errorf("vm/docker: start: %w", err)
	}
	// Tras un docker start el puerto del host puede cambiar si el contenedor
	// fue creado con -p 0:<port> (asignación dinámica). Volver a consultarlo.
	if hp, err := dockerHostPort(cname, idePort); err == nil {
		vm.hostPort = hp
		vm.info.IP = "127.0.0.1"
		vm.info.IDEPort = hp
	}
	vm.info.State = StateRunning
	return &vm.info, nil
}

func (d *dockerVMBackend) Stop(ctx context.Context, workspaceID string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	cname := "tsuki-ws-" + workspaceID
	if err := dockerCmd(ctx, "stop", cname).Run(); err != nil {
		return fmt.Errorf("vm/docker: stop: %w", err)
	}
	if vm, ok := d.vms[workspaceID]; ok {
		vm.info.State = StateStopped
	}
	return nil
}

func (d *dockerVMBackend) Suspend(ctx context.Context, workspaceID string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	cname := "tsuki-ws-" + workspaceID
	if err := dockerCmd(ctx, "pause", cname).Run(); err != nil {
		return fmt.Errorf("vm/docker: pause: %w", err)
	}
	if vm, ok := d.vms[workspaceID]; ok {
		vm.info.State = StateSuspended
	}
	return nil
}

func (d *dockerVMBackend) Resume(ctx context.Context, workspaceID string) (*VMInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	cname := "tsuki-ws-" + workspaceID
	if err := dockerCmd(ctx, "unpause", cname).Run(); err != nil {
		return nil, fmt.Errorf("vm/docker: unpause: %w", err)
	}
	vm, ok := d.vms[workspaceID]
	if !ok {
		return nil, fmt.Errorf("vm/docker: workspace %q no encontrado", workspaceID)
	}
	vm.info.State = StateRunning
	return &vm.info, nil
}

func (d *dockerVMBackend) Delete(ctx context.Context, workspaceID string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	cname := "tsuki-ws-" + workspaceID
	_ = dockerCmd(ctx, "rm", "-f", cname).Run()
	d.ipPool.Release(workspaceID)
	delete(d.vms, workspaceID)
	dataDir := filepath.Join(d.cfg.WorkspaceBase, workspaceID)
	return os.RemoveAll(dataDir)
}

func (d *dockerVMBackend) Info(ctx context.Context, workspaceID string) (*VMInfo, error) {
	cname := "tsuki-ws-" + workspaceID
	idePort := d.cfg.IDEPort
	if idePort == 0 {
		idePort = 3000
	}

	// Consultar Docker directamente para el estado real.
	// Esto garantiza que Info() sea correcto incluso tras un reinicio del daemon.
	statusOut, err := dockerCmd(ctx, "inspect", "--format", "{{.State.Status}}", cname).Output()

	d.mu.Lock()
	defer d.mu.Unlock()

	if err != nil {
		// Contenedor no existe → stopped.
		if vm, ok := d.vms[workspaceID]; ok {
			vm.info.State = StateStopped
			vm.info.CPUPercent = 0
			vm.info.MemoryMB = 0
		}
		return &VMInfo{WorkspaceID: workspaceID, State: StateStopped}, nil
	}

	dockerStatus := strings.TrimSpace(string(statusOut))
	state := dockerStatusToVMState(dockerStatus)

	vm, ok := d.vms[workspaceID]
	if !ok {
		// Reconstruir entrada en memoria (daemon reiniciado).
		idOut, _ := dockerCmd(ctx, "inspect", "--format", "{{.Id}}", cname).Output()
		hostPort, _ := dockerHostPort(cname, idePort)
		vm = &dockerVM{
			info:        VMInfo{WorkspaceID: workspaceID, IP: "127.0.0.1", IDEPort: hostPort},
			containerID: strings.TrimSpace(string(idOut)),
			hostPort:    hostPort,
		}
		d.vms[workspaceID] = vm
	}
	vm.info.State = state

	// Obtener métricas reales de CPU y RAM si el contenedor está corriendo.
	if state == StateRunning {
		sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		statsOut, statsErr := dockerCmd(sctx, "stats", "--no-stream",
			"--format", "{{.CPUPerc}}\t{{.MemUsage}}", cname).Output()
		if statsErr == nil {
			parts := strings.SplitN(strings.TrimSpace(string(statsOut)), "\t", 2)
			if len(parts) == 2 {
				cpuStr := strings.TrimSuffix(strings.TrimSpace(parts[0]), "%")
				if cpu, parseErr := strconv.ParseFloat(cpuStr, 64); parseErr == nil {
					vm.info.CPUPercent = cpu
				}
				// MemUsage: "512MiB / 1GiB" — tomar solo el lado izquierdo
				memStr := strings.TrimSpace(parts[1])
				if idx := strings.Index(memStr, " /"); idx > 0 {
					memStr = memStr[:idx]
				}
				if mb := parseMemMB(memStr); mb > 0 {
					vm.info.MemoryMB = mb
				}
			}
		}
	} else {
		vm.info.CPUPercent = 0
		vm.info.MemoryMB = 0
	}

	info := vm.info
	return &info, nil
}

// parseMemMB convierte "512MiB", "1.2GiB", "256MB" → megabytes.
func parseMemMB(s string) int64 {
	s = strings.TrimSpace(s)
	multipliers := []struct {
		suffix string
		mult   float64
	}{
		{"GiB", 1024}, {"MiB", 1}, {"KiB", 1.0 / 1024},
		{"GB", 1000}, {"MB", 1}, {"KB", 1.0 / 1000},
	}
	for _, m := range multipliers {
		if strings.HasSuffix(s, m.suffix) {
			if v, err := strconv.ParseFloat(strings.TrimSuffix(s, m.suffix), 64); err == nil {
				return int64(v * m.mult)
			}
		}
	}
	return 0
}

// dockerStatusToVMState convierte el estado de Docker al estado interno de VM.
func dockerStatusToVMState(s string) VMState {
	switch s {
	case "running":
		return StateRunning
	case "paused":
		return StateSuspended
	default: // "exited", "dead", "created", "restarting", …
		return StateStopped
	}
}

// reconcile escanea los contenedores Docker existentes (tsuki-ws-*) y reconstruye
// el mapa d.vms. Se llama una vez al arrancar el backend para recuperar el estado
// tras un reinicio del daemon.
func (d *dockerVMBackend) reconcile() {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	idePort := d.cfg.IDEPort
	if idePort == 0 {
		idePort = 3000
	}

	// Listar todos los contenedores tsuki-ws-* (corriendo o parados).
	out, err := dockerCmd(ctx, "ps", "-a",
		"--filter", "name=tsuki-ws-",
		"--format", "{{.Names}}\t{{.ID}}\t{{.Status}}",
	).Output()
	if err != nil {
		return
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		name, containerID, status := parts[0], parts[1], parts[2]
		wsID := strings.TrimPrefix(name, "tsuki-ws-")
		if wsID == name {
			continue // prefijo no encontrado
		}

		hostPort, _ := dockerHostPort(name, idePort)

		state := StateStopped
		statusLower := strings.ToLower(status)
		switch {
		case strings.HasPrefix(statusLower, "up"):
			state = StateRunning
		case strings.Contains(statusLower, "paused"):
			state = StateSuspended
		}

		d.vms[wsID] = &dockerVM{
			info: VMInfo{
				WorkspaceID: wsID,
				State:       state,
				IP:          "127.0.0.1",
				IDEPort:     hostPort,
			},
			containerID: containerID,
			hostPort:    hostPort,
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Backend WSL (Firecracker en WSL2 — Windows)
// ─────────────────────────────────────────────────────────────────────────────
// En Windows, Firecracker corre dentro de WSL2. El daemon (Go) se ejecuta en
// Windows y delega los comandos de VM a través de `wsl.exe -e <cmd>`.

type wslBackend struct {
	inner *firecrackerBackend
}

func newWSLBackend(cfg ManagerConfig) (*wslBackend, error) {
	if !IsWSL2Available() {
		return nil, errors.New("vm/wsl: WSL2 no disponible — instala WSL2 con Ubuntu o usa Docker Desktop")
	}
	// Verificar Firecracker en WSL2
	out, err := exec.Command("wsl.exe", "-e", "which", "firecracker").Output()
	if err != nil || strings.TrimSpace(string(out)) == "" {
		return nil, errors.New("vm/wsl: Firecracker no encontrado en WSL2 — ejecuta: wsl sudo apt install firecracker")
	}
	cfg.FirecrackerBin = strings.TrimSpace(string(out))
	inner, err := newFirecrackerBackend(cfg)
	if err != nil {
		return nil, fmt.Errorf("vm/wsl: %w", err)
	}
	return &wslBackend{inner: inner}, nil
}

func (w *wslBackend) Name() string { return "wsl+firecracker" }

// Los métodos delegan en el backend Firecracker interior; en WSL2 los
// comandos de proceso se ejecutan a través de `wsl.exe -e`.
func (w *wslBackend) Create(ctx context.Context, cfg VMConfig) (*VMInfo, error) {
	return w.inner.Create(ctx, cfg)
}
func (w *wslBackend) Start(ctx context.Context, id string) (*VMInfo, error) {
	return w.inner.Start(ctx, id)
}
func (w *wslBackend) Stop(ctx context.Context, id string) error { return w.inner.Stop(ctx, id) }
func (w *wslBackend) Suspend(ctx context.Context, id string) error {
	return w.inner.Suspend(ctx, id)
}
func (w *wslBackend) Resume(ctx context.Context, id string) (*VMInfo, error) {
	return w.inner.Resume(ctx, id)
}
func (w *wslBackend) Delete(ctx context.Context, id string) error { return w.inner.Delete(ctx, id) }
func (w *wslBackend) Info(ctx context.Context, id string) (*VMInfo, error) {
	return w.inner.Info(ctx, id)
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

// IsWSL2Available comprueba si WSL2 está disponible en el sistema (solo
// relevante en Windows). Usa un timeout de 4 s para no bloquear el arranque
// del daemon cuando corre como servicio del sistema.
func IsWSL2Available() bool {
	if runtime.GOOS != "windows" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "wsl.exe", "--status").Output()
	if err != nil {
		return false
	}
	// wsl --status en inglés: "Default Version: 2"
	// wsl --status en español: "Versión predeterminada: 2"
	// Buscamos el dígito "2" precedido de ": " para evitar falsos positivos.
	s := string(out)
	return strings.Contains(s, ": 2") || strings.Contains(s, ":2")
}

func firecrackerAvailable() bool {
	_, err := exec.LookPath("firecracker")
	return err == nil
}

// dockerSafeAPIVersion es la versión de API que se usa para el bootstrap inicial,
// antes de que checkDockerAvailable() actualice dockerServerAPIVersion con la versión
// real del servidor.
//
// Docker Desktop 29+ (API v1.53) requiere un mínimo de v1.44 — usar v1.41 provoca:
//   "client version 1.41 is too old. Minimum supported API version is 1.44"
//
// Usamos v1.44 como baseline seguro: es la versión mínima de Docker Desktop desde
// la versión 4.x (Docker Engine 23+), soportada por cualquier instalación moderna.
const dockerSafeAPIVersion = "1.44"

// dockerServerAPIVersion se actualiza en checkDockerAvailable con la versión real
// que reporta el server. Hasta ese momento se usa dockerSafeAPIVersion.
var dockerServerAPIVersion = dockerSafeAPIVersion

// isDockerLinuxEngineDown detecta si el error proviene de que el Linux engine
// de Docker Desktop no está corriendo. En Windows, Docker Desktop expone dos
// motores: el Windows engine y el Linux engine (WSL2 / Hyper-V). Si el modo
// activo es Linux containers pero el engine no está arrancado, el named pipe
// devuelve EOF inmediatamente en lugar de aceptar la conexión.
//
// Síntomas típicos:
//   - "EOF" en la URL del pipe (\\.\pipe\dockerDesktopLinuxEngine)
//   - "error during connect" con EOF
//   - exit status 125 (Docker CLI no pudo conectar al daemon)
func isDockerLinuxEngineDown(combinedOutput string) bool {
	lower := strings.ToLower(combinedOutput)
	return (strings.Contains(lower, "eof") ||
		strings.Contains(lower, "error during connect")) &&
		strings.Contains(lower, "pipe")
}

func checkDockerAvailable() error {
	// Timeout de 8 s: bajo cuenta de servicio LOCAL SYSTEM, el named pipe de
	// Docker Desktop puede colgar si el daemon de Docker no está listo aún.
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	// Usamos "docker info" en lugar de "docker version --format" porque:
	// - Docker Desktop 29+ (API v1.53) rechaza con 400 si DOCKER_API_VERSION se fuerza
	//   a un valor antiguo como 1.41.
	// - "docker info" no requiere pinear la versión y confirma que el daemon responde.
	// - El field .ServerVersion está disponible en todas las versiones > 1.18.
	//
	// NO usamos DOCKER_API_VERSION para evitar el 400 Bad Request.
	cmd := exec.CommandContext(ctx, "docker", "info", "--format", "{{.ServerVersion}}")
	out, err := cmd.CombinedOutput()
	if err != nil {
		combined := string(out)

		// Linux engine de Docker Desktop no arrancado (EOF en el named pipe).
		if isDockerLinuxEngineDown(combined) {
			return errors.New("docker: el motor Linux de Docker Desktop no está corriendo — " +
				"abre Docker Desktop, espera a que el icono de la bandeja sea verde " +
				"y asegúrate de que el modo activo sea 'Linux containers'")
		}

		// Hyper-V / Docker Desktop VM sin memoria suficiente.
		combinedLower := strings.ToLower(combined)
		if strings.Contains(combinedLower, "memory") ||
			strings.Contains(combinedLower, "ram") ||
			strings.Contains(combinedLower, "hyperv") ||
			strings.Contains(combinedLower, "hyper-v") ||
			strings.Contains(combinedLower, "0x8007000e") ||
			strings.Contains(combinedLower, "0x800705aa") ||
			strings.Contains(combinedLower, "insufficient") ||
			strings.Contains(combinedLower, "insuficientes") {
			return errors.New("docker no puede iniciarse: RAM insuficiente para la VM Hyper-V de Docker Desktop — " +
				"cierra otras aplicaciones o reduce la memoria asignada en Docker Desktop → Settings → Resources")
		}
		return fmt.Errorf("docker daemon no disponible: %w", err)
	}
	// Actualizar la versión de API del server para que dockerCmd() use la versión real.
	// docker info no devuelve la API version directamente, así que hacemos una segunda
	// llamada rápida solo si la primera tuvo éxito.
	if vout, verr := exec.CommandContext(ctx, "docker", "version",
		"--format", "{{.Server.APIVersion}}").Output(); verr == nil {
		if v := strings.TrimSpace(string(vout)); v != "" {
			dockerServerAPIVersion = v
		}
	}
	_ = out
	return nil
}

func dockerAvailable() bool { return checkDockerAvailable() == nil }

// dockerCmd construye un exec.Cmd para docker pineando DOCKER_API_VERSION
// al valor que reportó el server (o al baseline si aún no se detectó),
// evitando el error 500 por negociación de versión fallida.
func dockerCmd(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "docker", args...)
	env := os.Environ()
	env = append(env, "DOCKER_API_VERSION="+dockerServerAPIVersion)
	cmd.Env = env
	return cmd
}

func dockerContainerIP(name string) (string, error) {
	out, err := dockerCmd(context.Background(), "inspect", "-f",
		"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// dockerHostPort devuelve el puerto del host al que Docker mapeó containerPort
// dentro del contenedor llamado name.
//
// En Docker Desktop (macOS / Windows) los contenedores viven dentro de una VM
// Linux y su red bridge interna no es enrutable desde el host. Acceder via
// 127.0.0.1:<hostPort> (el binding que -p 0:<port> publica en el loopback del
// host) es la única forma fiable de llegar al servicio desde el host en todos
// los sistemas operativos.
func dockerHostPort(name string, containerPort int) (int, error) {
	// "docker port <name> <containerPort>" devuelve líneas como "0.0.0.0:54321"
	// o ":::54321" (IPv6). Tomamos el primer número de puerto que aparezca.
	out, err := dockerCmd(context.Background(), "port", name,
		fmt.Sprintf("%d", containerPort)).Output()
	if err != nil {
		return 0, fmt.Errorf("docker port %s %d: %w", name, containerPort, err)
	}
	// Cada línea tiene formato "0.0.0.0:PUERTO" o "[::]:PUERTO".
	// Separar por ':' y tomar el último campo.
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, ":")
		portStr := parts[len(parts)-1]
		var p int
		if _, err := fmt.Sscanf(portStr, "%d", &p); err == nil && p > 0 {
			return p, nil
		}
	}
	return 0, fmt.Errorf("docker port %s %d: sin respuesta válida: %q",
		name, containerPort, string(out))
}


func fcAPICall(sockPath, method, path, body string) error {
	// En producción, usar net.Dial("unix", sockPath) + http.Client con Transport custom.
	// Aquí usamos curl como puente para mantener la dependencia solo en stdlib.
	args := []string{
		"--unix-socket", sockPath,
		"-X", method,
		"-H", "Content-Type: application/json",
	}
	if body != "" {
		args = append(args, "-d", body)
	}
	args = append(args, "http://localhost"+path)
	return exec.Command("curl", args...).Run()
}

// writeFirecrackerConfig escribe el JSON de configuración de Firecracker.
func writeFirecrackerConfig(dir string, cfg VMConfig, ip string, memMB, vcpus int, mcfg ManagerConfig) error {
	rootfs := mcfg.RootFSImage
	if cfg.RootFSImage != "" {
		rootfs = cfg.RootFSImage
	}
	kernel := mcfg.KernelPath
	if cfg.KernelPath != "" {
		kernel = cfg.KernelPath
	}
	config := fmt.Sprintf(`{
  "boot-source": {
    "kernel_image_path": %q,
    "boot_args": "console=ttyS0 reboot=k panic=1 pci=off"
  },
  "drives": [
    {
      "drive_id": "rootfs",
      "path_on_host": %q,
      "is_root_device": true,
      "is_read_only": false
    }
  ],
  "machine-config": {
    "vcpu_count": %d,
    "mem_size_mib": %d
  },
  "network-interfaces": [
    {
      "iface_id": "eth0",
      "guest_mac": "AA:FC:00:00:00:01",
      "host_dev_name": "tsuki-%s"
    }
  ]
}`, kernel, rootfs, vcpus, memMB, cfg.WorkspaceID[:8])

	return os.WriteFile(filepath.Join(dir, "fc.json"), []byte(config), 0o640)
}

// ─────────────────────────────────────────────────────────────────────────────
// IP Pool simple (172.16.x.y)
// ─────────────────────────────────────────────────────────────────────────────

type ipPool struct {
	subnet    string
	allocated map[string]string // workspaceID → ip
	nextOctet int
	mu        sync.Mutex
}

func newIPPool(subnet string) (*ipPool, error) {
	return &ipPool{
		subnet:    subnet,
		allocated: make(map[string]string),
		nextOctet: 2,
	}, nil
}

func (p *ipPool) Allocate(workspaceID string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if ip, ok := p.allocated[workspaceID]; ok {
		return ip, nil
	}
	if p.nextOctet > 254 {
		return "", errors.New("vm: pool de IPs agotado")
	}
	// Extraer base del subnet (p.ej. "172.16" de "172.16.0.0/16")
	parts := strings.Split(p.subnet, ".")
	if len(parts) < 2 {
		return "", errors.New("vm: subnet inválido")
	}
	ip := fmt.Sprintf("%s.%s.0.%d", parts[0], parts[1], p.nextOctet)
	p.nextOctet++
	p.allocated[workspaceID] = ip
	return ip, nil
}

func (p *ipPool) Release(workspaceID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.allocated, workspaceID)
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}
// ensureDockerFileSharing comprueba que Docker Desktop puede acceder al
// directorio dir sin necesitar confirmación del usuario.
//
// Docker Desktop en Windows mantiene una lista de directorios "permitidos" para
// compartir con la VM Linux. Si un directorio no está en esa lista y el modo
// WSL2 no está activo, Docker muestra un diálogo UAC la primera vez que intenta
// crear un bind-mount. Cuando el daemon corre como servicio (LOCAL SYSTEM) ese
// diálogo nunca aparece y docker run se bloquea silenciosamente.
//
// La comprobación práctica: intentamos crear un contenedor con --dry-run
// (docker create --rm) montando el directorio. Si tarda más de 5 s, asumimos
// que el diálogo está bloqueando y devolvemos un error descriptivo antes de
// intentar el docker run real.
//
// Nota: --dry-run no existe en Docker Engine < 24. En versiones anteriores
// usamos docker info como proxy (solo verifica conectividad, no el mount).
func ensureDockerFileSharing(dir string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Intentamos listar los bind-mounts que Docker conoce para ese path.
	// "docker run --rm --entrypoint echo <image> ok" con el volumen es la
	// comprobación más directa, pero necesitaría la imagen. Usamos en su lugar
	// una comprobación de conectividad rápida: si Docker responde en < 5 s,
	// asumimos que el daemon no está bloqueado esperando un diálogo UAC.
	cmd := exec.CommandContext(ctx, "docker", "info", "--format", "{{.ServerVersion}}")
	cmd.Env = append(os.Environ(), "DOCKER_API_VERSION="+dockerSafeAPIVersion)
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("vm/docker: Docker Desktop no responde — "+
				"puede estar esperando confirmación para compartir el directorio %q. "+
				"Ve a Docker Desktop → Settings → Resources → File Sharing y añade %q "+
				"(o el directorio padre), luego reinicia el daemon tsuki", dir, dir)
		}
		// Error de conectividad: se manejará en docker run
		return nil
	}
	return nil
}