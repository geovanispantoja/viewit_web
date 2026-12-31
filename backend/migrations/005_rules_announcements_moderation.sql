-- Reglas de uso aceptadas por cada usuario (versión y fecha)
ALTER TABLE users
  ADD COLUMN rules_version_accepted integer NOT NULL DEFAULT 0,
  ADD COLUMN rules_accepted_at      timestamptz;

-- Avisos que manda el admin (a todos, a los transmisores o a una persona)
CREATE TABLE announcements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title           text NOT NULL,
  body            text NOT NULL,
  audience        text NOT NULL CHECK (audience IN ('all','streamers','user')),
  target_user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (audience <> 'user' OR target_user_id IS NOT NULL)
);
CREATE INDEX announcements_created_idx ON announcements (created_at DESC);

CREATE TABLE announcement_reads (
  announcement_id uuid NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (announcement_id, user_id)
);

-- Pedidos marcados por el filtro para que el admin los revise
ALTER TABLE requests
  ADD COLUMN flagged     boolean NOT NULL DEFAULT false,
  ADD COLUMN flag_reason text;
CREATE INDEX requests_flagged_idx ON requests (created_at DESC) WHERE flagged;
