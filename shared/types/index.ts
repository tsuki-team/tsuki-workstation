// ── shared/types — barrel export ─────────────────────────────────────────────
//
// Importa desde aquí en lugar de rutas individuales cuando necesites
// múltiples tipos: import type { Workspace, User, License } from 'shared/types'
//
// Para importar un único módulo prefer la ruta directa:
//   import type { VMStatus } from 'shared/types/workspace'

export type {
  VMStatus,
  AccessMethod,
  ProjectMode,
  ProjectLanguage,
  ProjectConfig,
  VMResourceConfig,
  Workspace,
  WorkspaceWithMetrics,
  CreateWorkspaceRequest,
  UpdateWorkspaceRequest,
} from './workspace'

export type {
  UserRole,
  User,
  Group,
  CreateUserRequest,
  UpdateUserRequest,
  CreateGroupRequest,
  UpdateGroupMembersRequest,
} from './user'

export type {
  LicenseStatus,
  License,
  ActivateLicenseOnlineRequest,
  ActivateLicenseOfflineRequest,
  FingerprintResponse,
} from './license'

export type {
  AuditEventType,
  AuditEntry,
  AuditQueryParams,
  AuditExportFormat,
} from './audit'

export type {
  OuterMessageType,
  OuterMessage,
  PresenceJoinPayload,
  PresenceLeavePayload,
  UploadLogPayload,
  UploadDonePayload,
  InnerEventType,
  InnerEvent,
  DocPatchPayload,
  CursorMovePayload,
  CursorSelPayload,
  FollowStartPayload,
  ViewportPayload,
  ChatMessagePayload,
} from './ws-events'

export type {
  KeyPair,
  SessionKey,
  UserPublicKey,
  WorkspaceKeysResponse,
  EncryptedMessage,
  StoredPrivateKey,
  RegisterPublicKeyRequest,
} from './crypto'

export type {
  ServerConfig,
  UpdateServerConfigRequest,
} from './config'

export { DEFAULT_SERVER_CONFIG } from './config'

export type {
  LoginRequest,
  LoginResponse,
  TotpRequest,
  TotpResponse,
  RefreshTokenResponse,
  SessionMeta,
} from './auth'