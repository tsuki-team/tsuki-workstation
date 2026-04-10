// Package workspaces gestiona el ciclo de vida de los workspaces: creación,
// inicio, suspensión, parada y eliminación. Coordina el backend de datos
// (Store) con el backend de VM.
package workspaces

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/backend"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/vm"
	"github.com/tsuki-ide/tsuki-workstation/daemon/internal/wslog"
)

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

// AccessMethod define cómo los usuarios acceden al workspace.
type AccessMethod string

const (
	AccessWeb    AccessMethod = "web"
	AccessClient AccessMethod = "client"
)

// ProjectMode define si el workspace aloja uno o varios proyectos.
type ProjectMode string

const (
	ModeSingle ProjectMode = "single"
	ModeMulti  ProjectMode = "multi"
)

// WorkspacePolicy define qué características del IDE están habilitadas para
// los usuarios del workspace. Los administradores ven todo; esta política
// solo afecta a los usuarios regulares.
type WorkspacePolicy struct {
	// Experiments
	AllowSandbox     bool `json:"allow_sandbox"`
	AllowGit         bool `json:"allow_git"`
	AllowPackages    bool `json:"allow_packages"`
	AllowExport      bool `json:"allow_export"`
	AllowCollabTools bool `json:"allow_collab_tools"`
	AllowSettings    bool `json:"allow_settings"`
	// Terminal
	AllowTerminal  bool `json:"allow_terminal"`
	RestrictedShell bool `json:"restricted_shell"` // usa tsuki-shell en vez de bash/zsh
	// Screenshots
	ScreenshotsEnabled bool `json:"screenshots_enabled"` // permite capturas desde el panel admin
}

// DefaultPolicy devuelve una política permisiva (todo habilitado).
func DefaultPolicy() WorkspacePolicy {
	return WorkspacePolicy{
		AllowSandbox:       true,
		AllowGit:           true,
		AllowPackages:      true,
		AllowExport:        true,
		AllowCollabTools:   true,
		AllowSettings:      true,
		AllowTerminal:      true,
		RestrictedShell:    true, // por defecto siempre restricted
		ScreenshotsEnabled: false, // opt-in
	}
}

// ProjectConfig parametriza el proyecto tsuki dentro del workspace.
type ProjectConfig struct {
	Mode     ProjectMode `json:"mode"`
	Board    string      `json:"board"`
	Language string      `json:"language"` // go | python | cpp | ino
	Packages []string    `json:"packages"`
}

// VMResourceConfig especifica los recursos de la VM.
type VMResourceConfig struct {
	MemoryMB  int  `json:"memory_mb"`
	VCPUs     int  `json:"vcpus"`
	DiskGB    int  `json:"disk_gb"`
	Encrypted bool `json:"encrypted"`
}

// Workspace representa un workspace completo.
type Workspace struct {
	ID             string           `json:"id"`
	Name           string           `json:"name"`
	Description    string           `json:"description,omitempty"`
	Users          []string         `json:"users"`
	Groups         []string         `json:"groups"`
	AccessMethods  []AccessMethod   `json:"access_methods"`
	Project        ProjectConfig    `json:"project"`
	VM             VMResourceConfig `json:"vm"`
	VMState        vm.VMState       `json:"vm_state"`
	VMIP           string           `json:"vm_ip,omitempty"`
	ActiveSessions int              `json:"active_sessions"`
	IDEToken       string           `json:"ide_token"`  // token para autenticar el ide-server (TSUKI_IDE_TOKEN)
	Policy         WorkspacePolicy  `json:"policy"`
	CreatedAt      time.Time        `json:"created_at"`
}

// CreateRequest es la petición de creación de workspace.
type CreateRequest struct {
	Name          string           `json:"name"`
	Description   string           `json:"description,omitempty"`
	Users         []string         `json:"users"`
	Groups        []string         `json:"groups"`
	AccessMethods []AccessMethod   `json:"access_methods"`
	Project       ProjectConfig    `json:"project"`
	VM            VMResourceConfig `json:"vm"`
	Policy        WorkspacePolicy  `json:"policy"`
}

// ─────────────────────────────────────────────────────────────────────────────
// Errores
// ─────────────────────────────────────────────────────────────────────────────

var (
	ErrWorkspaceNotFound = errors.New("workspaces: workspace no encontrado")
	ErrWorkspaceExists   = errors.New("workspaces: ya existe un workspace con ese nombre")
	ErrVMAlreadyRunning  = errors.New("workspaces: la VM ya está en ejecución")
	ErrVMNotRunning      = errors.New("workspaces: la VM no está en ejecución")
)

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

// Service gestiona workspaces.
type Service struct {
	store     backend.Store
	vmBackend vm.Backend
	vmMu      sync.Mutex // protege el acceso a vmBackend para lazy init
	vmBaseCfg vm.ManagerConfig
	log       func(level wslog.Level, op, workspaceID, msg string)
}

// New crea un Service de workspaces.
func New(store backend.Store, vmBackend vm.Backend, vmBaseCfg vm.ManagerConfig) *Service {
	return &Service{
		store:     store,
		vmBackend: vmBackend,
		vmBaseCfg: vmBaseCfg,
		log:       func(_ wslog.Level, _, _, _ string) {}, // noop por defecto
	}
}

// backend devuelve el backend de VM. Si es nil, intenta inicializarlo de forma
// lazy (útil cuando Docker no estaba listo al arrancar el daemon).
func (s *Service) backend() vm.Backend {
	s.vmMu.Lock()
	defer s.vmMu.Unlock()
	if s.vmBackend != nil {
		return s.vmBackend
	}
	// Intentar inicializar ahora que quizás Docker ya está disponible.
	b, err := vm.New(s.vmBaseCfg)
	if err != nil {
		log.Printf("[workspaces] lazy init VM backend: %v", err)
		return nil
	}
	log.Printf("[workspaces] VM backend inicializado de forma lazy (backend: %s)", b.Name())
	s.vmBackend = b
	return b
}

// WithLogger conecta un buffer de logs de operaciones al servicio.
func (s *Service) WithLogger(fn func(level wslog.Level, op, workspaceID, msg string)) *Service {
	s.log = fn
	return s
}

// ─────────────────────────────────────────────────────────────────────────────
// CRUD
// ─────────────────────────────────────────────────────────────────────────────

// Create crea un nuevo workspace y provisiona su VM.
func (s *Service) Create(ctx context.Context, req CreateRequest) (*Workspace, error) {
	// Comprobar nombre duplicado
	ids, _ := s.store.SMembers(ctx, "workspaces:index")
	for _, id := range ids {
		raw, _ := s.store.Get(ctx, "workspaces:"+id+":meta")
		if raw != "" {
			var existing Workspace
			if json.Unmarshal([]byte(raw), &existing) == nil && existing.Name == req.Name {
				return nil, ErrWorkspaceExists
			}
		}
	}

	id := uuid.New().String()
	now := time.Now().UTC()

	if len(req.AccessMethods) == 0 {
		req.AccessMethods = []AccessMethod{AccessWeb, AccessClient}
	}
	if req.VM.MemoryMB == 0 {
		req.VM.MemoryMB = 512
	}
	if req.VM.VCPUs == 0 {
		req.VM.VCPUs = 2
	}
	if req.VM.DiskGB == 0 {
		req.VM.DiskGB = 5
	}
	if req.Policy == (WorkspacePolicy{}) {
		req.Policy = DefaultPolicy()
	}

	ws := &Workspace{
		ID:            id,
		Name:          req.Name,
		Description:   req.Description,
		Users:         req.Users,
		Groups:        req.Groups,
		AccessMethods: req.AccessMethods,
		Project:       req.Project,
		VM:            req.VM,
		VMState:       vm.StateStopped,
		IDEToken:      generateIDEToken(),
		Policy:        req.Policy,
		CreatedAt:     now,
	}

	// Persistir metadatos
	if err := s.saveWorkspace(ctx, ws); err != nil {
		return nil, err
	}

	// Relaciones
	_ = s.store.SAdd(ctx, "workspaces:index", id)
	for _, u := range req.Users {
		_ = s.store.SAdd(ctx, "workspaces:"+id+":users", u)
		_ = s.store.SAdd(ctx, "users:"+u+":workspaces", id)
	}
	for _, g := range req.Groups {
		_ = s.store.SAdd(ctx, "workspaces:"+id+":groups", g)
		_ = s.store.SAdd(ctx, "groups:"+g+":workspaces", id)
	}

	// Provisionar VM — usar backend() para lazy init si Docker no estaba listo al arrancar.
	vmb := s.backend()
	if vmb != nil {
		s.log(wslog.LevelInfo, "create", id,
			fmt.Sprintf("provisionando VM para workspace %q (backend: %s)", req.Name, vmb.Name()))
		policyJSON, _ := json.Marshal(ws.Policy)
		vmInfo, err := vmb.Create(ctx, vm.VMConfig{
			WorkspaceID:   id,
			MemoryMB:      req.VM.MemoryMB,
			VCPUs:         req.VM.VCPUs,
			DiskGB:        req.VM.DiskGB,
			Encrypted:     req.VM.Encrypted,
			BaseDir:       s.vmBaseCfg.WorkspaceBase,
			KernelPath:    s.vmBaseCfg.KernelPath,
			RootFSImage:   s.vmBaseCfg.RootFSImage,
			IDEPort:       s.vmBaseCfg.IDEPort,
			IDEToken:      ws.IDEToken,
			PolicyJSON:    string(policyJSON),
		})
		if err != nil {
			s.log(wslog.LevelError, "create", id,
				fmt.Sprintf("error provisionando VM para %q: %v", req.Name, err))
			// Rollback: eliminar contenedor Docker huérfano (si fue creado antes
			// del error) y luego los datos en Redis.
			_ = vmb.Delete(ctx, id)
			_ = s.deleteWorkspaceData(ctx, id, req.Users, req.Groups)
			return nil, fmt.Errorf("workspaces: provisionar VM: %w", err)
		}
		s.log(wslog.LevelInfo, "create", id,
			fmt.Sprintf("VM provisionada OK — estado: %s  IP: %s", vmInfo.State, vmInfo.IP))
		ws.VMState = vmInfo.State
		ws.VMIP = vmInfo.IP
		_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(vmInfo.State), 0)
		_ = s.store.Set(ctx, "workspaces:"+id+":vm_ip", vmInfo.IP, 0)
	} else {
		s.log(wslog.LevelError, "create", id,
			"VM backend no disponible — workspace creado sin contenedor; inicia Docker e inténtalo de nuevo")
	}
	_ = s.saveWorkspace(ctx, ws)

	return ws, nil
}

// Get carga un workspace por ID.
func (s *Service) Get(ctx context.Context, id string) (*Workspace, error) {
	raw, err := s.store.Get(ctx, "workspaces:"+id+":meta")
	if err != nil || raw == "" {
		return nil, ErrWorkspaceNotFound
	}
	var ws Workspace
	if err := json.Unmarshal([]byte(raw), &ws); err != nil {
		return nil, err
	}
	// Enriquecer con datos de runtime
	vmState, _ := s.store.Get(ctx, "workspaces:"+id+":vm_state")
	if vmState != "" {
		ws.VMState = vm.VMState(vmState)
	}
	vmIP, _ := s.store.Get(ctx, "workspaces:"+id+":vm_ip")
	ws.VMIP = vmIP

	active, _ := s.store.SMembers(ctx, "workspaces:"+id+":active")
	ws.ActiveSessions = len(active)

	users, _ := s.store.SMembers(ctx, "workspaces:"+id+":users")
	ws.Users = users
	groups, _ := s.store.SMembers(ctx, "workspaces:"+id+":groups")
	ws.Groups = groups

	return &ws, nil
}

// List devuelve todos los workspaces. Si username != "" filtra por acceso.
func (s *Service) List(ctx context.Context, username string) ([]*Workspace, error) {
	ids, err := s.store.SMembers(ctx, "workspaces:index")
	if err != nil {
		return nil, err
	}
	var result []*Workspace
	for _, id := range ids {
		ws, err := s.Get(ctx, id)
		if err != nil {
			continue
		}
		if username != "" {
			if !contains(ws.Users, username) {
				// Comprobar grupos
				wsGroups, _ := s.store.SMembers(ctx, "workspaces:"+id+":groups")
				access := false
				for _, g := range wsGroups {
					inGroup, _ := s.store.SIsMember(ctx, "groups:"+g+":members", username)
					if inGroup {
						access = true
						break
					}
				}
				if !access {
					continue
				}
			}
		}
		result = append(result, ws)
	}
	return result, nil
}

// Update modifica los metadatos de un workspace existente (nombre, descripción,
// usuarios, grupos y métodos de acceso). No re-aprovisiona la VM.
func (s *Service) Update(ctx context.Context, id string, req CreateRequest) (*Workspace, error) {
	ws, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}

	// Actualizar usuarios: eliminar los que ya no están, añadir los nuevos
	oldUsers, _ := s.store.SMembers(ctx, "workspaces:"+id+":users")
	for _, u := range oldUsers {
		_ = s.store.SRem(ctx, "users:"+u+":workspaces", id)
	}
	_ = s.store.Del(ctx, "workspaces:"+id+":users")
	for _, u := range req.Users {
		_ = s.store.SAdd(ctx, "workspaces:"+id+":users", u)
		_ = s.store.SAdd(ctx, "users:"+u+":workspaces", id)
	}

	// Actualizar grupos
	oldGroups, _ := s.store.SMembers(ctx, "workspaces:"+id+":groups")
	for _, g := range oldGroups {
		_ = s.store.SRem(ctx, "groups:"+g+":workspaces", id)
	}
	_ = s.store.Del(ctx, "workspaces:"+id+":groups")
	for _, g := range req.Groups {
		_ = s.store.SAdd(ctx, "workspaces:"+id+":groups", g)
		_ = s.store.SAdd(ctx, "groups:"+g+":workspaces", id)
	}

	ws.Name = req.Name
	ws.Description = req.Description
	ws.Users = req.Users
	ws.Groups = req.Groups
	if len(req.AccessMethods) > 0 {
		ws.AccessMethods = req.AccessMethods
	}

	if err := s.saveWorkspace(ctx, ws); err != nil {
		return nil, err
	}
	return ws, nil
}

// Delete elimina un workspace y destruye su VM.
func (s *Service) Delete(ctx context.Context, id string) error {
	ws, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	// Destruir VM (si el backend está disponible)
	if vmb := s.backend(); vmb != nil {
		s.log(wslog.LevelInfo, "delete", id, fmt.Sprintf("eliminando workspace %q y destruyendo VM", ws.Name))
		if err := vmb.Delete(ctx, id); err != nil {
			s.log(wslog.LevelWarn, "delete", id, fmt.Sprintf("error destruyendo VM (continuando con limpieza): %v", err))
		} else {
			s.log(wslog.LevelInfo, "delete", id, "VM destruida OK")
		}
	}
	// Limpiar datos
	return s.deleteWorkspaceData(ctx, id, ws.Users, ws.Groups)
}

// ─────────────────────────────────────────────────────────────────────────────
// Ciclo de vida de la VM
// ─────────────────────────────────────────────────────────────────────────────

// Start arranca la VM de un workspace.
// Intenta lazy-init del backend si Docker no estaba listo al arrancar el daemon.
// Si el contenedor Docker fue eliminado externamente, lo re-provisiona automáticamente.
func (s *Service) Start(ctx context.Context, id string) error {
	ws, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	vmb := s.backend()
	if vmb == nil {
		return fmt.Errorf("workspaces: VM backend no disponible — asegúrate de que Docker esté en ejecución y reinicia el daemon")
	}
	s.log(wslog.LevelInfo, "start", id, "arrancando VM")
	info, err := vmb.Start(ctx, id)
	if errors.Is(err, vm.ErrContainerNotFound) {
		// El contenedor fue eliminado externamente. Re-provisionar desde la config
		// guardada en Redis para que el workspace vuelva a estar disponible.
		s.log(wslog.LevelWarn, "start", id,
			"contenedor no encontrado — re-provisionando workspace")
		info, err = vmb.Create(ctx, vm.VMConfig{
			WorkspaceID: id,
			MemoryMB:    ws.VM.MemoryMB,
			VCPUs:       ws.VM.VCPUs,
			DiskGB:      ws.VM.DiskGB,
			Encrypted:   ws.VM.Encrypted,
			BaseDir:     s.vmBaseCfg.WorkspaceBase,
			KernelPath:  s.vmBaseCfg.KernelPath,
			RootFSImage: s.vmBaseCfg.RootFSImage,
			IDEPort:     s.vmBaseCfg.IDEPort,
		})
		if err != nil {
			s.log(wslog.LevelError, "start", id, fmt.Sprintf("error re-provisionando: %v", err))
			return fmt.Errorf("workspaces: re-provisionar VM: %w", err)
		}
		s.log(wslog.LevelInfo, "start", id, "workspace re-provisionado OK")
	} else if err != nil {
		s.log(wslog.LevelError, "start", id, fmt.Sprintf("error arrancando VM: %v", err))
		return fmt.Errorf("workspaces: start VM: %w", err)
	}
	s.log(wslog.LevelInfo, "start", id, fmt.Sprintf("VM arrancada — estado: %s", info.State))
	_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(info.State), 0)
	_ = s.store.Set(ctx, "workspaces:"+id+":vm_ip", info.IP, 0)
	return nil
}

// Suspend suspende la VM de un workspace.
func (s *Service) Suspend(ctx context.Context, id string) error {
	if _, err := s.Get(ctx, id); err != nil {
		return err
	}
	vmb := s.backend()
	if vmb == nil {
		_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(vm.StateSuspended), 0)
		return nil
	}
	s.log(wslog.LevelInfo, "suspend", id, "suspendiendo VM")
	if err := vmb.Suspend(ctx, id); err != nil {
		s.log(wslog.LevelError, "suspend", id, fmt.Sprintf("error suspendiendo VM: %v", err))
		return fmt.Errorf("workspaces: suspend VM: %w", err)
	}
	s.log(wslog.LevelInfo, "suspend", id, "VM suspendida")
	_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(vm.StateSuspended), 0)
	return nil
}

// Stop detiene la VM de un workspace.
func (s *Service) Stop(ctx context.Context, id string) error {
	if _, err := s.Get(ctx, id); err != nil {
		return err
	}
	vmb := s.backend()
	if vmb == nil {
		_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(vm.StateStopped), 0)
		return nil
	}
	s.log(wslog.LevelInfo, "stop", id, "deteniendo VM")
	if err := vmb.Stop(ctx, id); err != nil {
		s.log(wslog.LevelError, "stop", id, fmt.Sprintf("error deteniendo VM: %v", err))
		return fmt.Errorf("workspaces: stop VM: %w", err)
	}
	s.log(wslog.LevelInfo, "stop", id, "VM detenida")
	_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(vm.StateStopped), 0)
	return nil
}

// VMInfo devuelve el estado en tiempo de ejecución de la VM.
func (s *Service) VMInfo(ctx context.Context, id string) (*vm.VMInfo, error) {
	vmb := s.backend()
	if vmb == nil {
		return nil, errors.New("workspaces: VM backend no disponible")
	}
	return vmb.Info(ctx, id)
}

// ReconcileStates sincroniza el estado vm_state en Redis con el estado real
// de cada contenedor. Se llama una vez al arrancar el daemon para corregir
// estados inconsistentes (p.ej. "running" en Redis pero sin contenedor Docker).
func (s *Service) ReconcileStates(ctx context.Context) {
	// ReconcileStates no usa lazy init — se llama al arrancar el daemon y si
	// Docker no está disponible aún simplemente omitimos la reconciliación.
	s.vmMu.Lock()
	vmb := s.vmBackend
	s.vmMu.Unlock()
	if vmb == nil {
		return
	}
	ids, err := s.store.SMembers(ctx, "workspaces:index")
	if err != nil {
		return
	}
	for _, id := range ids {
		info, err := vmb.Info(ctx, id)
		if err != nil {
			continue
		}
		_ = s.store.Set(ctx, "workspaces:"+id+":vm_state", string(info.State), 0)
		if info.IP != "" && info.State == vm.StateRunning {
			_ = s.store.Set(ctx, "workspaces:"+id+":vm_ip", info.IP, 0)
		} else if info.State == vm.StateStopped {
			_ = s.store.Set(ctx, "workspaces:"+id+":vm_ip", "", 0)
		}
	}
}

// RegisterSession registra un token de sesión activo en el workspace.
func (s *Service) RegisterSession(ctx context.Context, workspaceID, token string) error {
	return s.store.SAdd(ctx, "workspaces:"+workspaceID+":active", token)
}

// UnregisterSession quita un token de sesión del workspace.
func (s *Service) UnregisterSession(ctx context.Context, workspaceID, token string) error {
	return s.store.SRem(ctx, "workspaces:"+workspaceID+":active", token)
}

func (s *Service) HasAccess(ctx context.Context, workspaceID, username string) bool {
	// Acceso directo por username
	direct, _ := s.store.SIsMember(ctx, "workspaces:"+workspaceID+":users", username)
	if direct {
		return true
	}
	// Acceso por grupo
	groups, _ := s.store.SMembers(ctx, "workspaces:"+workspaceID+":groups")
	for _, g := range groups {
		inGroup, _ := s.store.SIsMember(ctx, "groups:"+g+":members", username)
		if inGroup {
			return true
		}
	}
	return false
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers internos
// ─────────────────────────────────────────────────────────────────────────────

// SavePolicy persists an updated WorkspacePolicy for a running workspace.
func (s *Service) SavePolicy(ctx context.Context, id string, policy WorkspacePolicy) error {
	ws, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	ws.Policy = policy
	return s.saveWorkspace(ctx, ws)
}

func (s *Service) saveWorkspace(ctx context.Context, ws *Workspace) error {
	data, err := json.Marshal(ws)
	if err != nil {
		return err
	}
	return s.store.Set(ctx, "workspaces:"+ws.ID+":meta", string(data), 0)
}

func (s *Service) deleteWorkspaceData(ctx context.Context, id string, users, groups []string) error {
	keys := []string{
		"workspaces:" + id + ":meta",
		"workspaces:" + id + ":vm_state",
		"workspaces:" + id + ":vm_ip",
		"workspaces:" + id + ":users",
		"workspaces:" + id + ":groups",
		"workspaces:" + id + ":active",
		"workspaces:" + id + ":luks_key",
	}
	_ = s.store.Del(ctx, keys...)
	_ = s.store.SRem(ctx, "workspaces:index", id)
	for _, u := range users {
		_ = s.store.SRem(ctx, "users:"+u+":workspaces", id)
	}
	for _, g := range groups {
		_ = s.store.SRem(ctx, "groups:"+g+":workspaces", id)
	}
	return nil
}

func contains(slice []string, s string) bool {
	for _, v := range slice {
		if v == s {
			return true
		}
	}
	return false
}
// generateIDEToken genera un token hexadecimal aleatorio de 32 bytes (64 chars)
// para usar como TSUKI_IDE_TOKEN del ide-server del workspace.
func generateIDEToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		// Fallback: usar uuid aleatorio si crypto/rand falla (muy improbable)
		return uuid.New().String() + uuid.New().String()
	}
	return hex.EncodeToString(b)
}