import type { PoolClient } from 'pg';
import { HttpError } from './auth.js';
import { notify } from './realtime.js';

/**
 * Operaciones del monedero. TODAS reciben un cliente de transacción (tx) y
 * bloquean la fila del monedero con FOR UPDATE, así dos cobros simultáneos
 * nunca pueden dejar el saldo en negativo.
 */

export interface Wallet {
  user_id: string;
  balance_cents: number;
  held_cents: number;
}

interface Ref {
  type: string;
  id: string | null;
  note?: string;
}

export async function lockWallet(c: PoolClient, userId: string): Promise<Wallet> {
  await c.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const r = await c.query<Wallet>(
    'SELECT user_id, balance_cents, held_cents FROM wallets WHERE user_id = $1 FOR UPDATE',
    [userId],
  );
  return r.rows[0];
}

async function apply(
  c: PoolClient,
  userId: string | null,
  kind: string,
  balanceDelta: number,
  heldDelta: number,
  ref: Ref,
): Promise<Wallet | null> {
  let w: Wallet | null = null;
  if (userId) {
    const r = await c.query<Wallet>(
      `UPDATE wallets SET balance_cents = balance_cents + $2, held_cents = held_cents + $3, updated_at = now()
       WHERE user_id = $1 RETURNING user_id, balance_cents, held_cents`,
      [userId, balanceDelta, heldDelta],
    );
    w = r.rows[0];
    await notify(userId, 'wallet:updated', { balance_cents: w.balance_cents, held_cents: w.held_cents }, c);
  }
  await c.query(
    `INSERT INTO ledger (user_id, kind, balance_delta, held_delta, ref_type, ref_id, note, balance_after, held_after)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [userId, kind, balanceDelta, heldDelta, ref.type, ref.id, ref.note ?? null, w?.balance_cents ?? null, w?.held_cents ?? null],
  );
  return w;
}

/** Suma saldo disponible (recarga aprobada, ganancia, reembolso). */
export async function credit(c: PoolClient, userId: string, cents: number, kind: string, ref: Ref) {
  await lockWallet(c, userId);
  return apply(c, userId, kind, cents, 0, ref);
}

/** Resta saldo disponible (retiro). Falla si no alcanza. */
export async function debit(c: PoolClient, userId: string, cents: number, kind: string, ref: Ref) {
  const w = await lockWallet(c, userId);
  if (w.balance_cents < cents) throw new HttpError(409, 'saldo_insuficiente', 'No tienes saldo suficiente');
  return apply(c, userId, kind, -cents, 0, ref);
}

/** Pasa dinero de disponible a retenido. Falla si no alcanza. */
export async function hold(c: PoolClient, userId: string, cents: number, ref: Ref) {
  const w = await lockWallet(c, userId);
  if (w.balance_cents < cents) throw new HttpError(409, 'saldo_insuficiente', 'No tienes saldo suficiente');
  return apply(c, userId, 'hold', -cents, cents, ref);
}

/** Devuelve lo retenido al disponible. */
export async function release(c: PoolClient, userId: string, cents: number, ref: Ref) {
  if (cents <= 0) return null;
  const w = await lockWallet(c, userId);
  const amount = Math.min(cents, w.held_cents);
  if (amount <= 0) return w;
  return apply(c, userId, 'release', amount, -amount, ref);
}

/**
 * Cobra un minuto de una sesión: lo toma de lo retenido del cliente y, si no
 * alcanza, retiene más del disponible. Reparte ganancia y comisión.
 * Devuelve false si el cliente ya no tiene con qué pagar.
 */
export async function chargeMinute(
  c: PoolClient,
  s: { id: string; client_id: string; streamer_id: string; price_per_min_cents: number; fee_bps: number },
  sessionHeld: number,
): Promise<{ ok: boolean; wallet: Wallet; extended: number }> {
  const price = s.price_per_min_cents;
  const ref = { type: 'session', id: s.id };
  let w = await lockWallet(c, s.client_id);
  let extended = 0;

  if (sessionHeld < price) {
    const missing = price - sessionHeld;
    if (w.balance_cents < missing) return { ok: false, wallet: w, extended: 0 };
    w = (await apply(c, s.client_id, 'hold', -missing, missing, { ...ref, note: 'extensión automática' }))!;
    extended = missing;
  }

  w = (await apply(c, s.client_id, 'charge', 0, -price, ref))!;
  const fee = Math.floor((price * s.fee_bps) / 10000);
  await credit(c, s.streamer_id, price - fee, 'earning', ref);
  await apply(c, null, 'fee', fee, 0, ref);
  return { ok: true, wallet: w, extended };
}
