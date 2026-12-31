-- El transmisor se muestra en el mapa en su ubicación exacta (por defecto).
-- Puede elegir verse aproximado (~200 m) por seguridad.
ALTER TABLE streamer_profiles ADD COLUMN show_exact boolean NOT NULL DEFAULT true;
