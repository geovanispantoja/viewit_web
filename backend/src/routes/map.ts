import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireUser } from '../auth.js';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { fuzz, parse } from '../http.js';
import { PRESENCE_AVAILABLE } from '../push.js';

const BACKGROUND_MAX_MIN = Number(process.env.BACKGROUND_MAX_MIN ?? 10);

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

export default async function mapRoutes(app: FastifyInstance) {
  /**
   * El transmisor manda su GPS (cada 30–60 s mientras está EN SERVICIO).
   * Con in_service:false sale del mapa.
   */
  app.put('/api/presence', { preHandler: requireUser }, async (req) => {
    const b = parse(
      z.object({
        in_service: z.boolean(),
        lat,
        lng,
        accuracy_m: z.number().min(0).max(100000).optional(),
        audio_only: z.boolean().optional(),
        // true: la app pasó a segundo plano. Sigue visible hasta BACKGROUND_MAX_MIN si tiene avisos push.
        background: z.boolean().optional(),
        // true: viene de la app Android (GPS en segundo plano con notificación fija)
        native: z.boolean().optional(),
        // Barrio o zona que calculó el teléfono (para la lista; nunca el punto exacto)
        zone_label: z.string().trim().max(60).optional(),
      }),
      req.body,
    );
    if (b.in_service) {
      const sp = await one('SELECT 1 FROM streamer_profiles WHERE user_id = $1', [req.user.id]);
      if (!sp) throw new HttpError(409, 'sin_perfil', 'Primero pon tu precio por minuto en tu perfil de transmisor');
    }
    const row = await one(
      `INSERT INTO presence (user_id, in_service, lat, lng, accuracy_m, audio_only, updated_at, background_until, native, zone_label)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6,false),now(), CASE WHEN $7 THEN now() + make_interval(mins => $8) END, $9, $10)
       ON CONFLICT (user_id) DO UPDATE SET
         in_service = EXCLUDED.in_service, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
         accuracy_m = EXCLUDED.accuracy_m, audio_only = COALESCE($6, presence.audio_only), updated_at = now(),
         background_until = EXCLUDED.background_until, native = EXCLUDED.native,
         zone_label = COALESCE($10, presence.zone_label)
       RETURNING in_service, audio_only, updated_at, background_until, native,
         EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = $1) AS has_push`,
      [
        req.user.id,
        b.in_service,
        b.lat,
        b.lng,
        b.accuracy_m ?? null,
        b.audio_only ?? null,
        !!b.background,
        BACKGROUND_MAX_MIN,
        !!b.native,
        b.zone_label || null,
      ],
    );
    // La app en segundo plano puede perder el socket: cada envío de GPS trae el pedido pendiente, si lo hay
    const pending = await one(
      `SELECT r.*, c.display_name AS client_name,
              GREATEST(0, EXTRACT(EPOCH FROM r.expires_at - now()))::int AS expires_in_sec
         FROM requests r JOIN users c ON c.id = r.client_id
        WHERE r.streamer_id = $1 AND r.status = 'pending' AND r.expires_at > now()
        ORDER BY r.created_at DESC LIMIT 1`,
      [req.user.id],
    );
    return { ...row, pending_request: pending ?? null };
  });

  /**
   * La app Android pregunta aquí cada pocos segundos, desde Java, aunque la página esté congelada
   * en segundo plano. Mantiene al transmisor visible y devuelve el pedido pendiente, si lo hay.
   */
  app.get('/api/presence/pending', { preHandler: requireUser }, async (req) => {
    const pr = await one<{ in_service: boolean }>(
      `UPDATE presence SET native = true,
              background_until = GREATEST(COALESCE(background_until, now()), now() + make_interval(mins => $2))
        WHERE user_id = $1 AND in_service
        RETURNING in_service`,
      [req.user.id, BACKGROUND_MAX_MIN],
    );
    if (!pr) return { in_service: false, pending_request: null };
    const pending = await one(
      `SELECT r.id, r.description, c.display_name AS client_name,
              GREATEST(0, EXTRACT(EPOCH FROM r.expires_at - now()))::int AS expires_in_sec
         FROM requests r JOIN users c ON c.id = r.client_id
        WHERE r.streamer_id = $1 AND r.status = 'pending' AND r.expires_at > now()
        ORDER BY r.created_at DESC LIMIT 1`,
      [req.user.id],
    );
    return { in_service: true, pending_request: pending ?? null };
  });

  app.delete('/api/presence', { preHandler: requireUser }, async (req) => {
    await q('UPDATE presence SET in_service = false, background_until = NULL, updated_at = now() WHERE user_id = $1', [req.user.id]);
    return { in_service: false };
  });

  /**
   * Transmisores libres cerca de un punto, en su ubicación exacta
   * (o redondeada a ~200 m si el transmisor lo eligió en su perfil).
   */
  app.get('/api/streamers/near', { preHandler: requireUser }, async (req) => {
    const p = parse(
      z.object({
        lat: z.coerce.number().pipe(lat),
        lng: z.coerce.number().pipe(lng),
        radius_km: z.coerce.number().min(0.1).max(50).default(3),
      }),
      req.query,
    );
    const dLat = p.radius_km / 111.32;
    const dLng = p.radius_km / (111.32 * Math.max(Math.cos((p.lat * Math.PI) / 180), 0.01));
    const rows = await q(
      `WITH c AS (
         SELECT pr.user_id, pr.lat, pr.lng, pr.audio_only, u.display_name,
                COALESCE(pr.background_until > now(), false) AS in_background,
                sp.price_per_min_cents, sp.rating_sum, sp.rating_count, sp.bio, (sp.show_exact AND NOT sp.listed) AS show_exact,
                2 * 6371 * asin(sqrt(
                  power(sin(radians(pr.lat - $1) / 2), 2) +
                  cos(radians($1)) * cos(radians(pr.lat)) * power(sin(radians(pr.lng - $2) / 2), 2)
                )) AS km
           FROM presence pr
           JOIN users u ON u.id = pr.user_id AND NOT u.is_banned
           JOIN streamer_profiles sp ON sp.user_id = pr.user_id
          WHERE pr.in_service
            AND ${PRESENCE_AVAILABLE('pr', '$7')}
            AND pr.lat BETWEEN $1 - $3 AND $1 + $3
            AND pr.lng BETWEEN $2 - $4 AND $2 + $4
            AND pr.user_id <> $6
            AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.streamer_id = pr.user_id AND s.status IN ('waiting','live'))
            AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.streamer_id = pr.user_id AND r.status = 'pending')
       )
       SELECT * FROM c WHERE km <= $5 ORDER BY km LIMIT 50`,
      [p.lat, p.lng, dLat, dLng, p.radius_km, req.user.id, config.presenceStaleSec],
    );
    return rows.map((r) => ({
      user_id: r.user_id,
      display_name: r.display_name,
      // Ubicación exacta, salvo que el transmisor haya elegido verse aproximado (~200 m)
      // o salga en la lista «En servicio» (ahí todos lo ven, así que nunca exacto)
      exact: r.show_exact,
      approx_lat: r.show_exact ? r.lat : fuzz(r.lat),
      approx_lng: r.show_exact ? r.lng : fuzz(r.lng),
      distance_km: r.show_exact ? Math.round(r.km * 10) / 10 : Math.max(0.2, Math.round(r.km * 5) / 5),
      price_per_min_cents: r.price_per_min_cents,
      audio_only: r.audio_only,
      in_background: r.in_background, // responde por notificación: puede tardar unos segundos
      rating: r.rating_count ? Math.round((r.rating_sum / r.rating_count) * 10) / 10 : null,
      rating_count: r.rating_count,
      bio: r.bio,
    }));
  });

  /**
   * Lista «En servicio»: los transmisores que eligieron salir en ella, con lo que ofrecen.
   * Solo zona (barrio) y distancia redondeada a medio kilómetro: nunca el punto exacto.
   */
  app.get('/api/streamers/list', { preHandler: requireUser }, async (req) => {
    const p = parse(
      z.object({
        lat: z.coerce.number().pipe(lat).optional(),
        lng: z.coerce.number().pipe(lng).optional(),
        category: z.string().max(40).optional(),
      }),
      req.query,
    );
    const rows = await q(
      `SELECT pr.user_id, pr.lat, pr.lng, pr.audio_only, pr.zone_label, u.display_name,
              COALESCE(pr.background_until > now(), false) AS in_background,
              sp.price_per_min_cents, sp.rating_sum, sp.rating_count, sp.bio, sp.offer_title, sp.offer_category,
              EXISTS (SELECT 1 FROM sessions s WHERE s.streamer_id = pr.user_id AND s.status IN ('waiting','live'))
                OR EXISTS (SELECT 1 FROM requests r WHERE r.streamer_id = pr.user_id AND r.status = 'pending') AS busy
         FROM presence pr
         JOIN users u ON u.id = pr.user_id AND NOT u.is_banned
         JOIN streamer_profiles sp ON sp.user_id = pr.user_id AND sp.listed AND sp.offer_title IS NOT NULL
        WHERE pr.in_service
          AND ${PRESENCE_AVAILABLE('pr', '$1')}
          AND ($2::text IS NULL OR sp.offer_category = $2)
        ORDER BY pr.updated_at DESC
        LIMIT 200`,
      [config.presenceStaleSec, p.category ?? null],
    );
    const out = rows.map((r) => {
      const aLat = fuzz(r.lat, 0.004);
      const aLng = fuzz(r.lng, 0.004);
      const km = p.lat != null && p.lng != null ? haversineKm(p.lat, p.lng, aLat, aLng) : null;
      return {
        user_id: r.user_id,
        display_name: r.display_name,
        offer_title: r.offer_title,
        offer_category: r.offer_category,
        zone_label: r.zone_label,
        exact: false,
        approx_lat: aLat,
        approx_lng: aLng,
        distance_km: km == null ? null : Math.max(0.5, Math.round(km * 2) / 2),
        price_per_min_cents: r.price_per_min_cents,
        audio_only: r.audio_only,
        in_background: r.in_background,
        busy: r.busy, // transmitiendo o con un pedido esperando
        rating: r.rating_count ? Math.round((r.rating_sum / r.rating_count) * 10) / 10 : null,
        rating_count: r.rating_count,
        bio: r.bio,
      };
    });
    // Libres primero; dentro de eso, los más cercanos
    out.sort((a, b) => Number(a.busy) - Number(b.busy) || (a.distance_km ?? 0) - (b.distance_km ?? 0));
    return out;
  });
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}
