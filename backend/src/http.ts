import type { z } from 'zod';
import { HttpError } from './auth.js';

/** Valida datos de entrada con zod; si fallan, responde 400 con el primer error legible. */
export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new HttpError(400, 'datos_invalidos', `${i.path.join('.') || 'datos'}: ${i.message}`);
  }
  return r.data;
}

/** Redondea una coordenada a una cuadrícula de ~200 m para no revelar la posición exacta. */
export function fuzz(v: number, step = 0.002) {
  return Math.round(v / step) * step;
}
