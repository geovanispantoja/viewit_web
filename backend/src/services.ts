import type { PoolClient } from 'pg';
import { HttpError } from './auth.js';
import { config } from './config.js';
import { getSetting, one, q, tx } from './db.js';
import { closeRoom, createRoomFor, listSessionRooms, roomNameFor, sessionIdFromRoom } from './livekit.js';
import { notify } from './realtime.js';
import { PRESENCE_AVAILABLE, pushTo, pushToAdmins } from './push.js';
import { checkDescription, repeatedTarget, RULES_VERSION } from './moderation.js';
import { chargeMinute, hold, release } from './wallet.js';

export const CATEGORIES = [
  'cola_tienda',
  'feria',
  'compraventa',
  'inmueble_vehiculo',
  'turismo',
  'evento_laboral',
  'evento_privado',
] as const;
export type Category = (typeof CATEGORIES)[number];

// Estados en que un usuario está "ocupado"
const ACTIVE_REQ = `status = 'pending'`;
const ACTIVE_SES = `status IN ('waiting','live')`;

// ───────────────────────── Pedidos ─────────────────────────

export async function createRequest(input: {
  clientId: string;
  streamerId: string;
  category: Category;
  description: string;
  targetLat?: number;
  targetLng?: number;
  audioOnly: boolean;
}) {
  if (input.clientId === input.streamerId) throw new HttpError(400, 'a_ti_mismo', 'No puedes pedirte a ti mismo');
  const check = checkDescription(input.description);
  if (check.block)
    throw new HttpError(400, 'no_permitido', `Ese pedido no está permitido (${check.block}). Revisa las reglas de uso.`);

  const r = await createRequestTx(input, check.flag);
  if (r.flagged) {
    // Avisar al admin para que pueda mirar la transmisión si se acepta
    const admins = await q(`SELECT id FROM users WHERE role = 'admin'`);
    await notify(admins.map((a) => a.id), 'moderation:flag', { request_id: r.id, reason: r.flag_reason });
    await pushToAdmins({
      title: 'Pedido marcado para revisar',
      body: `${r.client_name}: "${r.description.slice(0, 80)}" (${r.flag_reason})`,
      url: '/#/admin',
      tag: `alerta-${r.id}`,
    }).catch(() => 0);
  }
  // Aviso push: suena aunque el transmisor tenga la app en segundo plano
  const price = (r.price_per_min_cents / 100).toLocaleString('es');
  await pushTo(input.streamerId, {
    title: `${r.client_name} quiere ${r.audio_only ? 'oír' : 'ver'} tu zona`,
    body: `${r.description.slice(0, 90)} · ${price} CUP/min. Tienes ${r.expires_in_sec} s para aceptar.`,
    url: '/#/transmitir',
    tag: `pedido-${r.id}`,
    urgent: true,
  }).catch(() => 0);
  return r;
}

async function createRequestTx(input: Parameters<typeof createRequest>[0], flagReason: string | null) {
  return tx(async (c) => {
    const me = await one('SELECT rules_version_accepted FROM users WHERE id = $1', [input.clientId], c);
    if (!me || me.rules_version_accepted < RULES_VERSION)
      throw new HttpError(409, 'reglas', 'Acepta las reglas de uso antes de pedir un video');
    flagReason ??= await repeatedTarget(c, input.clientId, input.targetLat, input.targetLng);
    const holdMinutes = await getSetting<number>('hold_minutes', c);
    const ttl = await getSetting<number>('request_ttl_sec', c);

    // El transmisor debe estar EN SERVICIO, con GPS reciente y libre
    const st = await one<{ price_per_min_cents: number; audio_only: boolean }>(
      `SELECT sp.price_per_min_cents, p.audio_only
         FROM presence p
         JOIN streamer_profiles sp ON sp.user_id = p.user_id
         JOIN users u ON u.id = p.user_id
        WHERE p.user_id = $1 AND p.in_service AND NOT u.is_banned
          AND ${PRESENCE_AVAILABLE('p', '$2')}`,
      [input.streamerId, config.presenceStaleSec],
      c,
    );
    if (!st) throw new HttpError(409, 'no_disponible', 'Ese transmisor ya no está en servicio');
    if (st.audio_only && !input.audioOnly)
      throw new HttpError(409, 'solo_audio', 'Ese transmisor solo ofrece audio');

    // Bloquear al transmisor para que dos clientes no lo tomen a la vez
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [input.streamerId]);
    const busy = await one(
      `SELECT 1 FROM requests WHERE streamer_id = $1 AND ${ACTIVE_REQ}
       UNION ALL SELECT 1 FROM sessions WHERE streamer_id = $1 AND ${ACTIVE_SES} LIMIT 1`,
      [input.streamerId],
      c,
    );
    if (busy) throw new HttpError(409, 'ocupado', 'Ese transmisor está atendiendo otro pedido');

    const mine = await one(
      `SELECT 1 FROM requests WHERE client_id = $1 AND ${ACTIVE_REQ}
       UNION ALL SELECT 1 FROM sessions WHERE client_id = $1 AND ${ACTIVE_SES} LIMIT 1`,
      [input.clientId],
      c,
    );
    if (mine) throw new HttpError(409, 'ya_tienes_uno', 'Ya tienes un pedido o una transmisión en curso');

    const holdCents = st.price_per_min_cents * holdMinutes;
    const r = await one(
      `INSERT INTO requests (client_id, streamer_id, category, description, target_lat, target_lng,
                             audio_only, price_per_min_cents, hold_cents, expires_at, flagged, flag_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(secs => $10), $11, $12)
       RETURNING *, EXTRACT(EPOCH FROM expires_at - now())::int AS expires_in_sec`,
      [
        input.clientId,
        input.streamerId,
        input.category,
        input.description,
        input.targetLat ?? null,
        input.targetLng ?? null,
        input.audioOnly,
        st.price_per_min_cents,
        holdCents,
        ttl,
        !!flagReason,
        flagReason,
      ],
      c,
    );
    await hold(c, input.clientId, holdCents, { type: 'request', id: r.id });

    const client = await one('SELECT display_name FROM users WHERE id = $1', [input.clientId], c);
    await notify(input.streamerId, 'request:new', { ...r, client_name: client.display_name }, c);
    return { ...r, client_name: client.display_name as string };
  });
}

/** Cierra un pedido pendiente (rechazo, vencimiento o cancelación) y devuelve lo retenido. */
async function closeRequest(
  c: PoolClient,
  requestId: string,
  status: 'rejected' | 'expired' | 'cancelled',
  reason?: string,
) {
  const r = await one(`SELECT * FROM requests WHERE id = $1 FOR UPDATE`, [requestId], c);
  if (!r || r.status !== 'pending') return null;
  const upd = await one(
    `UPDATE requests SET status = $2, reject_reason = $3, responded_at = now() WHERE id = $1 RETURNING *`,
    [requestId, status, reason ?? null],
    c,
  );
  await release(c, r.client_id, r.hold_cents, { type: 'request', id: r.id, note: status });
  await notify([r.client_id, r.streamer_id], 'request:updated', upd, c);
  return upd;
}

export async function respondRequest(requestId: string, streamerId: string, accept: boolean, reason?: string) {
  const out = await respondRequestTx(requestId, streamerId, accept, reason);
  // La sala se crea fuera de la transacción: si LiveKit tarda, no bloquea la base
  if (out.session) await createRoomFor(out.session.id);
  return out;
}

async function respondRequestTx(
  requestId: string,
  streamerId: string,
  accept: boolean,
  reason?: string,
): Promise<{ request: any; session?: any }> {
  return tx(async (c) => {
    const r = await one(`SELECT * FROM requests WHERE id = $1 FOR UPDATE`, [requestId], c);
    if (!r || r.streamer_id !== streamerId) throw new HttpError(404, 'no_existe');
    if (r.status !== 'pending') throw new HttpError(409, 'ya_respondido', 'Ese pedido ya no está pendiente');
    if (new Date(r.expires_at) < new Date()) {
      await closeRequest(c, requestId, 'expired');
      throw new HttpError(409, 'vencido', 'El pedido venció');
    }
    if (!accept) return { request: await closeRequest(c, requestId, 'rejected', reason) };

    const feeBps = await getSetting<number>('fee_bps', c);
    const upd = await one(
      `UPDATE requests SET status = 'accepted', responded_at = now() WHERE id = $1 RETURNING *`,
      [requestId],
      c,
    );
    const s = await one(
      `INSERT INTO sessions (id, request_id, client_id, streamer_id, room_name, price_per_min_cents, fee_bps, held_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        r.id, // la sesión usa el mismo id que el pedido: más fácil de seguir
        r.id,
        r.client_id,
        r.streamer_id,
        roomNameFor(r.id),
        r.price_per_min_cents,
        feeBps,
        r.hold_cents,
      ],
      c,
    );
    // Lo retenido pasa del pedido a la sesión (solo cambia la referencia en el libro)
    await c.query(
      `INSERT INTO ledger (user_id, kind, ref_type, ref_id, note, balance_after, held_after)
       SELECT $1,'hold','session',$2,'traspaso desde pedido', balance_cents, held_cents FROM wallets WHERE user_id = $1`,
      [r.client_id, s.id],
    );
    await notify([r.client_id, r.streamer_id], 'request:updated', upd, c);
    await notify([r.client_id, r.streamer_id], 'session:updated', s, c);
    return { request: upd, session: s };
  });
}

export async function cancelRequest(requestId: string, clientId: string) {
  return tx(async (c) => {
    const r = await one(`SELECT client_id FROM requests WHERE id = $1`, [requestId], c);
    if (!r || r.client_id !== clientId) throw new HttpError(404, 'no_existe');
    const out = await closeRequest(c, requestId, 'cancelled');
    if (!out) throw new HttpError(409, 'ya_respondido', 'Ese pedido ya no está pendiente');
    return out;
  });
}

export async function expireRequests() {
  const rows = await q(`SELECT id FROM requests WHERE status = 'pending' AND expires_at < now() LIMIT 100`);
  for (const r of rows) await tx((c) => closeRequest(c, r.id, 'expired'));
  return rows.length;
}

// ───────────────────────── Sesiones ─────────────────────────

/** El transmisor ya está publicando: empieza a correr el cobro (primer minuto al momento). */
export async function markLive(sessionId: string) {
  return tx(async (c) => {
    const s = await one(`SELECT * FROM sessions WHERE id = $1 FOR UPDATE`, [sessionId], c);
    if (!s || s.status !== 'waiting') return s;
    await c.query(`UPDATE sessions SET status = 'live', live_at = now(), next_charge_at = now() WHERE id = $1`, [
      sessionId,
    ]);
    return chargeOne(c, sessionId);
  }).then(async (s) => {
    if (s?.status === 'ended') await closeRoom(s.room_name);
    return s;
  });
}

/** Cobra un minuto de una sesión ya bloqueada. Si no hay saldo, la termina. */
async function chargeOne(c: PoolClient, sessionId: string) {
  const s = await one(`SELECT * FROM sessions WHERE id = $1`, [sessionId], c);
  const res = await chargeMinute(c, s, s.held_cents);
  if (!res.ok) return endSessionLocked(c, s, 'saldo_agotado');

  const held = s.held_cents + res.extended - s.price_per_min_cents;
  const upd = await one(
    `UPDATE sessions
        SET held_cents = $2, minutes_charged = minutes_charged + 1, charged_cents = charged_cents + price_per_min_cents,
            next_charge_at = next_charge_at + make_interval(secs => $3)
      WHERE id = $1 RETURNING *`,
    [sessionId, held, config.billingMinuteSec],
    c,
  );

  // Aviso de saldo bajo: quedan menos de 2 minutos en total
  const left = res.wallet.balance_cents + held;
  if (left < 2 * s.price_per_min_cents && !s.low_balance_warned) {
    await c.query(`UPDATE sessions SET low_balance_warned = true WHERE id = $1`, [sessionId]);
    await notify(
      s.client_id,
      'session:low_balance',
      { session_id: sessionId, minutes_left: Math.floor(left / s.price_per_min_cents) },
      c,
    );
  } else if (left >= 2 * s.price_per_min_cents && s.low_balance_warned) {
    await c.query(`UPDATE sessions SET low_balance_warned = false WHERE id = $1`, [sessionId]);
  }
  await notify([s.client_id, s.streamer_id], 'session:updated', upd, c);
  return upd;
}

async function endSessionLocked(c: PoolClient, s: any, reason: string) {
  if (s.status === 'ended') return s;
  await release(c, s.client_id, s.held_cents, { type: 'session', id: s.id, note: `fin: ${reason}` });
  const upd = await one(
    `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = $2, held_cents = 0, next_charge_at = NULL
      WHERE id = $1 RETURNING *`,
    [s.id, reason],
    c,
  );
  await notify([s.client_id, s.streamer_id], 'session:updated', upd, c);
  return upd;
}

/** Termina la sesión (cobro y devolución) y después cierra la sala de LiveKit. */
export async function endSession(sessionId: string, reason: string) {
  const ended = await tx(async (c) => {
    const s = await one(`SELECT * FROM sessions WHERE id = $1 FOR UPDATE`, [sessionId], c);
    if (!s) throw new HttpError(404, 'no_existe');
    return endSessionLocked(c, s, reason);
  });
  await closeRoom(ended.room_name);
  return ended;
}

/**
 * Red de seguridad: cierra toda sala de LiveKit cuya sesión ya terminó o no existe.
 * Cubre los casos en que el cierre inmediato falló o alguien volvió a entrar con un token viejo.
 */
export async function sweepRooms() {
  const names = await listSessionRooms();
  if (!names.length) return 0;
  const ids = names.map(sessionIdFromRoom).filter((x): x is string => !!x && /^[0-9a-f-]{36}$/i.test(x));
  const alive = new Set(
    (await q(`SELECT id FROM sessions WHERE id = ANY($1::uuid[]) AND status IN ('waiting','live')`, [ids])).map(
      (r) => r.id,
    ),
  );
  let closed = 0;
  for (const n of names) {
    const id = sessionIdFromRoom(n);
    if (id && alive.has(id)) continue;
    if (await closeRoom(n)) closed++;
  }
  return closed;
}

/** Marca que alguien salió o volvió a la sala (viene de los webhooks de LiveKit). */
export async function participantPresence(sessionId: string, userId: string, present: boolean) {
  return tx(async (c) => {
    const s = await one(`SELECT * FROM sessions WHERE id = $1 FOR UPDATE`, [sessionId], c);
    if (!s || s.status === 'ended') return;
    const col = userId === s.streamer_id ? 'streamer_left_at' : userId === s.client_id ? 'client_left_at' : null;
    if (!col) return;
    if (present) {
      // Si el transmisor vuelve, el cobro se reanuda dentro de un minuto
      const extra =
        col === 'streamer_left_at' && s.streamer_left_at && s.status === 'live'
          ? `, next_charge_at = now() + make_interval(secs => ${config.billingMinuteSec})`
          : '';
      await c.query(`UPDATE sessions SET ${col} = NULL ${extra} WHERE id = $1`, [sessionId]);
    } else {
      await c.query(`UPDATE sessions SET ${col} = now() WHERE id = $1`, [sessionId]);
    }
  });
}

/** Un paso del worker: vence pedidos, cobra minutos y cierra sesiones abandonadas. */
export async function workerTick() {
  const stats = { expired: 0, charged: 0, ended: 0 };
  const toClose: string[] = [];
  stats.expired = await expireRequests();

  // Cobros pendientes (SKIP LOCKED: si hubiera dos workers no cobran doble)
  for (;;) {
    const done = await tx(async (c) => {
      const s = await one(
        `SELECT id FROM sessions
          WHERE status = 'live' AND streamer_left_at IS NULL AND next_charge_at <= now()
          ORDER BY next_charge_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [],
        c,
      );
      if (!s) return false;
      const out = await chargeOne(c, s.id);
      if (out.status === 'ended') {
        stats.ended++;
        toClose.push(out.room_name);
      } else stats.charged++;
      return true;
    });
    if (!done) break;
  }
  for (const room of toClose) await closeRoom(room);

  // Cierres por desconexión o porque nunca empezó
  const stale = await q(
    `SELECT id,
            CASE WHEN status = 'waiting' AND created_at < now() - make_interval(secs => $2) THEN 'no_empezo'
                 WHEN streamer_left_at < now() - make_interval(secs => $1) THEN 'transmisor_desconectado'
                 WHEN client_left_at   < now() - make_interval(secs => $1) THEN 'cliente_desconectado'
            END AS reason
       FROM sessions
      WHERE status IN ('waiting','live')
        AND ( (status = 'waiting' AND created_at < now() - make_interval(secs => $2))
           OR streamer_left_at < now() - make_interval(secs => $1)
           OR client_left_at   < now() - make_interval(secs => $1) )`,
    [config.disconnectGraceSec, config.startTimeoutSec],
  );
  for (const s of stale) {
    await endSession(s.id, s.reason);
    stats.ended++;
  }
  return stats;
}
