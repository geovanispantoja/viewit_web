#!/usr/bin/env sh
# Crea .env y livekit.yaml con claves aleatorias nuevas. Se corre UNA vez en el VPS.
#   VIEWIT_DOMAIN=viewit.ic-vf.org LIVEKIT_DOMAIN=lk.ic-vf.org ./scripts/setup.sh
set -eu
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  echo ".env ya existe: no lo toco (bórralo si de verdad quieres claves nuevas)."
  exit 0
fi

: "${VIEWIT_DOMAIN:?Pon VIEWIT_DOMAIN, p. ej. viewit.ic-vf.org}"
: "${LIVEKIT_DOMAIN:?Pon LIVEKIT_DOMAIN, p. ej. lk.ic-vf.org}"

rand() { openssl rand -hex "$1"; }
LK_KEY="API$(rand 6)"
LK_SECRET="$(rand 32)"

cat > .env <<EOF
# Generado por scripts/setup.sh — NO subir a GitHub
POSTGRES_PASSWORD=$(rand 16)
JWT_SECRET=$(rand 32)
JWT_TTL=30d
CORS_ORIGIN=https://${VIEWIT_DOMAIN}

LIVEKIT_PUBLIC_URL=wss://${LIVEKIT_DOMAIN}
LIVEKIT_API_KEY=${LK_KEY}
LIVEKIT_API_SECRET=${LK_SECRET}

# Teléfono Android que reenvía los SMS de Transfermóvil (fase 2)
SMS_SECRET=$(rand 24)

# Puerto donde el proxy HTTPS de Pablo encuentra la API
API_PORT=8094
EOF
chmod 600 .env

cat > livekit.yaml <<EOF
# Generado por scripts/setup.sh
port: 7880
log_level: info
rtc:
  tcp_port: 7881
  udp_port: 7882          # un solo puerto UDP para todo el tráfico de video
  use_external_ip: true   # descubre la IP pública del VPS
keys:
  ${LK_KEY}: ${LK_SECRET}
room:
  empty_timeout: 120      # la sala se cierra 2 min después de quedar vacía
  max_participants: 3     # cliente + transmisor (+1 para la grabación en fase 2)
webhook:
  api_key: ${LK_KEY}
  urls:
    - http://api:8094/webhooks/livekit
# TURN embebido: actívalo solo si algunos clientes no logran conectar el video
# (redes muy cerradas). Necesita el puerto 3478/udp abierto.
# turn:
#   enabled: true
#   udp_port: 3478
#   domain: ${LIVEKIT_DOMAIN}
EOF
chmod 600 livekit.yaml
mkdir -p data/postgres backups
echo "Listo: .env y livekit.yaml creados. Ahora: docker compose up -d --build"
