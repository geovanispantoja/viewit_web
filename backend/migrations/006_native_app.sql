-- Transmisor usando la app Android: su GPS sigue funcionando en segundo plano,
-- así que puede quedar visible sin avisos push del navegador.
ALTER TABLE presence ADD COLUMN native boolean NOT NULL DEFAULT false;
