package backend

import (
	"fmt"
	"os"
	"strings"
)

// New construye e inicializa el Store correspondiente al Kind en cfg.
// masterKey (32 bytes) es la clave AES-256 que se usa para cifrar campos
// sensibles; se inyecta aquí para que todos los backends la manejen igual.
//
// Si cfg.Kind está vacío se consulta la variable TSUKI_BACKEND; si también
// está vacía se usa KindRedis por defecto.
func New(cfg Config, masterKey []byte) (Store, error) {
	kind := cfg.Kind
	if kind == "" {
		kind = Kind(strings.ToLower(os.Getenv("TSUKI_BACKEND")))
	}
	if kind == "" {
		kind = KindRedis
	}

	switch kind {
	case KindRedis:
		return newRedisStore(cfg, masterKey)
	case KindDocker:
		return newDockerStore(cfg, masterKey)
	default:
		return nil, fmt.Errorf("backend: kind desconocido %q (opciones: redis, docker, firebase)", kind)
	}
}