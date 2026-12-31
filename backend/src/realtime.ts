import type { Server as HttpServer } from 'node:http';
import pg from 'pg';
import { Server } from 'socket.io';
import { config } from './config.js';
import { pool, type Db } from './db.js';
import { userFromToken } from './auth.js';

/**
 * Eventos en tiempo real.
 * Cualquier proceso (API o worker) llama a notify(); viaja por NOTIFY de Postgres y
 * la API lo entrega por Socket.IO. Si notify() se llama dentro de una transacción,
 * el aviso sale solo cuando la transacción se confirma (nunca avisa algo que se deshizo).
 */
const CHANNEL = 'viewit_events';

export type ServerEvent =
  | 'request:new' // al transmisor: te llegó un pedido
  | 'request:updated' // a ambos: aceptado/rechazado/vencido/cancelado
  | 'session:updated' // a ambos: waiting → live → ended
  | 'session:low_balance' // al cliente: queda poco saldo
  | 'wallet:updated' // al dueño del monedero
  | 'topup:updated'
  | 'withdrawal:updated'
  | 'moderation:flag' // a los admins: un pedido quedó marcado para revisar
  | 'announcement:new'; // aviso del admin

export async function notify(userIds: string | string[], event: ServerEvent, data: unknown, db: Db = pool) {
  const to = Array.isArray(userIds) ? userIds : [userIds];
  await db.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify({ to, event, data })]);
}

export async function attachRealtime(server: HttpServer) {
  const io = new Server(server, {
    path: '/socket.io',
    cors: { origin: config.corsOrigin.includes('*') ? true : config.corsOrigin },
  });

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth?.token ?? socket.handshake.query?.token) as string | undefined;
      const user = await userFromToken(token);
      socket.data.user = user;
      next();
    } catch (e: any) {
      next(new Error(e?.code ?? 'no_autorizado'));
    }
  });

  io.on('connection', (socket) => {
    socket.join(`user:${socket.data.user.id}`);
  });

  // Conexión dedicada para escuchar NOTIFY (se reconecta si se cae)
  let listener: pg.Client | null = null;
  const listen = async () => {
    try {
      listener = new pg.Client({ connectionString: config.databaseUrl });
      listener.on('notification', (msg) => {
        if (!msg.payload) return;
        try {
          const { to, event, data } = JSON.parse(msg.payload);
          for (const id of to as string[]) io.to(`user:${id}`).emit(event, data);
        } catch {
          /* aviso mal formado: se ignora */
        }
      });
      listener.on('error', () => {
        listener?.end().catch(() => {});
        setTimeout(listen, 2000);
      });
      await listener.connect();
      await listener.query(`LISTEN ${CHANNEL}`);
    } catch {
      setTimeout(listen, 2000);
    }
  };
  await listen();

  return {
    io,
    close: async () => {
      io.close();
      await listener?.end().catch(() => {});
    },
  };
}
