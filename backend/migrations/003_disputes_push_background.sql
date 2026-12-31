-- Reclamos de retiros ("No me llegó")
ALTER TABLE withdrawals
  ADD COLUMN disputed_at         timestamptz,
  ADD COLUMN dispute_note        text,
  ADD COLUMN dispute_resolved_at timestamptz,
  ADD COLUMN dispute_resolution  text;
CREATE INDEX withdrawals_disputes_idx ON withdrawals (disputed_at)
  WHERE disputed_at IS NOT NULL AND dispute_resolved_at IS NULL;

-- Suscripciones a notificaciones push (una por navegador/teléfono)
CREATE TABLE push_subscriptions (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    text NOT NULL UNIQUE,
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_ok_at  timestamptz
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);

-- Transmisor con la app en segundo plano: sigue visible hasta esta hora
-- (solo si tiene avisos push, para que pueda enterarse de los pedidos)
ALTER TABLE presence ADD COLUMN background_until timestamptz;
