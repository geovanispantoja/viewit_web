-- Saldo del usuario justo después de cada movimiento (para mostrarlo en el monedero)
ALTER TABLE ledger
  ADD COLUMN balance_after bigint,
  ADD COLUMN held_after    bigint;

-- Movimientos que ya existían: se calcula hacia atrás desde el saldo actual de cada monedero,
-- que es el valor real (así no importa si en pruebas se cambió algún saldo a mano).
UPDATE ledger l
   SET balance_after = w.balance_cents
         - COALESCE((SELECT sum(l2.balance_delta) FROM ledger l2 WHERE l2.user_id = l.user_id AND l2.id > l.id), 0),
       held_after    = w.held_cents
         - COALESCE((SELECT sum(l2.held_delta) FROM ledger l2 WHERE l2.user_id = l.user_id AND l2.id > l.id), 0)
  FROM wallets w
 WHERE l.user_id = w.user_id;
