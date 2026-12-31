-- ViewIT — esquema inicial
-- Todo el dinero se guarda en CENTAVOS de CUP (bigint) para no tener errores de redondeo.
-- 1 CUP = 100 centavos. Las recargas en USD se convierten a CUP al aprobarse.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ───────────── Usuarios ─────────────
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone          text NOT NULL UNIQUE,
  email          text UNIQUE,
  password_hash  text NOT NULL,
  display_name   text NOT NULL,
  role           text NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  is_banned      boolean NOT NULL DEFAULT false,
  ban_reason     text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Datos del que transmite (un mismo usuario puede ser cliente y transmisor)
CREATE TABLE streamer_profiles (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  price_per_min_cents  bigint NOT NULL CHECK (price_per_min_cents > 0),
  card_cup             text,          -- tarjeta CUP para retiros (16 dígitos)
  card_holder          text,
  bio                  text,
  rating_sum           integer NOT NULL DEFAULT 0,
  rating_count         integer NOT NULL DEFAULT 0,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Ubicación en vivo de los que están EN SERVICIO
CREATE TABLE presence (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  in_service  boolean NOT NULL DEFAULT false,
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  accuracy_m  real,
  audio_only  boolean NOT NULL DEFAULT false,   -- solo ofrece audio
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX presence_geo_idx ON presence (lat, lng) WHERE in_service;

-- ───────────── Monedero ─────────────
-- balance_cents = disponible; held_cents = retenido para pedidos/sesiones en curso
CREATE TABLE wallets (
  user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_cents  bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  held_cents     bigint NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Libro de movimientos: cada cambio de saldo deja una línea.
-- user_id NULL = cuenta de la plataforma (comisiones).
CREATE TABLE ledger (
  id             bigserial PRIMARY KEY,
  user_id        uuid REFERENCES users(id),
  kind           text NOT NULL CHECK (kind IN
                   ('topup','hold','release','charge','earning','fee',
                    'withdrawal','withdrawal_refund','adjustment')),
  balance_delta  bigint NOT NULL DEFAULT 0,
  held_delta     bigint NOT NULL DEFAULT 0,
  ref_type       text,
  ref_id         uuid,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_user_idx ON ledger (user_id, created_at DESC);

CREATE TABLE topups (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  method         text NOT NULL CHECK (method IN ('transfermovil','enzona','zelle')),
  currency       text NOT NULL CHECK (currency IN ('CUP','USD')),
  amount_cents   bigint NOT NULL CHECK (amount_cents > 0),   -- en la moneda de la recarga
  reference      text NOT NULL,                              -- nro. de transacción / confirmación Zelle
  rate_used      numeric(12,4),                              -- CUP por USD aplicada
  credited_cents bigint,                                     -- CUP acreditados
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  auto_matched   boolean NOT NULL DEFAULT false,             -- aprobada sola por el SMS
  reviewed_by    uuid REFERENCES users(id),
  review_note    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  reviewed_at    timestamptz,
  UNIQUE (method, reference)
);
CREATE INDEX topups_status_idx ON topups (status, created_at);

CREATE TABLE withdrawals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id),
  amount_cents  bigint NOT NULL CHECK (amount_cents > 0),
  card_cup      text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','rejected')),
  reference     text,              -- nro. de la transferencia que hizo el admin
  processed_by  uuid REFERENCES users(id),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);
CREATE INDEX withdrawals_status_idx ON withdrawals (status, created_at);

-- SMS recibidos por el teléfono pasarela (fase 2)
CREATE TABLE sms_inbox (
  id               bigserial PRIMARY KEY,
  sender           text,
  body             text NOT NULL,
  parsed_amount    bigint,
  parsed_reference text,
  matched_topup_id uuid REFERENCES topups(id),
  received_at      timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Pedidos y sesiones ─────────────
CREATE TABLE requests (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            uuid NOT NULL REFERENCES users(id),
  streamer_id          uuid NOT NULL REFERENCES users(id),
  category             text NOT NULL CHECK (category IN
                         ('cola_tienda','feria','compraventa','inmueble_vehiculo',
                          'turismo','evento_laboral','evento_privado')),
  description          text NOT NULL,
  target_lat           double precision,
  target_lng           double precision,
  audio_only           boolean NOT NULL DEFAULT false,
  price_per_min_cents  bigint NOT NULL,
  hold_cents           bigint NOT NULL,
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN
                         ('pending','accepted','rejected','expired','cancelled')),
  reject_reason        text,
  expires_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  responded_at         timestamptz
);
CREATE INDEX requests_streamer_idx ON requests (streamer_id, status);
CREATE INDEX requests_client_idx ON requests (client_id, status);
CREATE INDEX requests_pending_idx ON requests (expires_at) WHERE status = 'pending';

CREATE TABLE sessions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id           uuid NOT NULL UNIQUE REFERENCES requests(id),
  client_id            uuid NOT NULL REFERENCES users(id),
  streamer_id          uuid NOT NULL REFERENCES users(id),
  room_name            text NOT NULL UNIQUE,
  price_per_min_cents  bigint NOT NULL,
  fee_bps              integer NOT NULL,               -- comisión en puntos básicos (2000 = 20%)
  status               text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','live','ended')),
  quality              text NOT NULL DEFAULT 'auto',
  held_cents           bigint NOT NULL DEFAULT 0,      -- lo retenido al cliente para ESTA sesión
  minutes_charged      integer NOT NULL DEFAULT 0,
  charged_cents        bigint NOT NULL DEFAULT 0,
  next_charge_at       timestamptz,
  low_balance_warned   boolean NOT NULL DEFAULT false,
  streamer_left_at     timestamptz,
  client_left_at       timestamptz,
  record               boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  live_at              timestamptz,
  ended_at             timestamptz,
  end_reason           text
);
CREATE INDEX sessions_active_idx ON sessions (status) WHERE status <> 'ended';
CREATE INDEX sessions_client_idx ON sessions (client_id, created_at DESC);
CREATE INDEX sessions_streamer_idx ON sessions (streamer_id, created_at DESC);

-- Grabaciones (fase 2: LiveKit Egress)
CREATE TABLE recordings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  uuid NOT NULL REFERENCES sessions(id),
  egress_id   text UNIQUE,
  file_path   text,
  size_bytes  bigint,
  status      text NOT NULL DEFAULT 'recording' CHECK (status IN ('recording','ready','failed','deleted')),
  expires_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ratings (
  session_id  uuid NOT NULL REFERENCES sessions(id),
  rater_id    uuid NOT NULL REFERENCES users(id),
  ratee_id    uuid NOT NULL REFERENCES users(id),
  stars       smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, rater_id)
);

CREATE TABLE reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   uuid REFERENCES sessions(id),
  reporter_id  uuid NOT NULL REFERENCES users(id),
  reported_id  uuid NOT NULL REFERENCES users(id),
  reason       text NOT NULL CHECK (reason IN
                 ('persona_vigilada','contenido_sexual','fraude','acoso','fuera_de_categoria','otro')),
  details      text,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolved_by  uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
CREATE INDEX reports_status_idx ON reports (status, created_at);

-- ───────────── Ajustes editables por el admin ─────────────
CREATE TABLE settings (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL
);
INSERT INTO settings (key, value) VALUES
  ('usd_cup_rate',      '400'),   -- CUP por 1 USD (el admin lo actualiza)
  ('fee_bps',           '2000'),  -- 20% de comisión
  ('hold_minutes',      '5'),     -- minutos que se retienen al pedir
  ('request_ttl_sec',   '60'),    -- tiempo para aceptar un pedido
  ('min_price_cents',   '500'),   -- 5 CUP/min mínimo
  ('max_price_cents',   '20000'), -- 200 CUP/min máximo
  ('min_withdraw_cents','10000'); -- 100 CUP mínimo para retirar
