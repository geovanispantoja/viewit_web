import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { HttpError } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import accountRoutes from './routes/account.js';
import adminRoutes from './routes/admin.js';
import mapRoutes from './routes/map.js';
import sessionRoutes from './routes/sessions.js';
import walletRoutes from './routes/wallet.js';
import pushRoutes from './routes/push.js';
import announcementRoutes from './routes/announcements.js';
import webhookRoutes from './routes/webhooks.js';

export async function buildServer(opts: { logger?: boolean } = {}) {
  // Cuántos proxies hay delante de la API (túnel/proxy de Pablo = 1). No usar `true`:
  // con `true` cualquiera podría inventarse la IP en X-Forwarded-For y saltarse los límites.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: (_addr: string, i: number) => i < hops, bodyLimit: 64 * 1024 });

  await app.register(cors, { origin: config.corsOrigin.includes('*') ? true : config.corsOrigin });

  app.setErrorHandler((err: any, req, rep) => {
    if (err instanceof HttpError) {
      if ((err as any).retryAfter) rep.header('Retry-After', String((err as any).retryAfter));
      return rep.status(err.status).send({ error: err.code, message: err.message });
    }
    if (err.validation || err.statusCode === 400 || err.statusCode === 415) {
      return rep.status(err.statusCode ?? 400).send({ error: 'peticion_invalida', message: err.message });
    }
    req.log.error(err);
    return rep.status(500).send({ error: 'error_interno', message: 'Algo falló, inténtalo de nuevo' });
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  await app.register(accountRoutes);
  await app.register(mapRoutes);
  await app.register(sessionRoutes);
  await app.register(walletRoutes);
  await app.register(adminRoutes);
  await app.register(webhookRoutes);
  await app.register(pushRoutes);
  await app.register(announcementRoutes);

  // La web (PWA) compilada vive en backend/public y se sirve desde el mismo dominio
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
  if (existsSync(path.join(publicDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: publicDir,
      wildcard: true,
      cacheControl: false,
      setHeaders: (res, file) => {
        // Los archivos con hash en el nombre no cambian nunca; index.html y sw.js siempre se revisan
        if (/\/assets\//.test(file)) res.header('cache-control', 'public, max-age=31536000, immutable');
        else res.header('cache-control', 'no-cache');
      },
    });
    app.setNotFoundHandler((req, rep) => {
      const isApi = /^\/(api|webhooks|socket\.io|health|assets)(\/|$)/.test(req.url);
      if (req.method === 'GET' && !isApi) return rep.header('cache-control', 'no-cache').sendFile('index.html');
      return rep.status(404).send({ error: 'no_existe', message: 'Esa ruta no existe' });
    });
  }

  return app;
}
