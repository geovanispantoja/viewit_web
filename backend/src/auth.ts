import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { one } from './db.js';

export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

export interface AuthUser {
  id: string;
  role: 'user' | 'admin';
  displayName: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser;
  }
}

export const hashPassword = (p: string) => bcrypt.hash(p, 10);
export const checkPassword = (p: string, h: string) => bcrypt.compare(p, h);

export function signToken(userId: string): string {
  return jwt.sign({ sub: userId }, config.jwtSecret, { expiresIn: config.jwtTtl as any });
}

/** Valida el token y devuelve el usuario si existe y no está bloqueado. */
export async function userFromToken(token: string | undefined): Promise<AuthUser> {
  if (!token) throw new HttpError(401, 'sin_token', 'Inicia sesión');
  let sub: string;
  try {
    sub = (jwt.verify(token, config.jwtSecret) as jwt.JwtPayload).sub as string;
  } catch {
    throw new HttpError(401, 'token_invalido', 'La sesión venció, entra de nuevo');
  }
  const u = await one<{ id: string; role: 'user' | 'admin'; display_name: string; is_banned: boolean }>(
    'SELECT id, role, display_name, is_banned FROM users WHERE id = $1',
    [sub],
  );
  if (!u) throw new HttpError(401, 'usuario_no_existe');
  if (u.is_banned) throw new HttpError(403, 'bloqueado', 'Tu cuenta está bloqueada');
  return { id: u.id, role: u.role, displayName: u.display_name };
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

export async function requireUser(req: FastifyRequest, _rep: FastifyReply) {
  req.user = await userFromToken(bearer(req));
}

export async function requireAdmin(req: FastifyRequest, rep: FastifyReply) {
  await requireUser(req, rep);
  if (req.user.role !== 'admin') throw new HttpError(403, 'solo_admin');
}
