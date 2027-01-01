import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { checkPassword, hashPassword, HttpError, requireUser, signToken } from '../auth.js';
import { getSetting, one } from '../db.js';
import { parse } from '../http.js';
import { clientIp, limits } from '../limiter.js';
import { checkDescription, RULES_VERSION } from '../moderation.js';
import { CATEGORIES } from '../services.js';

/** Apodo público: no el nombre real. Letras, números, espacios, punto, guion y guion bajo. */
const nick = z
  .string()
  .trim()
  .transform((s) => s.replace(/\s+/g, ' '))
  .pipe(
    z
      .string()
      .min(3, 'el apodo tiene que tener al menos 3 letras')
      .max(24, 'el apodo puede tener hasta 24 letras')
      .regex(/^[\p{L}\p{N} ._-]+$/u, 'usa solo letras, números, espacios, punto o guion')
      .refine((s) => !/\d{6,}/.test(s.replace(/\D/g, '')), 'no pongas números de teléfono en el apodo'),
  );

async function assertNickFree(n: string, exceptUserId?: string) {
  if (checkDescription(n).block) throw new HttpError(400, 'apodo_no_permitido', 'Ese apodo no está permitido');
  const taken = await one('SELECT 1 FROM users WHERE lower(display_name) = lower($1) AND id IS DISTINCT FROM $2', [n, exceptUserId ?? null]);
  if (taken) throw new HttpError(409, 'apodo_en_uso', 'Ese apodo ya lo usa otra persona. Prueba con otro.');
}

const phone = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^\+?\d{8,15}$/, 'teléfono inválido'));

export default async function accountRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', async (req) => {
    limits.registerByIp.take(`reg:${clientIp(req)}`, 'Se crearon demasiadas cuentas desde esta conexión. Prueba más tarde.');
    const b = parse(
      z.object({
        phone,
        password: z.string().min(8, 'mínimo 8 caracteres').max(100),
        display_name: nick,
        email: z.string().email().optional(),
      }),
      req.body,
    );
    const exists = await one('SELECT 1 FROM users WHERE phone = $1', [b.phone]);
    if (exists) throw new HttpError(409, 'telefono_en_uso', 'Ya hay una cuenta con ese teléfono');
    await assertNickFree(b.display_name);
    const u = await one(
      `INSERT INTO users (phone, email, password_hash, display_name) VALUES ($1,$2,$3,$4)
       RETURNING id, phone, display_name, role`,
      [b.phone, b.email ?? null, await hashPassword(b.password), b.display_name],
    );
    await one('INSERT INTO wallets (user_id) VALUES ($1) RETURNING user_id', [u.id]);
    return { token: signToken(u.id), user: u };
  });

  app.post('/api/auth/login', async (req) => {
    limits.loginByIp.take(`ip:${clientIp(req)}`);
    const b = parse(z.object({ phone, password: z.string().max(100) }), req.body);
    const phoneKey = `phone:${b.phone}`;
    limits.loginFailByPhone.check(
      phoneKey,
      'Demasiados intentos fallidos con este teléfono. Espera 15 minutos y vuelve a probar.',
    );
    const u = await one('SELECT id, phone, display_name, role, password_hash, is_banned FROM users WHERE phone = $1', [
      b.phone,
    ]);
    if (!u || !(await checkPassword(b.password, u.password_hash))) {
      limits.loginFailByPhone.hit(phoneKey);
      throw new HttpError(401, 'credenciales', 'Teléfono o contraseña incorrectos');
    }
    limits.loginFailByPhone.reset(phoneKey);
    if (u.is_banned) throw new HttpError(403, 'bloqueado', 'Tu cuenta está bloqueada');
    delete u.password_hash;
    delete u.is_banned;
    return { token: signToken(u.id), user: u };
  });

  app.get('/api/me', { preHandler: requireUser }, async (req) => {
    const u = await one(
      `SELECT u.id, u.phone, u.email, u.display_name, u.role, u.created_at, u.rules_version_accepted,
              row_to_json(sp.*) AS streamer, row_to_json(p.*) AS presence,
              w.balance_cents, w.held_cents
         FROM users u
         LEFT JOIN streamer_profiles sp ON sp.user_id = u.id
         LEFT JOIN presence p ON p.user_id = u.id
         LEFT JOIN wallets w ON w.user_id = u.id
        WHERE u.id = $1`,
      [req.user.id],
    );
    return u;
  });

  /** Cambiar el apodo público. */
  app.put('/api/me/nick', { preHandler: requireUser }, async (req) => {
    const b = parse(z.object({ display_name: nick }), req.body);
    await assertNickFree(b.display_name, req.user.id);
    return one('UPDATE users SET display_name = $2 WHERE id = $1 RETURNING id, display_name', [req.user.id, b.display_name]);
  });

  /** Aceptar las reglas de uso (versión vigente). */
  app.post('/api/me/rules', { preHandler: requireUser }, async (req) => {
    const b = parse(z.object({ version: z.number().int() }), req.body);
    if (b.version !== RULES_VERSION)
      throw new HttpError(409, 'reglas_cambiaron', 'Las reglas cambiaron. Recarga la página para leer las nuevas.');
    return one(
      `UPDATE users SET rules_version_accepted = $2, rules_accepted_at = now() WHERE id = $1
       RETURNING rules_version_accepted, rules_accepted_at`,
      [req.user.id, RULES_VERSION],
    );
  });

  /** Crear o actualizar el perfil de transmisor (precio y tarjeta CUP). */
  app.put('/api/me/streamer', { preHandler: requireUser }, async (req) => {
    const ok = await one('SELECT rules_version_accepted FROM users WHERE id = $1', [req.user.id]);
    if (!ok || ok.rules_version_accepted < RULES_VERSION)
      throw new HttpError(409, 'reglas', 'Acepta las reglas de uso antes de transmitir');
    const min = await getSetting<number>('min_price_cents');
    const max = await getSetting<number>('max_price_cents');
    const b = parse(
      z.object({
        price_per_min_cents: z.number().int().min(min).max(max),
        card_cup: z
          .string()
          .transform((s) => s.replace(/\D/g, ''))
          .pipe(z.string().length(16, 'la tarjeta tiene 16 dígitos'))
          .optional(),
        card_holder: z.string().trim().max(80).optional(),
        bio: z.string().trim().max(300).optional(),
        show_exact: z.boolean().optional(),
        // Lista «En servicio»
        offer_title: z.string().trim().max(80).optional(),
        offer_category: z.enum(CATEGORIES).optional(),
        listed: z.boolean().optional(),
      }),
      req.body,
    );
    if (b.offer_title && checkDescription(b.offer_title).block)
      throw new HttpError(400, 'oferta_no_permitida', 'Lo que ofreces no cumple las reglas de ViewIT. Escríbelo de otra forma.');
    if (b.listed && !(b.offer_title && b.offer_title.length >= 3))
      throw new HttpError(400, 'sin_oferta', 'Para salir en la lista, escribe qué ofreces');
    return one(
      `INSERT INTO streamer_profiles (user_id, price_per_min_cents, card_cup, card_holder, bio, show_exact, offer_title, offer_category, listed)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6,true),$7,$8,COALESCE($9,false))
       ON CONFLICT (user_id) DO UPDATE SET
         price_per_min_cents = EXCLUDED.price_per_min_cents,
         card_cup   = COALESCE(EXCLUDED.card_cup, streamer_profiles.card_cup),
         card_holder= COALESCE(EXCLUDED.card_holder, streamer_profiles.card_holder),
         bio        = COALESCE(EXCLUDED.bio, streamer_profiles.bio),
         show_exact = COALESCE($6, streamer_profiles.show_exact),
         offer_title    = COALESCE($7, streamer_profiles.offer_title),
         offer_category = COALESCE($8, streamer_profiles.offer_category),
         listed         = COALESCE($9, streamer_profiles.listed),
         updated_at = now()
       RETURNING *`,
      [
        req.user.id,
        b.price_per_min_cents,
        b.card_cup ?? null,
        b.card_holder ?? null,
        b.bio ?? null,
        b.show_exact ?? null,
        b.offer_title ?? null,
        b.offer_category ?? null,
        b.listed ?? null,
      ],
    );
  });
}
