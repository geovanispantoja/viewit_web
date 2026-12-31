# ViewIT — backend

Web para pedir video o solo audio **en vivo** de un lugar a alguien que está allí.
Todo corre con Docker Compose en el VPS de Pablo:

| Servicio  | Qué hace | Puerto |
|-----------|----------|--------|
| `db`      | PostgreSQL 16 (usuarios, ubicaciones, pedidos, monedero) | ninguno (interno) |
| `api`     | API REST + Socket.IO (Node.js / Fastify) | 8094 → proxy HTTPS de Pablo |
| `worker`  | Cobra cada minuto, vence pedidos, cierra transmisiones abandonadas | ninguno |
| `livekit` | Servidor de video WebRTC | 7880 (detrás del proxy), 7881/tcp y 7882/udp directos |

Arquitectura dibujada: Whiteboard «ViewIT — arquitectura».

---

## 0. La web (PWA)

La web vive en `frontend/` (React + Vite). Al compilarla queda en `backend/public/` y la sirve la
misma API desde `https://viewit.ic-vf.org`, así que no hay que tocar el proxy ni el compose.

```sh
cd frontend
npm install
npm run dev        # desarrollo: http://localhost:5173 (usa la API local en el puerto 8094)
npm run build      # compila en ../backend/public
```

`backend/public/` ya viene compilado en el zip: para desplegar no hace falta tener Node en la VM.

Pantallas: entrar/crear cuenta · mapa con transmisores cerca y pedido · espera con cuenta atrás ·
sala (video, calidad, chat, micrófono, contador en vivo) · resumen con valoración y reporte ·
transmitir (perfil, EN SERVICIO con GPS) · monedero (recargas, retiros, movimientos) · historial · admin.

Se instala como app desde Chrome ("Agregar a la pantalla de inicio"). El service worker guarda la app
y hasta 400 cuadros del mapa en el teléfono, para gastar menos datos.

Usa dos servicios externos y gratuitos de OpenStreetMap: los cuadros del mapa
(`tile.openstreetmap.org`) y el buscador de lugares (`nominatim.openstreetmap.org`). Si se usa mucho,
conviene pasar a un proveedor de mapas propio, porque OSM pide no abusar.

### Transmisor en segundo plano y avisos push

- **Sin avisos activados:** si el transmisor cambia de app o bloquea el teléfono, sale del mapa al
  momento ("PAUSADO") y vuelve solo al regresar a ViewIT. Así nadie ve a alguien que no puede responder.
- **Con avisos activados** (Transmitir › Avisos de pedidos › Activar): sigue en el mapa hasta
  `BACKGROUND_MAX_MIN` (10 min) con su última ubicación, marcado como "fuera de la app", y cada pedido
  le llega como notificación que suena y vibra aunque esté en otra app. Al tocarla se abre ViewIT con el
  pedido listo para aceptar.
- También llegan avisos cuando se aprueba una recarga, se paga un retiro o se responde un reclamo, y al
  admin cuando alguien reclama un retiro.
- Las claves VAPID se crean solas la primera vez y se guardan en la tabla `settings` (no hay que tocar
  el `.env`). El servidor necesita salida a internet por HTTPS hacia los servicios de push
  (`fcm.googleapis.com` para Chrome/Android).
- En iPhone solo funciona si se instala ViewIT como app (iOS 16.4 o más nuevo).

### Reclamos de retiros y deuda total

- En **Monedero › Tus retiros**, un retiro pagado tiene el botón **"No me llegó"** durante 7 días.
  El admin lo ve en **Admin › Retiros** con la transferencia y la tarjeta, y lo cierra con una respuesta
  que le llega al usuario.
- **Admin** muestra arriba **"Les debes a los usuarios"**: saldos + retenido + retiros sin pagar.
  En la tarjeta de ViewIT tiene que haber al menos eso; lo que sobra es ganancia.

### Moderación

- **Reglas de uso obligatorias** (`frontend/src/rules.ts`): al entrar, cada usuario tiene que aceptarlas;
  se guarda la versión y la fecha (`users.rules_version_accepted`, `rules_accepted_at`). Si cambias el
  texto, sube `RULES_VERSION` en `frontend/src/rules.ts` **y** en `backend/src/moderation.ts`: todos
  tendrán que aceptarlas de nuevo. Sanción: la cuenta se bloquea y el saldo queda retenido mientras se
  revisa; lo cobrado por transmisiones prohibidas se devuelve a quien pagó.
- **Recordatorio fijo** en Transmitir y en cada pedido entrante.
- **Avisos del admin** (Admin › Avisos): a todos los transmisores, a todos los usuarios o a una persona
  por su teléfono. Llegan por notificación push y quedan en la app hasta que tocan "Entendido". El admin
  ve cuántos lo leyeron. Trae plantillas con los textos de las reglas.
- **Filtro de pedidos** (`backend/src/moderation.ts`): palabras de contenido sexual → el pedido se
  rechaza. Palabras de vigilancia (mi esposa, vigilar, seguir a, ventana, policía…) o pedir el mismo
  punto 3 veces en 24 h → el pedido pasa pero queda **marcado** y el admin recibe una alerta.
- **Supervisión en vivo** (Admin › En vivo): lista de transmisiones activas (las marcadas primero) y
  botón "Mirar sin que me vean". El admin entra a la sala oculto, sin cámara, micrófono ni chat, y puede
  cortar la transmisión o bloquear a cualquiera de los dos.

### Zoom

- Si la cámara del teléfono del transmisor permite zoom (la mayoría de los Android en Chrome), el
  cliente y el transmisor ven una barra **"Acercar la cámara"**: acerca la cámara de verdad, sin perder
  nitidez ni gastar más datos.
- Siempre está además el **zoom digital** del cliente: pellizcar el video (o la rueda del ratón),
  arrastrar para moverse y doble toque para volver.

### App Android

La app vive en el repo `viewit_app` (Capacitor): abre esta misma web dentro de una app y le añade
el GPS en segundo plano (con una notificación fija "ViewIT: estás EN SERVICIO") y las notificaciones
del teléfono. La web lo detecta en `frontend/src/native.ts`:

- En la app, el transmisor **no se pausa** al cambiar de app: el GPS sigue y se envía cada 15 s
  (`PUT /api/presence` con `native: true`).
- Cada envío del GPS devuelve `pending_request` si hay un pedido esperando: así el transmisor se
  entera aunque Android haya cortado el socket, y le sale una notificación con sonido.
- Los avisos del admin también llegan como notificación del teléfono cuando la app está en segundo plano.

## 1. Lo que hay que pedirle a Pablo

1. **Dos subdominios con HTTPS**, por ejemplo:
   - `viewit.ic-vf.org` → `http://VPS:8094` (web + API). **Tiene que dejar pasar WebSocket** (`/socket.io/`).
   - `lk.ic-vf.org` → `http://VPS:7880` (señalización de LiveKit, también WebSocket).
2. **Abrir directo en el firewall, sin proxy**: `7881/tcp` y `7882/udp`. Por ahí pasa el video.
   El proxy HTTPS no sirve para esto: si esos puertos no están abiertos, el video no conecta.
3. **Recursos libres**: unos 1–1,5 GB de RAM para todo (LiveKit ~500 MB, Postgres ~200 MB,
   API + worker ~200 MB). La grabación (fase 2) pide 2–4 GB más.
4. (Opcional) `3478/udp` si más adelante activamos el TURN de LiveKit para redes muy cerradas.

## 2. Instalar en el VPS

```sh
# copiar la carpeta al VPS, p. ej. /opt/viewit
cd /opt/viewit
VIEWIT_DOMAIN=viewit.ic-vf.org LIVEKIT_DOMAIN=lk.ic-vf.org ./scripts/setup.sh   # crea .env y livekit.yaml
docker compose up -d --build
docker compose logs -f api            # debe decir "migración aplicada: 001_init.sql"
curl http://localhost:8094/health     # {"ok":true}
```

Hacerte admin (primero regístrate desde la web o con `curl`):

```sh
docker compose exec api node dist/make-admin.js 5XXXXXXX
```

Copia de la base de datos cada noche (cron):

```sh
0 3 * * * /opt/viewit/scripts/backup.sh >> /opt/viewit/backups/backup.log 2>&1
```

**Nunca subas `.env` ni `livekit.yaml` a GitHub** (ya están en `.gitignore`).

## 3. Probar en tu laptop

```sh
cd backend
npm install
# con un Postgres LOCAL vacío. ⚠ La prueba borra el esquema, por eso se niega
# a correr si el nombre de la base no termina en _test. Nunca contra el servidor.
DATABASE_URL=postgres://postgres@localhost:5432/viewit_test npm run e2e
```

La prueba hace el recorrido completo: registro, perfil, mapa, recargas (manual, por SMS y Zelle),
pedido, aceptación, tokens de LiveKit, webhooks firmados, cobro por minuto, desconexión,
saldo agotado, vencimientos, retiros, bloqueo de cuenta y que el libro de dinero cuadre.

---

## 4. Seguridad de las salas y de las cuentas

**Salas de LiveKit.** La sala se crea al aceptar el pedido y se cierra (saca a todos) en cuanto la
sesión termina, sea cual sea el motivo: lo termina uno de los dos, se acaba el saldo, alguien se
desconecta, el transmisor no empieza, el admin la corta o bloquea la cuenta. Hay dos redes de seguridad:
- si llega actividad (`room_started`, `participant_joined`, `track_published`) a una sala cuya sesión
  ya terminó, la API la cierra al momento;
- cada 30 s el worker revisa las salas abiertas en LiveKit y cierra las que no tienen una sesión activa.

Recomendado en `livekit.yaml` (lo edita Pablo): `room: auto_create: false`, para que nadie pueda abrir
una sala por su cuenta con un token viejo.

**Límite de intentos** (en memoria, `src/limiter.ts`):

| Qué | Límite | Variable |
|---|---|---|
| Login desde una misma IP | 20 intentos / 15 min | `LOGIN_IP_LIMIT`, `LOGIN_IP_WINDOW_MIN` |
| Claves malas contra un mismo teléfono (de cualquier IP) | 5 / 15 min | `LOGIN_PHONE_LIMIT`, `LOGIN_PHONE_WINDOW_MIN` |
| Registro desde una misma IP | 5 cuentas / hora | `REGISTER_IP_LIMIT`, `REGISTER_IP_WINDOW_MIN` |
| Webhook de SMS con secreto malo | 10 / 15 min por IP | `SMS_FAIL_LIMIT` |

Al pasarse responde `429` con la cabecera `Retry-After`.

La IP real depende del túnel o proxy que haya delante:
- Por defecto se confía en **1** proxy (`TRUST_PROXY_HOPS=1`) y se toma la última IP de `X-Forwarded-For`.
  Poner una IP inventada delante no sirve para saltarse el límite.
- Si es un túnel de Cloudflare, poner `TRUSTED_IP_HEADER=cf-connecting-ip` en `.env`. Úsalo solo si
  el túnel **siempre** sobrescribe esa cabecera.

## 5. Cómo funciona el dinero

- Todo se guarda en **centavos de CUP** (`1000` = 10 CUP). Las recargas en USD (Zelle) se convierten
  con la tasa `usd_cup_rate` que pone el admin.
- **Monedero** = `balance_cents` (disponible) + `held_cents` (retenido).
- Al **pedir**: se retienen `hold_minutes` × precio (5 min por defecto). Si lo rechazan o vence, se devuelve.
- Al **empezar** (el transmisor publica su cámara): se cobra el 1.er minuto. Después, uno por minuto.
  Si lo retenido se acaba, se retiene más del disponible. Sin saldo: aviso `session:low_balance`
  cuando quedan menos de 2 minutos, y corte automático.
- Cada minuto: precio − comisión (`fee_bps`, 2000 = 20 %) va al transmisor.
- Al **terminar**: lo retenido que sobró vuelve al disponible.
- Si el transmisor se cae, **no se cobra** mientras está fuera; a los 90 s sin volver, la sesión se cierra.
- Cada movimiento queda en la tabla `ledger`.

### Recargas

1. El cliente transfiere a la cuenta de la plataforma (Transfermóvil, EnZona o Zelle).
2. Registra el número de transacción: `POST /api/wallet/topups`.
3. El admin la aprueba en `POST /api/admin/topups/:id/approve`, **o** (fase 2) el teléfono Android
   pasarela reenvía el SMS de Transfermóvil a `POST /webhooks/sms` y se aprueba sola si coinciden
   número de transacción y monto.

> ⚠ El lector de SMS (`src/payments.ts › parseTransfermovilSms`) está hecho con el formato típico.
> Hay que probarlo con 3–4 SMS reales de la cuenta de la plataforma y ajustarlo si hace falta.

### Retiros

El transmisor pide `POST /api/wallet/withdrawals` (se descuenta al momento). El admin transfiere a
mano a su tarjeta CUP y marca `POST /api/admin/withdrawals/:id/paid` con el número de transacción.
Si lo rechaza, el dinero vuelve.

---

## 6. Referencia de la API

Autenticación: cabecera `Authorization: Bearer <token>`. Errores: `{ "error": "codigo", "message": "texto para mostrar" }`.

### Cuenta
| Método | Ruta | Cuerpo / notas |
|---|---|---|
| POST | `/api/auth/register` | `{ phone, password (≥8), display_name, email? }` → `{ token, user }` |
| POST | `/api/auth/login` | `{ phone, password }` → `{ token, user }` |
| GET  | `/api/me` | perfil, perfil de transmisor, presencia y saldo |
| PUT  | `/api/me/streamer` | `{ price_per_min_cents, card_cup?, card_holder?, bio? }` |
| GET  | `/api/config` | categorías, niveles de calidad (con MB/min), URL de LiveKit, ajustes |

### Mapa
| Método | Ruta | Cuerpo / notas |
|---|---|---|
| PUT    | `/api/presence` | `{ in_service, lat, lng, accuracy_m?, audio_only? }` — mandar cada 30–60 s |
| DELETE | `/api/presence` | salir de servicio |
| GET    | `/api/streamers/near?lat&lng&radius_km=3` | transmisores libres; posición redondeada a ~200 m |

### Pedidos y sesiones
| Método | Ruta | Cuerpo / notas |
|---|---|---|
| POST | `/api/requests` | `{ streamer_id, category, description, target_lat?, target_lng?, audio_only? }` |
| POST | `/api/requests/:id/accept` | transmisor → crea la sesión (mismo id que el pedido) |
| POST | `/api/requests/:id/reject` | transmisor, `{ reason? }` |
| POST | `/api/requests/:id/cancel` | cliente |
| GET  | `/api/active` | pedidos y sesiones en curso (para recuperar la pantalla) |
| GET  | `/api/sessions` | historial |
| GET  | `/api/sessions/:id` | detalle; el cliente recibe la ubicación **exacta** del transmisor |
| POST | `/api/sessions/:id/token` | `{ url, room, role, token }` para conectarse a LiveKit |
| POST | `/api/sessions/:id/live` | transmisor: "ya estoy transmitiendo" (respaldo del webhook) |
| POST | `/api/sessions/:id/quality` | cliente: `{ level: auto|audio|144p|240p|360p|480p|720p }` |
| POST | `/api/sessions/:id/end` | cualquiera de los dos |
| POST | `/api/sessions/:id/rating` | `{ stars 1–5, comment? }` al terminar |
| POST | `/api/reports` | `{ reported_id, session_id?, reason, details? }` |

Categorías (solo usos utilitarios): `cola_tienda`, `feria`, `compraventa`, `inmueble_vehiculo`,
`turismo`, `evento_laboral`, `evento_privado`.

### Monedero
| Método | Ruta | Cuerpo / notas |
|---|---|---|
| GET  | `/api/wallet` | `{ balance_cents, held_cents }` |
| GET  | `/api/wallet/ledger` | movimientos |
| POST | `/api/wallet/topups` | `{ method: transfermovil|enzona|zelle, amount_cents, reference }` (Zelle en centavos de USD) |
| GET  | `/api/wallet/topups` | mis recargas |
| POST | `/api/wallet/withdrawals` | `{ amount_cents }` |
| GET  | `/api/wallet/withdrawals` | mis retiros |

### Admin (rol `admin`)
`GET /api/admin/summary` · `GET /api/admin/topups?status=pending` · `POST /api/admin/topups/:id/approve|reject` ·
`GET /api/admin/withdrawals?status=pending` · `POST /api/admin/withdrawals/:id/paid` `{ reference }` · `POST /api/admin/withdrawals/:id/reject` ·
`GET /api/admin/reports?status=open` · `POST /api/admin/reports/:id/resolve` `{ status }` ·
`POST /api/admin/users/:id/ban` `{ banned, reason? }` · `POST /api/admin/sessions/:id/end` ·
`GET|PUT /api/admin/settings` (`usd_cup_rate`, `fee_bps`, `hold_minutes`, `request_ttl_sec`, `min_price_cents`, `max_price_cents`, `min_withdraw_cents`)

### Webhooks
- `POST /webhooks/livekit` — lo llama LiveKit (firma verificada). Detecta cuándo empieza el video y quién se desconecta.
- `POST /webhooks/sms` — teléfono pasarela, cabecera `X-SMS-Secret`, cuerpo `{ from?, body }`.

### Tiempo real (Socket.IO)
Conectar a `wss://viewit…/socket.io` con `auth: { token }`. Eventos que llegan:

| Evento | A quién | Para qué |
|---|---|---|
| `request:new` | transmisor | le llegó un pedido (con `client_name`) |
| `request:updated` | ambos | aceptado / rechazado / vencido / cancelado |
| `session:updated` | ambos | `waiting` → `live` → `ended`, minutos cobrados, calidad pedida |
| `session:low_balance` | cliente | quedan menos de 2 minutos (`minutes_left`) |
| `wallet:updated` | dueño | saldo nuevo |
| `topup:updated`, `withdrawal:updated` | dueño | recarga o retiro revisado |

### Calidad ajustable (frontend)
El cliente elige el nivel; el frontend lo manda **también** por el canal de datos de LiveKit
para que el cambio sea inmediato:

```json
{ "t": "quality", "level": "240p" }
```

El navegador del transmisor, al recibirlo, aplica el preset de `/api/config → quality_presets`
(resolución, fps y `maxBitrate`) a su pista de cámara, o la apaga con `audio`. Con `auto`
usa la adaptación normal de LiveKit. El transmisor publica **una sola capa** (sin simulcast)
para no gastar datos de más.

---

## 7. Pendiente (fase 2)

- Grabación con LiveKit Egress (el código ya está preparado en `livekit.ts` y el webhook
  `egress_ended`; falta añadir Redis + el contenedor `egress` y la descarga con expiración).
- App Android pasarela que reenvíe los SMS de Transfermóvil.
- Frontend (PWA): mapa, pantalla del transmisor, pantalla del cliente y panel de admin.
- Verificación del teléfono por SMS al registrarse.
