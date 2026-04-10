/**
 * Escaneo de red — descubrimiento de servidores tsuki.
 *
 * En Tauri: invoke('scan_network') → el lado Rust hace mDNS + UDP broadcast
 * y devuelve los resultados. Aquí mockeamos la interfaz con un delay realista.
 */

export interface DiscoveredServer {
  name:               string
  url:                string
  version:            string
  /** Fingerprint SHA-256 del certificado TLS del servidor. */
  certFingerprint:    string
  /** Workspaces disponibles para el usuario actual (solo nombres). */
  workspaces:         string[]
}

/**
 * Lanza el escaneo de red.
 * @returns Lista de servidores tsuki encontrados en la red local.
 */
export async function scanNetwork(): Promise<DiscoveredServer[]> {
  // En producción: return await invoke<DiscoveredServer[]>('scan_network')
  // Simulamos latencia de red y devolvemos datos mock para desarrollo
  await new Promise((r) => setTimeout(r, 2200))

  return [
    {
      name:            'tsuki-server · oficina',
      url:             'https://192.168.1.50:7780',
      version:         '0.9.1',
      certFingerprint: 'sha256:A3:4F:21:CC:BB:09:F1:32:88:EA:76:D4:11:CF:22:91',
      workspaces:      ['firmware-equipo-a', 'firmware-equipo-b'],
    },
    {
      name:            'tsuki-server · lab',
      url:             'https://192.168.10.12:7780',
      version:         '0.9.0',
      certFingerprint: 'sha256:D9:00:5B:17:AF:C3:49:8E:1F:A2:33:67:BC:82:44:5D',
      workspaces:      ['sensors'],
    },
  ]
}

/**
 * Intenta conectar al workspace con las credenciales dadas.
 * Devuelve el token de sesión si tiene éxito.
 */
export async function connectWorkspace(
  serverUrl:     string,
  workspaceName: string,
  username:      string,
  password:      string,
): Promise<{ token: string; name: string }> {
  const res = await fetch(`${serverUrl}/api/auth/login`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ username, password }),
  })
  if (!res.ok) throw new Error(`Login fallido: ${res.status}`)
  const data = await res.json()
  return { token: data.token, name: workspaceName }
}