import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireUser } from '../auth.js';
import { config } from '../config.js';
import { getSetting, one, q, tx } from '../db.js';
import { parse } from '../http.js';
import { mbPerMinute, QUALITY_LEVELS, QUALITY_PRESETS, sessionToken } from '../livekit.js';
import { notify } from '../realtime.js';
import { RULES_VERSION } from '../moderation.js';
import { CATEGORIES, cancelRequest, createRequest, endSession, markLive, respondRequest } from '../services.js';

const uuid = z.object({ id: z.string().uuid() });

async function loadSession(id: string, userId: string) {
  const s = await one('SELECT * FROM sessions WHERE id = $1', [id]);
  if (!s || (s.client_id !== userId && s.streamer_id !== userId)) throw new HttpError(404, 'no_existe');
  return s;
}

export default async function sessionRoutes(app: FastifyInstance) {
  /** Datos públicos para el frontend: categorías, niveles de calidad, ajustes. */
  app.get('/api/config', async () => ({
    categories: CATEGORIES,
    quality_levels: QUALITY_LEVELS,
    quality_presets: Object.fromEntries(
      Object.entries(QUALITY_PRESETS).map(([k, v]) => [k, { ...v, mb_per_min: mbPerMinute(k as any) }]),
    ),
    livekit_url: config.livekit.publicUrl,
    hold_minutes: await getSetting('hold_minutes'),
    request_ttl_sec: await getSetting('request_ttl_sec'),
    usd_cup_rate: await getSetting('usd_cup_rate'),
    min_price_cents: await getSetting('min_price_cents'),
    max_price_cents: await getSetting('max_price_cents'),
    min_withdraw_cents: await getSetting('min_withdraw_cents'),
    payment_info: await getSetting('payment_info'),
    fee_bps: await getSetting('fee_bps'),
    rules_version: RULES_VERSION,
  }));

  // ───── Pedidos ─────
  app.post('/api/requests', { preHandler: requireUser }, async (req) => {
    const b = parse(
      z.object({
        streamer_id: z.string().uuid(),
        category: z.enum(CATEGORIES),
        description: z.string().trim().min(10, 'describe qué quieres ver').max(500),
        target_lat: z.number().min(-90).max(90).optional(),
        target_lng: z.number().min(-180).max(180).optional(),
        audio_only: z.boolean().default(false),
      }),
      req.body,
    );
    return createRequest({
      clientId: req.user.id,
      streamerId: b.streamer_id,
      category: b.category,
      description: b.description,
      targetLat: b.target_lat,
      targetLng: b.target_lng,
      audioOnly: b.audio_only,
    });
  });

  app.post('/api/requests/:id/accept', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    return respondRequest(id, req.user.id, true);
  });

  app.post('/api/requests/:id/reject', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ reason: z.string().max(200).optional() }).default({}), req.body ?? {});
    return respondRequest(id, req.user.id, false, b.reason);
  });

  app.post('/api/requests/:id/cancel', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    return cancelRequest(id, req.user.id);
  });

  /** Lo que el usuario tiene en curso ahora mismo (para recuperar la pantalla si recarga). */
  app.get('/api/active', { preHandler: requireUser }, async (req) => {
    const requests = await q(
      `SELECT r.*, c.display_name AS client_name, s.display_name AS streamer_name,
              GREATEST(0, EXTRACT(EPOCH FROM r.expires_at - now()))::int AS expires_in_sec
         FROM requests r JOIN users c ON c.id = r.client_id JOIN users s ON s.id = r.streamer_id
        WHERE (r.client_id = $1 OR r.streamer_id = $1) AND r.status = 'pending'`,
      [req.user.id],
    );
    const sessions = await q(
      `SELECT * FROM sessions WHERE (client_id = $1 OR streamer_id = $1) AND status IN ('waiting','live')`,
      [req.user.id],
    );
    return { requests, sessions };
  });

  // ───── Sesiones ─────
  app.get('/api/sessions', { preHandler: requireUser }, async (req) => {
    return q(
      `SELECT s.id, s.status, s.minutes_charged, s.charged_cents, s.price_per_min_cents, s.created_at, s.ended_at,
              s.end_reason, r.category, r.description,
              CASE WHEN s.client_id = $1 THEN 'client' ELSE 'streamer' END AS my_role,
              CASE WHEN s.client_id = $1 THEN st.display_name ELSE cl.display_name END AS other_name
         FROM sessions s JOIN requests r ON r.id = s.request_id
         JOIN users st ON st.id = s.streamer_id JOIN users cl ON cl.id = s.client_id
        WHERE s.client_id = $1 OR s.streamer_id = $1
        ORDER BY s.created_at DESC LIMIT 100`,
      [req.user.id],
    );
  });

  /**
   * Detalle de una sesión. Aquí sí va la ubicación exacta:
   * el cliente ve dónde está el transmisor y el transmisor ve el punto que pidió el cliente.
   */
  app.get('/api/sessions/:id', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const s = await loadSession(id, req.user.id);
    const r = await one('SELECT category, description, target_lat, target_lng, audio_only FROM requests WHERE id = $1', [
      s.request_id,
    ]);
    const isClient = s.client_id === req.user.id;
    const other = await one('SELECT display_name FROM users WHERE id = $1', [isClient ? s.streamer_id : s.client_id]);
    const out: any = { ...s, request: r, my_role: isClient ? 'client' : 'streamer', other_name: other?.display_name, server_now: Date.now() };
    if (isClient && s.status !== 'ended') {
      out.streamer_location = await one('SELECT lat, lng, accuracy_m, updated_at FROM presence WHERE user_id = $1', [
        s.streamer_id,
      ]);
    }
    return out;
  });

  /** Token para entrar a la sala de LiveKit. */
  app.post('/api/sessions/:id/token', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const s = await loadSession(id, req.user.id);
    if (s.status === 'ended') throw new HttpError(409, 'terminada', 'La transmisión ya terminó');
    const role = s.streamer_id === req.user.id ? 'streamer' : 'client';
    return {
      url: config.livekit.publicUrl,
      room: s.room_name,
      role,
      token: await sessionToken({ sessionId: s.id, userId: req.user.id, name: req.user.displayName, role }),
    };
  });

  /**
   * El transmisor avisa que ya está publicando. Normalmente lo detecta solo el
   * webhook de LiveKit; esto es un respaldo si el webhook no llega.
   */
  app.post('/api/sessions/:id/live', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const s = await loadSession(id, req.user.id);
    if (s.streamer_id !== req.user.id) throw new HttpError(403, 'solo_transmisor');
    return markLive(id);
  });

  app.post('/api/sessions/:id/end', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const s = await loadSession(id, req.user.id);
    return endSession(id, s.client_id === req.user.id ? 'cliente_termino' : 'transmisor_termino');
  });

  /**
   * El cliente cambia la calidad. Se guarda y se avisa al transmisor por Socket.IO;
   * además el frontend puede mandarlo directo por el canal de datos de LiveKit.
   */
  app.post('/api/sessions/:id/quality', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ level: z.enum(QUALITY_LEVELS as [string, ...string[]]) }), req.body);
    const s = await loadSession(id, req.user.id);
    if (s.client_id !== req.user.id) throw new HttpError(403, 'solo_cliente');
    const upd = await one('UPDATE sessions SET quality = $2 WHERE id = $1 RETURNING *', [id, b.level]);
    await notify([s.client_id, s.streamer_id], 'session:updated', upd);
    return upd;
  });

  app.post('/api/sessions/:id/rating', { preHandler: requireUser }, async (req) => {
    const { id } = parse(uuid, req.params);
    const b = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().max(300).optional() }), req.body);
    const s = await loadSession(id, req.user.id);
    if (s.status !== 'ended') throw new HttpError(409, 'no_terminada', 'Valora cuando termine la transmisión');
    const ratee = s.client_id === req.user.id ? s.streamer_id : s.client_id;
    return tx(async (c) => {
      const r = await one(
        `INSERT INTO ratings (session_id, rater_id, ratee_id, stars, comment) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING RETURNING *`,
        [id, req.user.id, ratee, b.stars, b.comment ?? null],
        c,
      );
      if (!r) throw new HttpError(409, 'ya_valoraste');
      // La nota pública que se ve en el mapa es solo la del transmisor
      if (ratee === s.streamer_id) await c.query(
        `UPDATE streamer_profiles SET rating_sum = rating_sum + $2, rating_count = rating_count + 1 WHERE user_id = $1`,
        [ratee, b.stars],
      );
      return r;
    });
  });

  app.post('/api/reports', { preHandler: requireUser }, async (req) => {
    const b = parse(
      z.object({
        reported_id: z.string().uuid(),
        session_id: z.string().uuid().optional(),
        reason: z.enum(['persona_vigilada', 'contenido_sexual', 'fraude', 'acoso', 'fuera_de_categoria', 'otro']),
        details: z.string().max(1000).optional(),
      }),
      req.body,
    );
    if (b.session_id) {
      const s = await loadSession(b.session_id, req.user.id);
      if (![s.client_id, s.streamer_id].includes(b.reported_id)) throw new HttpError(400, 'no_participo');
    }
    return one(
      `INSERT INTO reports (session_id, reporter_id, reported_id, reason, details) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [b.session_id ?? null, req.user.id, b.reported_id, b.reason, b.details ?? null],
    );
  });
}
