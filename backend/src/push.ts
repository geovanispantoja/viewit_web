import * as webpush from 'web-push';
import { one, q } from './db.js';

/**
 * Notificaciones push de la web (suenan aunque la app esté en segundo plano).
 * Las claves VAPID se crean solas la primera vez y se guardan en la base,
 * así no hay que tocar el .env.
 */
let ready: Promise<string> | null = null;

export function vapidPublicKey(): Promise<string> {
  ready ??= (async () => {
    let row = await one<{ value: { publicKey: string; privateKey: string } }>(
      `SELECT value FROM settings WHERE key = 'vapid'`,
    );
    if (!row) {
      const keys = webpush.generateVAPIDKeys();
      await q(`INSERT INTO settings (key, value) VALUES ('vapid', $1) ON CONFLICT (key) DO NOTHING`, [
        JSON.stringify(keys),
      ]);
      row = await one(`SELECT value FROM settings WHERE key = 'vapid'`);
    }
    const subject = process.env.VAPID_SUBJECT ?? 'mailto:geovanis.pantoja@gmail.com';
    webpush.setVapidDetails(subject, row!.value.publicKey, row!.value.privateKey);
    return row!.value.publicKey;
  })().catch((e) => {
    ready = null;
    throw e;
  });
  return ready;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string; // a dónde va al tocar la notificación
  tag: string; // notificaciones con el mismo tag se reemplazan
  urgent?: boolean;
}

type Sender = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<unknown>;
let sender: Sender = async (sub, payload) => {
  await vapidPublicKey();
  return webpush.sendNotification(sub, payload, { TTL: 90, urgency: 'high' });
};
/** Solo para pruebas: reemplaza el envío real. */
export function setPushSender(fn: Sender) {
  sender = fn;
}

/** Manda la notificación a todos los teléfonos del usuario. Nunca lanza error. */
export async function pushTo(userIds: string | string[], payload: PushPayload) {
  const ids = Array.isArray(userIds) ? userIds : [userIds];
  if (!ids.length) return 0;
  const subs = await q(`SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1::uuid[])`, [ids]);
  let sent = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload));
        sent++;
        await q('UPDATE push_subscriptions SET last_ok_at = now() WHERE id = $1', [s.id]);
      } catch (e: any) {
        // 404/410: el navegador ya no tiene esa suscripción (desinstaló o quitó el permiso)
        if (e?.statusCode === 404 || e?.statusCode === 410) await q('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
        else console.error('push falló:', e?.statusCode ?? '', e?.body ?? e?.message ?? e);
      }
    }),
  );
  return sent;
}

export async function pushToAdmins(payload: PushPayload) {
  const admins = await q(`SELECT id FROM users WHERE role = 'admin' AND NOT is_banned`);
  return pushTo(
    admins.map((a) => a.id),
    payload,
  );
}

/** Condición SQL: el transmisor `p` (alias de presence) cuenta como disponible. */
export const PRESENCE_AVAILABLE = (alias: string, staleParam: string) => `(
  ${alias}.updated_at > now() - make_interval(secs => ${staleParam})
  OR (${alias}.background_until > now()
      AND (${alias}.native OR EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = ${alias}.user_id)))
)`;
