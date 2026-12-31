import type { FastifyRequest } from 'fastify';
import { HttpError } from './auth.js';

/**
 * Límite de intentos en memoria (la API corre en un solo contenedor).
 * Cada clave guarda las marcas de tiempo de sus intentos dentro de la ventana.
 */
export class Limiter {
  private hits = new Map<string, number[]>();

  constructor(
    public readonly limit: number,
    public readonly windowMs: number,
  ) {
    // limpieza periódica para que el mapa no crezca sin fin
    setInterval(() => this.cleanup(), Math.min(windowMs, 60_000)).unref();
  }

  private recent(key: string, now = Date.now()) {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Lanza 429 si la clave ya llegó al límite. No cuenta un intento. */
  check(key: string, message = 'Demasiados intentos. Espera un rato y vuelve a probar.') {
    const now = Date.now();
    const list = this.recent(key, now);
    if (list.length >= this.limit) {
      const retryAfter = Math.ceil((list[0] + this.windowMs - now) / 1000);
      const err = new HttpError(429, 'demasiados_intentos', message);
      (err as any).retryAfter = retryAfter;
      throw err;
    }
  }

  hit(key: string) {
    const list = this.recent(key);
    list.push(Date.now());
    this.hits.set(key, list);
  }

  /** check + hit en un solo paso. */
  take(key: string, message?: string) {
    this.check(key, message);
    this.hit(key);
  }

  reset(key: string) {
    this.hits.delete(key);
  }

  private cleanup() {
    for (const k of [...this.hits.keys()]) this.recent(k);
  }
}

const env = (name: string, def: number) => Number(process.env[name] ?? def);
const MIN = 60_000;

export const limits = {
  // Login: todos los intentos de una misma IP
  loginByIp: new Limiter(env('LOGIN_IP_LIMIT', 20), env('LOGIN_IP_WINDOW_MIN', 15) * MIN),
  // Login: intentos FALLIDOS contra un mismo teléfono, venga de la IP que venga
  loginFailByPhone: new Limiter(env('LOGIN_PHONE_LIMIT', 5), env('LOGIN_PHONE_WINDOW_MIN', 15) * MIN),
  // Registro: cuentas nuevas desde una misma IP
  registerByIp: new Limiter(env('REGISTER_IP_LIMIT', 5), env('REGISTER_IP_WINDOW_MIN', 60) * MIN),
  // Webhook de SMS con secreto equivocado
  smsFailByIp: new Limiter(env('SMS_FAIL_LIMIT', 10), 15 * MIN),
};

/**
 * IP real del usuario. Si el túnel o el proxy pone la IP en una cabecera fija
 * (p. ej. Cloudflare: cf-connecting-ip), se configura TRUSTED_IP_HEADER.
 * Si no, se usa req.ip, que respeta TRUST_PROXY_HOPS (ver server.ts).
 */
export function clientIp(req: FastifyRequest): string {
  const h = process.env.TRUSTED_IP_HEADER?.toLowerCase();
  if (h) {
    const v = req.headers[h];
    const first = (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip;
}
