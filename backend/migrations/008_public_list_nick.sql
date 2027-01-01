-- Lista «En servicio»: qué ofrece el transmisor y si quiere salir en la lista
ALTER TABLE streamer_profiles
  ADD COLUMN offer_title    text,
  ADD COLUMN offer_category text,
  ADD COLUMN listed         boolean NOT NULL DEFAULT false;

-- Zona aproximada (barrio) que calcula el teléfono del transmisor; nunca el punto exacto
ALTER TABLE presence ADD COLUMN zone_label text;

-- Apodos: para buscar rápido si ya existe uno igual
CREATE INDEX users_nick_idx ON users (lower(display_name));
