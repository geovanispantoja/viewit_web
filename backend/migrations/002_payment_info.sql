-- Datos de las cuentas de la plataforma que ve el cliente al recargar (los llena el admin)
INSERT INTO settings (key, value) VALUES
  ('payment_info', '{"transfermovil_card":"","transfermovil_phone":"","enzona_card":"","zelle_email":"","zelle_name":"","notes":""}')
ON CONFLICT (key) DO NOTHING;
