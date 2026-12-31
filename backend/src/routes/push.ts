import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { one, q } from '../db.js';
import { parse } from '../http.js';
import { pushTo, vapidPublicKey } from '../push.js';

export default async function pushRoutes(app: FastifyInstance) {
  /** Clave pública para que el navegador se suscriba. */
  app.get('/api/push/key', async () => ({ key: await vapidPublicKey() }));

  /** Guarda la suscripción de este teléfono/navegador. */
  app.post('/api/push/subscribe', { preHandler: requireUser }, async (req) => {
    const b = parse(
      z.object({
        endpoint: z.string().url().max(1000),
        keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
      }),
      req.body,
    );
    await one(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
       RETURNING id`,
      [req.user.id, b.endpoint, b.keys.p256dh, b.keys.auth],
    );
    return { ok: true };
  });

  app.delete('/api/push/subscribe', { preHandler: requireUser }, async (req) => {
    const b = parse(z.object({ endpoint: z.string().max(1000) }), req.body);
    await q('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [req.user.id, b.endpoint]);
    return { ok: true };
  });

  /** Manda un aviso de prueba a mis teléfonos, para comprobar que suena. */
  app.post('/api/push/test', { preHandler: requireUser }, async (req) => {
    const sent = await pushTo(req.user.id, {
      title: 'ViewIT: prueba de avisos de pedidos',
      body: `${req.user.displayName}, este teléfono recibirá los pedidos cuando estés EN SERVICIO.`,
      url: '/#/transmitir',
      tag: 'prueba',
    });
    return { sent };
  });

  app.get('/api/push/status', { preHandler: requireUser }, async (req) => {
    const r = await one('SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1', [req.user.id]);
    return { devices: r.n };
  });
}
