import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../auth.js';
import { config } from '../config.js';
import { one } from '../db.js';
import { parse } from '../http.js';
import { closeRoom, recordingEnabled, sessionIdFromRoom, startTrackRecording, webhookReceiver } from '../livekit.js';
import { handleIncomingSms } from '../payments.js';
import { clientIp, limits } from '../limiter.js';
import { markLive, participantPresence } from '../services.js';

export default async function webhookRoutes(app: FastifyInstance) {
  // LiveKit manda application/webhook+json y hay que verificar la firma con el cuerpo crudo
  app.addContentTypeParser('application/webhook+json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post('/webhooks/livekit', async (req, rep) => {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    let ev;
    try {
      ev = await webhookReceiver.receive(raw, req.headers.authorization);
    } catch {
      throw new HttpError(401, 'firma_invalida');
    }
    const sessionId = sessionIdFromRoom(ev.room?.name);
    if (!sessionId) return rep.send({ ok: true });
    const who = ev.participant?.identity;

    // Cualquier actividad en una sala cuya sesión ya terminó (o no existe): se cierra al momento
    if (['room_started', 'participant_joined', 'track_published'].includes(ev.event)) {
      const valid = /^[0-9a-f-]{36}$/i.test(sessionId);
      const cur = valid ? await one('SELECT status FROM sessions WHERE id = $1', [sessionId]) : null;
      if (!cur || cur.status === 'ended') {
        await closeRoom(ev.room!.name);
        return rep.send({ ok: true, closed: true });
      }
    }

    switch (ev.event) {
      case 'participant_joined':
        if (who) await participantPresence(sessionId, who, true);
        break;
      case 'participant_left':
        if (who) await participantPresence(sessionId, who, false);
        break;
      case 'track_published': {
        const s = await one('SELECT streamer_id, status, record FROM sessions WHERE id = $1', [sessionId]);
        if (s && who === s.streamer_id) {
          if (s.status === 'waiting') await markLive(sessionId);
          if (recordingEnabled && s.record && ev.track?.sid && ev.room?.name) {
            const egressId = await startTrackRecording(ev.room.name, ev.track.sid, sessionId).catch(() => null);
            if (egressId)
              await one(
                `INSERT INTO recordings (session_id, egress_id, expires_at) VALUES ($1,$2, now() + interval '7 days')
                 RETURNING id`,
                [sessionId, egressId],
              );
          }
        }
        break;
      }
      case 'egress_ended': {
        const info = ev.egressInfo;
        if (info?.egressId) {
          const file = info.fileResults?.[0];
          await one(
            `UPDATE recordings SET status = $2, file_path = $3, size_bytes = $4 WHERE egress_id = $1 RETURNING id`,
            [info.egressId, file ? 'ready' : 'failed', file?.filename ?? null, file ? Number(file.size) : null],
          );
        }
        break;
      }
    }
    return rep.send({ ok: true });
  });

  /**
   * El teléfono Android pasarela reenvía aquí cada SMS de Transfermóvil.
   * Cabecera X-SMS-Secret = SMS_SECRET del .env.
   */
  app.post('/webhooks/sms', async (req) => {
    const ipKey = `sms:${clientIp(req)}`;
    limits.smsFailByIp.check(ipKey);
    const given = Buffer.from(String(req.headers['x-sms-secret'] ?? ''));
    const expected = Buffer.from(config.smsSecret);
    if (!config.smsSecret || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      limits.smsFailByIp.hit(ipKey);
      throw new HttpError(401, 'secreto_invalido');
    }
    const b = parse(z.object({ from: z.string().max(40).optional(), body: z.string().min(1).max(2000) }), req.body);
    return handleIncomingSms(b.from, b.body);
  });
}
