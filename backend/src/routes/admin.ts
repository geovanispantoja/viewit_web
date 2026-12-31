import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireAdmin } from '../auth.js';
import { one, q, tx } from '../db.js';
import { parse } from '../http.js';
import { approveTopup, rejectTopup } from '../payments.js';
import { notify } from '../realtime.js';
import { endSession } from '../services.js';
import { credit } from '../wallet.js';
import { pushTo } from '../push.js';
import { observerToken } from '../livekit.js';
import { config } from '../config.js';

const uuid = z.object({ id: z.string().uuid() });
const status = (values: [string, ...string[]]) => z.object({ status: z.enum(values).optional() });

export default async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  app.get('/api/admin/summary', async () =>
    one(`SELECT
      (SELECT count(*) FROM users)                                        AS users,
      (SELECT count(*) FROM presence WHERE in_service AND updated_at > now() - interval '2 min') AS in_service,
      (SELECT count(*) FROM sessions WHERE status IN ('waiting','live'))  AS active_sessions,
      (SELECT count(*) FROM topups WHERE status = 'pending')              AS pending_topups,
      (SELECT count(*) FROM withdrawals WHERE status = 'pending')         AS pending_withdrawals,
      (SELECT count(*) FROM reports WHERE status = 'open')                AS open_reports,
      (SELECT count(*) FROM withdrawals WHERE disputed_at IS NOT NULL AND dispute_resolved_at IS NULL) AS open_disputes,
      (SELECT COALESCE(sum(balance_delta),0) FROM ledger WHERE kind = 'fee') AS fees_cents,
      -- Lo que se les debe a los usuarios: saldos + retenido + retiros pedidos y aún no pagados.
      -- En la tarjeta de la plataforma tiene que haber AL MENOS esto (el resto es ganancia).
      (SELECT COALESCE(sum(balance_cents + held_cents),0) FROM wallets)
        + (SELECT COALESCE(sum(amount_cents),0) FROM withdrawals WHERE status = 'pending') AS owed_cents`),
  );

  // ───── Recargas ─────
  app.get('/api/admin/topups', async (req) => {
    const p = parse(status(['pending', 'approved', 'rejected']), req.query);
    return q(
      `SELECT t.*, u.display_name, u.phone FROM topups t JOIN users u ON u.id = t.user_id
        WHERE ($1::text IS NULL OR t.status = $1) ORDER BY t.created_at DESC LIMIT 200`,
      [p.status ?? null],
    );
  });
  app.post('/api/admin/topups/:id/approve', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ note: z.string().max(200).optional() }), req.body ?? {});
    return approveTopup(id, req.user.id, b.note);
  });
  app.post('/api/admin/topups/:id/reject', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ note: z.string().max(200).optional() }), req.body ?? {});
    return rejectTopup(id, req.user.id, b.note);
  });

  // ───── Retiros ─────
  app.get('/api/admin/withdrawals', async (req) => {
    const p = parse(status(['pending', 'paid', 'rejected', 'disputed']), req.query);
    return q(
      `SELECT w.*, u.display_name, u.phone, sp.card_holder FROM withdrawals w
         JOIN users u ON u.id = w.user_id LEFT JOIN streamer_profiles sp ON sp.user_id = w.user_id
        WHERE CASE WHEN $1::text = 'disputed' THEN w.disputed_at IS NOT NULL AND w.dispute_resolved_at IS NULL
                   ELSE ($1::text IS NULL OR w.status = $1) END
        ORDER BY w.created_at LIMIT 200`,
      [p.status ?? null],
    );
  });
  /** Cierra un reclamo de "No me llegó" con lo que se hizo (se volvió a transferir, era un error, etc.). */
  app.post('/api/admin/withdrawals/:id/resolve-dispute', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ resolution: z.string().trim().min(3).max(500) }), req.body);
    const w = await one(
      `UPDATE withdrawals SET dispute_resolved_at = now(), dispute_resolution = $2
        WHERE id = $1 AND disputed_at IS NOT NULL AND dispute_resolved_at IS NULL RETURNING *`,
      [id, b.resolution],
    );
    if (!w) throw new HttpError(409, 'sin_reclamo');
    await notify(w.user_id, 'withdrawal:updated', w);
    await pushTo(w.user_id, { title: 'Respuesta a tu reclamo', body: b.resolution, url: '/#/monedero', tag: `reclamo-${w.id}` }).catch(() => 0);
    return w;
  });
  /** El admin ya hizo la transferencia a la tarjeta: anota el número de transacción. */
  app.post('/api/admin/withdrawals/:id/paid', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ reference: z.string().trim().min(4).max(60) }), req.body);
    const w = await one(
      `UPDATE withdrawals SET status = 'paid', reference = $2, processed_by = $3, processed_at = now()
        WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id, b.reference, req.user.id],
    );
    if (!w) throw new HttpError(409, 'ya_procesado');
    await notify(w.user_id, 'withdrawal:updated', w);
    await pushTo(w.user_id, {
      title: 'Te pagamos tu retiro',
      body: `${(w.amount_cents / 100).toLocaleString('es')} CUP a la tarjeta terminada en ${w.card_cup.slice(-4)}. Transferencia ${w.reference}.`,
      url: '/#/monedero',
      tag: `retiro-${w.id}`,
    }).catch(() => 0);
    return w;
  });
  app.post('/api/admin/withdrawals/:id/reject', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ note: z.string().max(200).optional() }), req.body ?? {});
    return tx(async (c) => {
      const w = await one(
        `UPDATE withdrawals SET status = 'rejected', note = $2, processed_by = $3, processed_at = now()
          WHERE id = $1 AND status = 'pending' RETURNING *`,
        [id, b.note ?? null, req.user.id],
        c,
      );
      if (!w) throw new HttpError(409, 'ya_procesado');
      await credit(c, w.user_id, w.amount_cents, 'withdrawal_refund', { type: 'withdrawal', id: w.id });
      await notify(w.user_id, 'withdrawal:updated', w, c);
      return w;
    });
  });

  // ───── Moderación ─────
  app.get('/api/admin/reports', async (req) => {
    const p = parse(status(['open', 'resolved', 'dismissed']), req.query);
    return q(
      `SELECT r.*, a.display_name AS reporter_name, b.display_name AS reported_name, rq.category, rq.description
         FROM reports r JOIN users a ON a.id = r.reporter_id JOIN users b ON b.id = r.reported_id
         LEFT JOIN sessions s ON s.id = r.session_id LEFT JOIN requests rq ON rq.id = s.request_id
        WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200`,
      [p.status ?? null],
    );
  });
  app.post('/api/admin/reports/:id/resolve', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ status: z.enum(['resolved', 'dismissed']) }), req.body);
    return one(
      `UPDATE reports SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1 RETURNING *`,
      [id, b.status, req.user.id],
    );
  });

  app.post('/api/admin/users/:id/ban', async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ banned: z.boolean(), reason: z.string().max(200).optional() }), req.body);
    const u = await one(
      `UPDATE users SET is_banned = $2, ban_reason = $3 WHERE id = $1 AND role <> 'admin' RETURNING id, is_banned`,
      [id, b.banned, b.reason ?? null],
    );
    if (!u) throw new HttpError(404, 'no_existe');
    if (b.banned) {
      await q('UPDATE presence SET in_service = false WHERE user_id = $1', [id]);
      const active = await q(
        `SELECT id FROM sessions WHERE (client_id = $1 OR streamer_id = $1) AND status IN ('waiting','live')`,
        [id],
      );
      for (const s of active) await endSession(s.id, 'cuenta_bloqueada');
    }
    return u;
  });

  app.post('/api/admin/sessions/:id/end', async (req) => {
    const { id } = parse(uuid, req.params);
    return endSession(id, 'admin');
  });

  // ───── Supervisión en vivo ─────
  /** Transmisiones en curso, con lo que se pidió y si el filtro las marcó. */
  app.get('/api/admin/live', async () =>
    q(
      `SELECT s.id, s.status, s.live_at, s.created_at, s.minutes_charged, s.charged_cents, s.quality,
              s.client_id, s.streamer_id, c.display_name AS client_name, st.display_name AS streamer_name,
              r.category, r.description, r.audio_only, r.flagged, r.flag_reason, r.target_lat, r.target_lng
         FROM sessions s JOIN requests r ON r.id = s.request_id
         JOIN users c ON c.id = s.client_id JOIN users st ON st.id = s.streamer_id
        WHERE s.status IN ('waiting','live')
        ORDER BY r.flagged DESC, s.created_at`,
    ),
  );

  /** Pedidos marcados por el filtro en las últimas 48 horas. */
  app.get('/api/admin/flags', async () =>
    q(
      `SELECT r.id, r.created_at, r.category, r.description, r.flag_reason, r.status,
              r.client_id, r.streamer_id, c.display_name AS client_name, st.display_name AS streamer_name,
              s.status AS session_status, s.minutes_charged
         FROM requests r JOIN users c ON c.id = r.client_id JOIN users st ON st.id = r.streamer_id
         LEFT JOIN sessions s ON s.id = r.id
        WHERE r.flagged AND r.created_at > now() - interval '48 hours'
        ORDER BY r.created_at DESC LIMIT 100`,
    ),
  );

  /** Token para mirar una transmisión de forma oculta (sin cámara, sin micrófono, sin chat). */
  app.post('/api/admin/sessions/:id/watch', async (req) => {
    const { id } = parse(uuid, req.params);
    const s = await one(`SELECT id, status FROM sessions WHERE id = $1`, [id]);
    if (!s) throw new HttpError(404, 'no_existe');
    if (s.status === 'ended') throw new HttpError(409, 'terminada', 'Esa transmisión ya terminó');
    return { url: config.livekit.publicUrl, token: await observerToken(id, req.user.id, req.user.displayName) };
  });

  // ───── Avisos a los usuarios ─────
  app.post('/api/admin/announcements', async (req) => {
    const b = parse(
      z.object({
        title: z.string().trim().min(3).max(80),
        body: z.string().trim().min(3).max(600),
        audience: z.enum(['all', 'streamers', 'user']),
        phone: z.string().trim().optional(),
      }),
      req.body,
    );
    let target: string | null = null;
    if (b.audience === 'user') {
      const u = await one('SELECT id FROM users WHERE phone = $1', [(b.phone ?? '').replace(/[\s-]/g, '')]);
      if (!u) throw new HttpError(404, 'sin_usuario', 'No hay ninguna cuenta con ese teléfono');
      target = u.id;
    }
    const a = await one(
      `INSERT INTO announcements (title, body, audience, target_user_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [b.title, b.body, b.audience, target, req.user.id],
    );
    const ids = (
      await q(
        b.audience === 'all'
          ? `SELECT id FROM users WHERE NOT is_banned`
          : b.audience === 'streamers'
            ? `SELECT user_id AS id FROM streamer_profiles`
            : `SELECT $1::uuid AS id`,
        b.audience === 'user' ? [target] : [],
      )
    ).map((r) => r.id);
    // Por Socket.IO en tandas (avisa a quien tenga la app abierta) y por push (al resto)
    for (let i = 0; i < ids.length; i += 500)
      await notify(ids.slice(i, i + 500), 'announcement:new', { id: a.id, title: a.title, body: a.body, created_at: a.created_at });
    const sent = await pushTo(ids, { title: a.title, body: a.body, url: '/#/mapa', tag: `aviso-${a.id}` }).catch(() => 0);
    return { ...a, recipients: ids.length, push_sent: sent };
  });

  app.get('/api/admin/announcements', async () =>
    q(
      `SELECT a.*, u.display_name AS target_name, u.phone AS target_phone,
              (SELECT count(*)::int FROM announcement_reads r WHERE r.announcement_id = a.id) AS reads
         FROM announcements a LEFT JOIN users u ON u.id = a.target_user_id
        ORDER BY a.created_at DESC LIMIT 50`,
    ),
  );

  // ───── Ajustes (tasa USD, comisión…) ─────
  app.get('/api/admin/settings', async () => {
    const rows = await q('SELECT key, value FROM settings ORDER BY key');
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });
  app.put('/api/admin/settings', async (req) => {
    const b = parse(
      z
        .object({
          usd_cup_rate: z.number().positive(),
          fee_bps: z.number().int().min(0).max(5000),
          hold_minutes: z.number().int().min(1).max(30),
          request_ttl_sec: z.number().int().min(15).max(600),
          min_price_cents: z.number().int().min(100),
          max_price_cents: z.number().int().min(100),
          min_withdraw_cents: z.number().int().min(100),
          payment_info: z.object({
            transfermovil_card: z.string().max(40),
            transfermovil_phone: z.string().max(20),
            enzona_card: z.string().max(40),
            zelle_email: z.string().max(100),
            zelle_name: z.string().max(100),
            notes: z.string().max(500),
          }),
        })
        .partial(),
      req.body,
    );
    for (const [k, v] of Object.entries(b))
      await q('UPDATE settings SET value = $2 WHERE key = $1', [k, JSON.stringify(v)]);
    const rows = await q('SELECT key, value FROM settings ORDER BY key');
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });
}
