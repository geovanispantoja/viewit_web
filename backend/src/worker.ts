import { config } from './config.js';
import { pool } from './db.js';
import { runMigrations } from './migrate.js';
import { sweepRooms, workerTick } from './services.js';

/**
 * Worker: cada pocos segundos vence pedidos sin respuesta, cobra los minutos
 * de las transmisiones en vivo y cierra las abandonadas.
 */
await runMigrations();
console.log(`worker iniciado (cada ${config.workerTickMs} ms, minuto = ${config.billingMinuteSec} s)`);

let running = true;
let busy = false;
const timer = setInterval(async () => {
  if (busy || !running) return;
  busy = true;
  try {
    const s = await workerTick();
    if (s.expired || s.charged || s.ended) console.log(new Date().toISOString(), JSON.stringify(s));
  } catch (e) {
    console.error('error en el worker', e);
  } finally {
    busy = false;
  }
}, config.workerTickMs);

// Cada 30 s: cerrar salas de LiveKit de sesiones ya terminadas (red de seguridad)
const sweepMs = Number(process.env.ROOM_SWEEP_MS ?? 30000);
const sweeper = setInterval(async () => {
  if (!running) return;
  try {
    const n = await sweepRooms();
    if (n) console.log(new Date().toISOString(), `salas cerradas por barrido: ${n}`);
  } catch (e: any) {
    console.error('no se pudo revisar las salas de LiveKit:', e?.message ?? e);
  }
}, sweepMs);

const stop = async () => {
  running = false;
  clearInterval(timer);
  clearInterval(sweeper);
  while (busy) await new Promise((r) => setTimeout(r, 100));
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
