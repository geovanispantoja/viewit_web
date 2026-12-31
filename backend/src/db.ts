import pg from 'pg';
import { config } from './config.js';

// bigint (int8) llega como string por defecto; los montos caben de sobra en Number.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export type Db = pg.Pool | pg.PoolClient;

export async function q<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  db: Db = pool,
): Promise<T[]> {
  const r = await db.query<T>(text, params);
  return r.rows;
}

export async function one<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  db: Db = pool,
): Promise<T | undefined> {
  const r = await db.query<T>(text, params);
  return r.rows[0];
}

/** Ejecuta fn dentro de una transacción. Si lanza error, todo se deshace. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export async function getSetting<T = number>(key: string, db: Db = pool): Promise<T> {
  const row = await one<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key], db);
  if (!row) throw new Error(`Ajuste ${key} no existe`);
  return row.value;
}
