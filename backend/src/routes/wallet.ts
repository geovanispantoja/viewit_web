import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireUser } from '../auth.js';
import { getSetting, one, q, tx } from '../db.js';
import { parse } from '../http.js';
import { debit } from '../wallet.js';
import { notify } from '../realtime.js';
import { pushToAdmins } from '../push.js';

export default async function walletRoutes(app: FastifyInstance) {
  app.get('/api/wallet', { preHandler: requireUser }, async (req) => {
    await one('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING user_id', [req.user.id]);
    return one('SELECT balance_cents, held_cents, updated_at FROM wallets WHERE user_id = $1', [req.user.id]);
  });

  app.get('/api/wallet/ledger', { preHandler: requireUser }, async (req) => {
    return q(
      `SELECT id, kind, balance_delta, held_delta, ref_type, ref_id, note, created_at, balance_after, held_after
         FROM ledger WHERE user_id = $1 AND (balance_delta <> 0 OR held_delta <> 0)
        ORDER BY id DESC LIMIT 200`,
      [req.user.id],
    );
  });

  /**
   * Avisar de una recarga. El usuario primero transfiere a la cuenta de la plataforma
   * y luego registra aquí el número de transacción. Queda pendiente hasta que el
   * admin la aprueba (o el SMS de Transfermóvil la confirma sola).
   */
  app.post('/api/wallet/topups', { preHandler: requireUser }, async (req) => {
    const b = parse(
      z.object({
        method: z.enum(['transfermovil', 'enzona', 'zelle']),
        amount_cents: z.number().int().min(100).max(100_000_000),
        reference: z.string().trim().min(4).max(60),
      }),
      req.body,
    );
    const currency = b.method === 'zelle' ? 'USD' : 'CUP';
    try {
      return await one(
        `INSERT INTO topups (user_id, method, currency, amount_cents, reference) VALUES ($1,$2,$3,$4,upper($5))
         RETURNING *`,
        [req.user.id, b.method, currency, b.amount_cents, b.reference],
      );
    } catch (e: any) {
      if (e.code === '23505') throw new HttpError(409, 'referencia_usada', 'Ese número de transacción ya se registró');
      throw e;
    }
  });

  app.get('/api/wallet/topups', { preHandler: requireUser }, async (req) =>
    q('SELECT * FROM topups WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [req.user.id]),
  );

  /** Pedir retiro de ganancias a la tarjeta CUP del perfil. */
  app.post('/api/wallet/withdrawals', { preHandler: requireUser }, async (req) => {
    const min = await getSetting<number>('min_withdraw_cents');
    const b = parse(z.object({ amount_cents: z.number().int().min(min) }), req.body);
    return tx(async (c) => {
      const sp = await one('SELECT card_cup FROM streamer_profiles WHERE user_id = $1', [req.user.id], c);
      if (!sp?.card_cup) throw new HttpError(409, 'sin_tarjeta', 'Pon tu tarjeta CUP en tu perfil');
      const pending = await one(`SELECT 1 FROM withdrawals WHERE user_id = $1 AND status = 'pending'`, [req.user.id], c);
      if (pending) throw new HttpError(409, 'retiro_pendiente', 'Ya tienes un retiro pendiente');
      const w = await one(
        `INSERT INTO withdrawals (user_id, amount_cents, card_cup) VALUES ($1,$2,$3) RETURNING *`,
        [req.user.id, b.amount_cents, sp.card_cup],
        c,
      );
      await debit(c, req.user.id, b.amount_cents, 'withdrawal', { type: 'withdrawal', id: w.id });
      return w;
    });
  });

  /** El transmisor avisa que un retiro marcado como pagado no le llegó a la tarjeta. */
  app.post('/api/wallet/withdrawals/:id/dispute', { preHandler: requireUser }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ note: z.string().trim().min(3, 'cuéntanos qué pasó').max(500) }), req.body);
    const w = await one(
      `UPDATE withdrawals SET disputed_at = now(), dispute_note = $3
        WHERE id = $1 AND user_id = $2 AND status = 'paid' AND disputed_at IS NULL
          AND processed_at > now() - interval '7 days'
        RETURNING *`,
      [id, req.user.id, b.note],
    );
    if (!w) throw new HttpError(409, 'no_reclamable', 'Ese retiro no se puede reclamar (ya se reclamó o pasaron más de 7 días)');
    const admins = await q(`SELECT id FROM users WHERE role = 'admin'`);
    await notify(admins.map((a) => a.id), 'withdrawal:updated', w);
    await pushToAdmins({
      title: 'Reclamo de un retiro',
      body: `${req.user.displayName} dice que no le llegaron ${(w.amount_cents / 100).toLocaleString('es')} CUP (transferencia ${w.reference}).`,
      url: '/#/admin',
      tag: `reclamo-${w.id}`,
    }).catch(() => 0);
    return w;
  });

  app.get('/api/wallet/withdrawals', { preHandler: requireUser }, async (req) =>
    q('SELECT * FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [req.user.id]),
  );
}
