import type { PoolClient } from 'pg';
import { one } from './db.js';

/**
 * Versión vigente de las reglas de uso. Si se cambia el texto de las reglas en la web
 * (frontend/src/rules.ts), se sube este número y todos tienen que aceptarlas de nuevo.
 */
export const RULES_VERSION = 1;

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');

/** Pedidos que se rechazan sin más: contenido sexual. */
const BLOCK: [RegExp, string][] = [
  [/\bporn/, 'contenido sexual'],
  [/\bdesnud/, 'contenido sexual'],
  [/\bencuer/, 'contenido sexual'],
  [/\bsexo\b|\bsexual/, 'contenido sexual'],
  [/\bxxx\b/, 'contenido sexual'],
  [/\bmasturb/, 'contenido sexual'],
  [/\bstriptease|\bstrip\b/, 'contenido sexual'],
  [/\bnudes?\b/, 'contenido sexual'],
];

/** Pedidos que se permiten pero se marcan para que el admin los revise. */
const FLAG: [RegExp, string][] = [
  [/\bvigil/, 'posible vigilancia de una persona'],
  [/\bespi(a|ar|e|o)\b/, 'posible vigilancia de una persona'],
  [/\b(seguir|sigue|siguele|persigue|perseguir) a\b/, 'posible seguimiento de una persona'],
  [/\b(quien|quienes) (entra|sale|entran|salen|esta con)\b/, 'posible vigilancia de una persona'],
  [/\bmi (esposa|esposo|mujer|marido|novia|novio|ex|pareja|jeva|jevo|suegra)\b/, 'posible vigilancia de una persona'],
  [/\bamante\b/, 'posible vigilancia de una persona'],
  [/\b(ventana|balcon|dentro de la casa|adentro de la casa|cuarto)\b/, 'posible interior o vivienda ajena'],
  [/\b(policia|patrulla|detenid|arrest)/, 'posible uso no utilitario'],
  [/\b(protesta|cacerolazo|manifestacion)/, 'posible uso no utilitario'],
];

export type Check = { block: string | null; flag: string | null };

export function checkDescription(text: string): Check {
  const t = norm(text);
  for (const [re, why] of BLOCK) if (re.test(t)) return { block: why, flag: null };
  for (const [re, why] of FLAG) if (re.test(t)) return { block: null, flag: why };
  return { block: null, flag: null };
}

/** Patrón sospechoso: el mismo cliente pide varias veces el mismo punto en 24 h. */
export async function repeatedTarget(c: PoolClient, clientId: string, lat?: number, lng?: number) {
  if (lat == null || lng == null) return null;
  const r = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM requests
      WHERE client_id = $1 AND created_at > now() - interval '24 hours' AND target_lat IS NOT NULL
        AND abs(target_lat - $2) < 0.0014 AND abs(target_lng - $3) < 0.0014`,
    [clientId, lat, lng],
    c,
  );
  return r && r.n >= 2 ? `pide el mismo punto por ${r.n + 1}.ª vez en 24 h` : null;
}
