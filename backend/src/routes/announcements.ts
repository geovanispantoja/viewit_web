import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireUser } from '../auth.js';
import { one, q } from '../db.js';
import { parse } from '../http.js';

/** Condición SQL: el aviso `a` le corresponde al usuario $1. */
export const FOR_USER = `(
  a.audience = 'all'
  OR (a.audience = 'user' AND a.target_user_id = $1)
  OR (a.audience = 'streamers' AND EXISTS (SELECT 1 FROM streamer_profiles sp WHERE sp.user_id = $1))
)`;

export default async function announcementRoutes(app: FastifyInstance) {
  /** Avisos del admin que todavía no he marcado como leídos. */
  app.get('/api/announcements', { preHandler: requireUser }, async (req) =>
    q(
      `SELECT a.id, a.title, a.body, a.created_at FROM announcements a
        WHERE ${FOR_USER}
          AND a.created_at > now() - interval '60 days'
          AND NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.user_id = $1)
        ORDER BY a.created_at`,
      [req.user.id],
    ),
  );

  app.post('/api/announcements/:id/read', { preHandler: requireUser }, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const a = await one(`SELECT a.id FROM announcements a WHERE a.id = $2 AND ${FOR_USER}`, [req.user.id, id]);
    if (!a) throw new HttpError(404, 'no_existe');
    await q(`INSERT INTO announcement_reads (announcement_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, req.user.id]);
    return { ok: true };
  });
}
