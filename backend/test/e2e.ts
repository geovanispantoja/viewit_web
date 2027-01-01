/**
 * Prueba de punta a punta del backend (sin LiveKit real: los webhooks se firman aquí
 * y un LiveKit falso registra qué salas se crean y se cierran).
 * Uso: DATABASE_URL=postgres://.../viewit_test npm run e2e
 * ⚠ BORRA Y RECREA EL ESQUEMA: solo corre contra una base cuyo nombre termine en _test.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioc, type Socket } from 'socket.io-client';

const dbName = new URL(process.env.DATABASE_URL ?? 'postgres://x/none').pathname.slice(1);
if (!dbName.endsWith('_test')) {
  console.error(`Me niego: la base "${dbName}" no termina en _test y esta prueba la borraría.`);
  process.exit(2);
}

// ── LiveKit falso (API Twirp de RoomService) ──
const lk = { created: [] as string[], deleted: [] as string[], rooms: [] as string[] };
const fakeLk = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const data = body ? JSON.parse(body) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/CreateRoom')) {
      lk.created.push(data.name);
      return res.end(JSON.stringify({ name: data.name }));
    }
    if (req.url?.endsWith('/DeleteRoom')) {
      lk.deleted.push(data.room);
      lk.rooms = lk.rooms.filter((r) => r !== data.room);
      return res.end('{}');
    }
    if (req.url?.endsWith('/ListRooms')) return res.end(JSON.stringify({ rooms: lk.rooms.map((name) => ({ name })) }));
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'not_found', msg: 'no' }));
  });
});
await new Promise<void>((r) => fakeLk.listen(0, '127.0.0.1', () => r()));
process.env.LIVEKIT_API_URL = `http://127.0.0.1:${(fakeLk.address() as any).port}`;

process.env.JWT_SECRET ??= 'test-secret';
process.env.LIVEKIT_API_KEY ??= 'devkey';
process.env.LIVEKIT_API_SECRET ??= 'devsecret-devsecret-devsecret-123';
process.env.SMS_SECRET ??= 'sms-secret';
process.env.BILLING_MINUTE_SEC ??= '60';

const { pool, q, one } = await import('../src/db.js');
await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
const { runMigrations } = await import('../src/migrate.js');
await runMigrations(() => {});
const { buildServer } = await import('../src/server.js');
const { attachRealtime } = await import('../src/realtime.js');
const { workerTick, sweepRooms } = await import('../src/services.js');
const { parseTransfermovilSms } = await import('../src/payments.js');
const { setPushSender } = await import('../src/push.js');
const pushes: { endpoint: string; payload: any }[] = [];
const deadEndpoints = new Set<string>();
setPushSender(async (sub, payload) => {
  if (deadEndpoints.has(sub.endpoint)) throw Object.assign(new Error('gone'), { statusCode: 410 });
  pushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
});

const app = await buildServer({ logger: false });
const rt = await attachRealtime(app.server);
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${(app.server.address() as any).port}`;

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`  ✔ ${name}`);
};

const randIp = () => `10.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}`;
async function api(method: string, path: string, token?: string, body?: unknown, headers: any = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'x-forwarded-for': randIp(),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
const expectOk = async (p: Promise<{ status: number; data: any }>) => {
  const r = await p;
  if (r.status >= 300) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.data)}`);
  return r.data;
};

async function register(phone: string, name: string, acceptRules = true) {
  const r = await expectOk(api('POST', '/api/auth/register', undefined, { phone, password: 'clave-segura-1', display_name: name }));
  if (acceptRules) await expectOk(api('POST', '/api/me/rules', r.token, { version: 1 }));
  return r;
}

async function livekitWebhook(event: any) {
  const body = JSON.stringify({ id: 'EV_' + Math.random(), createdAt: String(Math.floor(Date.now() / 1000)), ...event });
  const sha = createHash('sha256').update(body).digest('base64');
  const token = jwt.sign({ sha256: sha }, process.env.LIVEKIT_API_SECRET!, {
    issuer: process.env.LIVEKIT_API_KEY,
    expiresIn: 60,
  });
  const res = await fetch(base + '/webhooks/livekit', {
    method: 'POST',
    headers: { 'content-type': 'application/webhook+json', authorization: token },
    body,
  });
  return { status: res.status, data: await res.json() };
}

function socketFor(token: string): Promise<{ s: Socket; events: { event: string; data: any }[] }> {
  return new Promise((resolve, reject) => {
    const s = ioc(base, { auth: { token }, transports: ['websocket'] });
    const events: { event: string; data: any }[] = [];
    sockets.push(s);
    s.onAny((event, data) => events.push({ event, data }));
    s.on('connect', () => resolve({ s, events }));
    s.on('connect_error', reject);
  });
}
const sockets: Socket[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wallet = (t: string) => expectOk(api('GET', '/api/wallet', t));
const forceCharge = (id: string) => q(`UPDATE sessions SET next_charge_at = now() - interval '1 second' WHERE id = $1`, [id]);

try {
  console.log('Cuentas y perfil');
  const S = await register('52000001', 'Transmisor Ana');
  const C = await register('52000002', 'Cliente Luis');
  const A = await register('52000003', 'Admin Geo');
  await q(`UPDATE users SET role = 'admin' WHERE id = $1`, [A.user.id]);
  const dup = await api('POST', '/api/auth/register', undefined, { phone: '52000001', password: 'clave-segura-1', display_name: 'Otra' });
  assert.equal(dup.status, 409);
  const login = await expectOk(api('POST', '/api/auth/login', undefined, { phone: '52000002', password: 'clave-segura-1' }));
  assert.ok(login.token);
  assert.equal((await api('POST', '/api/auth/login', undefined, { phone: '52000002', password: 'mala' })).status, 401);
  ok('registro, login, teléfono duplicado y clave mala');

  const N = await register('52000099', 'Sin Reglas', false);
  assert.equal((await api('PUT', '/api/me/streamer', N.token, { price_per_min_cents: 1000 })).data.error, 'reglas');
  assert.equal((await api('POST', '/api/me/rules', N.token, { version: 99 })).status, 409);
  assert.equal((await expectOk(api('GET', '/api/me', S.token))).rules_version_accepted, 1);
  assert.equal((await expectOk(api('GET', '/api/config'))).rules_version, 1);
  ok('sin aceptar las reglas no se puede transmitir; la versión vieja no sirve');

  assert.equal((await api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.1, lng: -82.3 })).status, 409);
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, card_cup: '9205 1234 5678 9012', card_holder: 'Ana P' }));
  await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, accuracy_m: 12 }));
  ok('sin perfil no puede ponerse EN SERVICIO; con perfil sí');

  console.log('Mapa');
  const near = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37&radius_km=3', C.token));
  assert.equal(near.length, 1);
  assert.equal(near[0].user_id, S.user.id);
  assert.equal(near[0].approx_lat, 23.11361, 'por defecto se ve la ubicación exacta');
  assert.equal(near[0].exact, true);
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, show_exact: false }));
  const nearFuzz = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37&radius_km=3', C.token));
  assert.notEqual(nearFuzz[0].approx_lat, 23.11361);
  assert.ok(Math.abs(nearFuzz[0].approx_lat - 23.11361) < 0.002);
  assert.equal(nearFuzz[0].exact, false);
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, show_exact: true }));
  assert.equal((await one('SELECT card_cup FROM streamer_profiles WHERE user_id = $1', [S.user.id])).card_cup, '9205123456789012');
  const far = await expectOk(api('GET', '/api/streamers/near?lat=20.0&lng=-76.0&radius_km=3', C.token));
  assert.equal(far.length, 0);
  ok('mapa: ubicación exacta por defecto; aproximada (~200 m) si el transmisor lo elige');

  console.log('Apodos y lista «En servicio»');
  assert.equal((await api('POST', '/api/auth/register', null, { phone: '52000090', password: 'clave-segura-1', display_name: 'cliente luis' })).data.error, 'apodo_en_uso');
  assert.equal((await api('POST', '/api/auth/register', null, { phone: '52000091', password: 'clave-segura-1', display_name: 'Llama 52345678' })).status, 400);
  assert.equal((await api('PUT', '/api/me/nick', C.token, { display_name: 'Transmisor Ana' })).data.error, 'apodo_en_uso');
  await expectOk(api('PUT', '/api/me/nick', C.token, { display_name: 'Luisito' }));
  await expectOk(api('PUT', '/api/me/nick', C.token, { display_name: 'Cliente Luis' }));
  ok('apodo: único, sin teléfonos, se puede cambiar');

  assert.equal((await expectOk(api('GET', '/api/streamers/list?lat=23.12&lng=-82.37', C.token))).length, 0, 'nadie sale en la lista sin elegirlo');
  assert.equal((await api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, listed: true })).data.error, 'sin_oferta');
  assert.equal((await api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, offer_title: 'show desnudo', listed: true })).data.error, 'oferta_no_permitida');
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, offer_title: 'El Malecón al atardecer', offer_category: 'turismo', listed: true }));
  await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, zone_label: 'Vedado' }));
  const list = await expectOk(api('GET', '/api/streamers/list?lat=23.12&lng=-82.37', C.token));
  assert.equal(list.length, 1);
  assert.equal(list[0].offer_title, 'El Malecón al atardecer');
  assert.equal(list[0].zone_label, 'Vedado');
  assert.equal(list[0].distance_km % 0.5, 0, 'distancia redondeada a medio kilómetro');
  assert.notEqual(list[0].approx_lat, 23.11361, 'la lista nunca da el punto exacto');
  assert.equal(JSON.stringify(list).includes('52000001'), false, 'la lista no trae el teléfono');
  assert.equal((await expectOk(api('GET', '/api/streamers/list?category=cola_tienda', C.token))).length, 0);
  assert.equal((await expectOk(api('GET', '/api/streamers/list?category=turismo', C.token))).length, 1);
  const nearListed = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37&radius_km=3', C.token));
  assert.equal(nearListed[0].exact, false, 'quien sale en la lista tampoco se ve exacto en el mapa');
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 1000, listed: false }));
  assert.equal((await expectOk(api('GET', '/api/streamers/list', C.token))).length, 0);
  assert.equal((await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37&radius_km=3', C.token)))[0].exact, true);
  ok('lista «En servicio»: solo quien lo elige, con su oferta, barrio y distancia aproximada');

  console.log('Recargas');
  const noMoney = await api('POST', '/api/requests', C.token, {
    streamer_id: S.user.id, category: 'cola_tienda', description: 'Ver la cola de la tienda de 23 y 12',
  });
  assert.equal(noMoney.status, 409);
  assert.equal(noMoney.data.error, 'saldo_insuficiente');
  ok('sin saldo no se puede pedir');

  const t1 = await expectOk(api('POST', '/api/wallet/topups', C.token, { method: 'transfermovil', amount_cents: 20000, reference: 'tmw111' }));
  assert.equal((await api('POST', `/api/admin/topups/${t1.id}/approve`, C.token, {})).status, 403);
  await expectOk(api('POST', `/api/admin/topups/${t1.id}/approve`, A.token, {}));
  assert.equal((await api('POST', '/api/wallet/topups', C.token, { method: 'transfermovil', amount_cents: 1, reference: 'TMW111' })).status, 400);
  assert.equal((await api('POST', '/api/wallet/topups', C.token, { method: 'transfermovil', amount_cents: 500, reference: 'TMW111' })).status, 409);
  assert.equal((await wallet(C.token)).balance_cents, 20000);
  ok('recarga manual aprobada por el admin; referencia repetida rechazada');

  const sample = 'El titular del telefono 52000002 le ha realizado una transferencia a la cuenta 9205XXXXXXXX1234 de 50.00 CUP. Nro. Transacción TMW999.';
  assert.deepEqual(parseTransfermovilSms(sample), { amountCents: 5000, reference: 'TMW999' });
  assert.deepEqual(parseTransfermovilSms('... de 1,500.00 CUP. Nro. Transaccion: ab12'), { amountCents: 150000, reference: 'AB12' });
  await expectOk(api('POST', '/api/wallet/topups', C.token, { method: 'transfermovil', amount_cents: 5000, reference: 'TMW999' }));
  assert.equal((await api('POST', '/webhooks/sms', undefined, { body: sample }, { 'x-sms-secret': 'mal' })).status, 401);
  const sms = await expectOk(api('POST', '/webhooks/sms', undefined, { from: 'PAGOxMOVIL', body: sample }, { 'x-sms-secret': 'sms-secret' }));
  assert.equal(sms.matched, true);
  assert.equal((await wallet(C.token)).balance_cents, 25000);
  ok('SMS de Transfermóvil leído y recarga aprobada sola');

  await expectOk(api('PUT', '/api/admin/settings', A.token, { usd_cup_rate: 410 }));
  const z = await expectOk(api('POST', '/api/wallet/topups', C.token, { method: 'zelle', amount_cents: 1000, reference: 'ZELLE-ABC' }));
  const za = await expectOk(api('POST', `/api/admin/topups/${z.id}/approve`, A.token, {}));
  assert.equal(za.credited_cents, 410000); // 10 USD × 410
  assert.equal((await wallet(C.token)).balance_cents, 435000);
  await q(`UPDATE wallets SET balance_cents = 25000 WHERE user_id = $1`, [C.user.id]); // volver a una cifra fácil
  ok('recarga Zelle en USD convertida a CUP con la tasa del admin');

  // Filtro de pedidos (antes de abrir sockets, con el transmisor libre)
  const noRulesReq = await api('POST', '/api/requests', N.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria del parque' });
  assert.equal(noRulesReq.data.error, 'reglas');
  const sexy = await api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'turismo', description: 'Quiero ver gente desnuda en la playa' });
  assert.equal(sexy.status, 400);
  assert.equal(sexy.data.error, 'no_permitido');
  const spy = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'cola_tienda', description: 'Quiero saber si mi esposa está en la cola' }));
  assert.equal(spy.flagged, true);
  assert.match(spy.flag_reason, /vigilancia/);
  // La app Android, desde Java, pregunta por el pedido pendiente aunque la página esté congelada
  const pend = await expectOk(api('GET', '/api/presence/pending', S.token));
  assert.equal(pend.in_service, true);
  assert.equal(pend.pending_request.id, spy.id);
  assert.equal(pend.pending_request.client_name, 'Cliente Luis');
  assert.equal(pend.pending_request.description, 'Quiero saber si mi esposa está en la cola');
  assert.equal((await expectOk(api('GET', '/api/presence/pending', C.token))).in_service, false);
  ok('la app nativa recibe el pedido pendiente con una consulta corta');
  await expectOk(api('POST', `/api/requests/${spy.id}/cancel`, C.token));
  assert.equal((await expectOk(api('GET', '/api/presence/pending', S.token))).pending_request, null);
  const clean = { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de 17 y K', target_lat: 23.14, target_lng: -82.39 };
  for (let i = 0; i < 2; i++) {
    const r0 = await expectOk(api('POST', '/api/requests', C.token, clean));
    assert.equal(r0.flagged, false);
    await expectOk(api('POST', `/api/requests/${r0.id}/cancel`, C.token));
  }
  const third = await expectOk(api('POST', '/api/requests', C.token, clean));
  assert.equal(third.flagged, true);
  assert.match(third.flag_reason, /mismo punto/);
  await expectOk(api('POST', `/api/requests/${third.id}/cancel`, C.token));
  const flags = await expectOk(api('GET', '/api/admin/flags', A.token));
  assert.equal(flags.length, 2);
  assert.equal((await api('GET', '/api/admin/flags', C.token)).status, 403);
  await q(`UPDATE requests SET created_at = now() - interval '2 days'`); // que no cuenten para lo que sigue
  ok('filtro: contenido sexual se rechaza; espiar o pedir 3 veces el mismo punto se marca para el admin');

  console.log('Pedido y transmisión');
  const sS = await socketFor(S.token);
  const sC = await socketFor(C.token);
  const r = await expectOk(api('POST', '/api/requests', C.token, {
    streamer_id: S.user.id, category: 'cola_tienda', description: 'Ver la cola de la tienda de 23 y 12', target_lat: 23.1365, target_lng: -82.3989,
  }));
  assert.equal(r.hold_cents, 5000);
  let w = await wallet(C.token);
  assert.deepEqual([w.balance_cents, w.held_cents], [20000, 5000]);
  await sleep(300);
  assert.ok(sS.events.some((e) => e.event === 'request:new' && e.data.id === r.id));
  ok('pedido crea retención de 5 min y le llega al transmisor por Socket.IO');

  assert.equal((await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C.token))).length, 0);
  const C2 = await register('52000004', 'Cliente Marta');
  const busy = await api('POST', '/api/requests', C2.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria del parque' });
  assert.equal(busy.status, 409);
  assert.equal((await api('POST', `/api/requests/${r.id}/accept`, C.token)).status, 404);
  ok('transmisor ocupado desaparece del mapa y no acepta otro pedido');

  const acc = await expectOk(api('POST', `/api/requests/${r.id}/accept`, S.token));
  const sid = acc.session.id;
  assert.equal(acc.session.status, 'waiting');
  assert.ok(lk.created.includes(`s_${sid}`), 'al aceptar se crea la sala en LiveKit');
  const det = await expectOk(api('GET', `/api/sessions/${sid}`, C.token));
  assert.equal(det.streamer_location.lat, 23.11361);
  ok('aceptado: sesión creada y el cliente ya ve la ubicación exacta');

  const tokS = await expectOk(api('POST', `/api/sessions/${sid}/token`, S.token));
  const tokC = await expectOk(api('POST', `/api/sessions/${sid}/token`, C.token));
  const gS: any = jwt.verify(tokS.token, process.env.LIVEKIT_API_SECRET!);
  const gC: any = jwt.verify(tokC.token, process.env.LIVEKIT_API_SECRET!);
  assert.equal(gS.video.room, `s_${sid}`);
  assert.deepEqual(gS.video.canPublishSources, ['camera', 'microphone']);
  assert.deepEqual(gC.video.canPublishSources, ['microphone']);
  assert.equal((await api('POST', `/api/sessions/${sid}/token`, C2.token)).status, 404);
  ok('tokens de LiveKit: transmisor con cámara, cliente solo micrófono, extraños fuera');

  const live = await expectOk(api('GET', '/api/admin/live', A.token));
  assert.equal(live.length, 1);
  assert.equal(live[0].description, 'Ver la cola de la tienda de 23 y 12');
  const watch = await expectOk(api('POST', `/api/admin/sessions/${sid}/watch`, A.token));
  const gA: any = jwt.verify(watch.token, process.env.LIVEKIT_API_SECRET!);
  assert.equal(gA.video.hidden, true);
  assert.equal(gA.video.canPublish, false);
  assert.equal(gA.video.canPublishData, false);
  assert.equal(gA.sub, `admin:${A.user.id}`);
  assert.equal((await api('POST', `/api/admin/sessions/${sid}/watch`, C.token)).status, 403);
  await livekitWebhook({ event: 'participant_joined', room: { name: `s_${sid}` }, participant: { identity: `admin:${A.user.id}` } });
  assert.equal((await one('SELECT status FROM sessions WHERE id = $1', [sid])).status, 'waiting');
  ok('supervisión: el admin ve las transmisiones activas y entra oculto, sin cámara, micrófono ni chat');

  assert.equal((await livekitWebhook({ event: 'track_published', room: { name: `s_${sid}` } })).status, 200);
  const bad = await fetch(base + '/webhooks/livekit', { method: 'POST', headers: { 'content-type': 'application/webhook+json', authorization: 'x' }, body: '{}' });
  assert.equal(bad.status, 401);
  await livekitWebhook({ event: 'participant_joined', room: { name: `s_${sid}` }, participant: { identity: S.user.id } });
  await livekitWebhook({ event: 'track_published', room: { name: `s_${sid}` }, participant: { identity: S.user.id }, track: { sid: 'TR_1' } });
  let s = await one('SELECT * FROM sessions WHERE id = $1', [sid]);
  assert.equal(s.status, 'live');
  assert.equal(s.minutes_charged, 1);
  assert.equal(s.held_cents, 4000);
  assert.equal((await wallet(S.token)).balance_cents, 800);
  ok('webhook firmado de LiveKit pone la sesión EN VIVO y cobra el 1er minuto (80% al transmisor)');

  await expectOk(api('POST', `/api/sessions/${sid}/quality`, C.token, { level: '240p' }));
  assert.equal((await api('POST', `/api/sessions/${sid}/quality`, S.token, { level: '240p' })).status, 403);
  assert.equal((await api('POST', `/api/sessions/${sid}/quality`, C.token, { level: '4k' })).status, 400);
  await sleep(200);
  assert.ok(sS.events.some((e) => e.event === 'session:updated' && e.data.quality === '240p'));
  ok('el cliente cambia la calidad y el transmisor recibe el aviso');

  await forceCharge(sid);
  await workerTick();
  s = await one('SELECT * FROM sessions WHERE id = $1', [sid]);
  assert.equal(s.minutes_charged, 2);
  await workerTick(); // no debe cobrar doble antes de tiempo
  assert.equal((await one('SELECT minutes_charged FROM sessions WHERE id = $1', [sid])).minutes_charged, 2);
  ok('el worker cobra cada minuto y no cobra doble');

  await livekitWebhook({ event: 'participant_left', room: { name: `s_${sid}` }, participant: { identity: S.user.id } });
  await forceCharge(sid);
  await workerTick();
  assert.equal((await one('SELECT minutes_charged FROM sessions WHERE id = $1', [sid])).minutes_charged, 2);
  await livekitWebhook({ event: 'participant_joined', room: { name: `s_${sid}` }, participant: { identity: S.user.id } });
  ok('si el transmisor se cae, no se cobra mientras está fuera');

  await expectOk(api('POST', `/api/sessions/${sid}/end`, C.token));
  w = await wallet(C.token);
  assert.deepEqual([w.balance_cents, w.held_cents], [23000, 0]);
  assert.equal((await wallet(S.token)).balance_cents, 1600);
  const fees = await one(`SELECT sum(balance_delta) AS f FROM ledger WHERE kind = 'fee'`);
  assert.equal(fees.f, 400);
  await sleep(200);
  assert.ok(sC.events.some((e) => e.event === 'session:updated' && e.data.status === 'ended'));
  ok('fin: se cobran 2 min (20 CUP), se libera el resto, 4 CUP de comisión');

  const led = await expectOk(api('GET', '/api/wallet/ledger', C.token));
  assert.equal(led[0].balance_after, 23000, 'el último movimiento deja el saldo actual');
  assert.equal(led[0].held_after, 0);
  // (solo los de esta transmisión: antes, la prueba cambió un saldo a mano, fuera del libro)
  const ses = led.filter((x: any) => x.ref_type === 'session' || x.ref_type === 'request');
  assert.ok(ses.length >= 4);
  for (let i = 0; i < ses.length - 1; i++) {
    assert.equal(ses[i].balance_after - ses[i].balance_delta, ses[i + 1].balance_after, 'cada saldo sale del anterior');
    assert.equal(ses[i].held_after - ses[i].held_delta, ses[i + 1].held_after);
  }
  ok('cada movimiento del monedero guarda el saldo que quedó después');

  assert.ok(lk.deleted.includes(`s_${sid}`), 'al terminar se cierra la sala');
  lk.deleted.length = 0;
  const back = await livekitWebhook({ event: 'participant_joined', room: { name: `s_${sid}` }, participant: { identity: C.user.id } });
  assert.equal(back.data.closed, true);
  assert.deepEqual(lk.deleted, [`s_${sid}`]);
  lk.deleted.length = 0;
  await livekitWebhook({ event: 'track_published', room: { name: `s_${sid}` }, participant: { identity: S.user.id }, track: { sid: 'TR_9' } });
  assert.deepEqual(lk.deleted, [`s_${sid}`]);
  assert.equal((await one('SELECT minutes_charged, status FROM sessions WHERE id = $1', [sid])).status, 'ended');
  assert.equal((await api('POST', `/api/sessions/${sid}/token`, C.token)).status, 409);
  ok('FALLA 1 corregida: al terminar se cierra la sala, y si alguien vuelve a entrar se le cierra otra vez');

  await expectOk(api('POST', `/api/sessions/${sid}/rating`, C.token, { stars: 5, comment: 'Muy claro' }));
  assert.equal((await api('POST', `/api/sessions/${sid}/rating`, C.token, { stars: 4 })).status, 409);
  await expectOk(api('POST', '/api/reports', S.token, { reported_id: C.user.id, session_id: sid, reason: 'otro', details: 'prueba' }));
  const near2 = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C2.token));
  assert.equal(near2[0].rating, 5);
  ok('valoración (una sola vez) y reporte');

  console.log('Retiros');
  assert.equal((await api('POST', '/api/wallet/withdrawals', S.token, { amount_cents: 1500 })).status, 400);
  await expectOk(api('PUT', '/api/admin/settings', A.token, { min_withdraw_cents: 1000 }));
  const wd = await expectOk(api('POST', '/api/wallet/withdrawals', S.token, { amount_cents: 1500 }));
  assert.equal((await wallet(S.token)).balance_cents, 100);
  await expectOk(api('POST', `/api/admin/withdrawals/${wd.id}/paid`, A.token, { reference: 'TMW-PAGO-1' }));
  const wd2 = await api('POST', '/api/wallet/withdrawals', C.token, { amount_cents: 1000 });
  assert.equal(wd2.data.error, 'sin_tarjeta');
  ok('retiro a la tarjeta CUP descuenta saldo y el admin lo marca pagado');

  // "No me llegó"
  assert.equal((await api('POST', `/api/wallet/withdrawals/${wd.id}/dispute`, C.token, { note: 'no es mío' })).status, 409);
  const disp = await expectOk(api('POST', `/api/wallet/withdrawals/${wd.id}/dispute`, S.token, { note: 'No me llegó a la tarjeta' }));
  assert.ok(disp.disputed_at);
  assert.equal((await api('POST', `/api/wallet/withdrawals/${wd.id}/dispute`, S.token, { note: 'otra vez' })).status, 409);
  let sum = await expectOk(api('GET', '/api/admin/summary', A.token));
  assert.equal(sum.open_disputes, 1);
  const dl = await expectOk(api('GET', '/api/admin/withdrawals?status=disputed', A.token));
  assert.equal(dl.length, 1);
  await expectOk(api('POST', `/api/admin/withdrawals/${wd.id}/resolve-dispute`, A.token, { resolution: 'Se volvió a transferir, nro. TMW-2' }));
  sum = await expectOk(api('GET', '/api/admin/summary', A.token));
  assert.equal(sum.open_disputes, 0);
  ok('"No me llegó": solo el dueño, una vez; el admin lo ve y lo resuelve');

  const owed = await one(`SELECT (SELECT sum(balance_cents + held_cents) FROM wallets) + (SELECT COALESCE(sum(amount_cents),0) FROM withdrawals WHERE status='pending') AS o`);
  assert.equal(sum.owed_cents, owed.o);
  assert.ok(sum.owed_cents > 0);
  ok(`Admin muestra lo que se debe a los usuarios (${sum.owed_cents / 100} CUP)`);

  console.log('Avisos del admin');
  const an = await expectOk(api('POST', '/api/admin/announcements', A.token, { title: 'Recordatorio', body: 'Prohibido espiar a personas.', audience: 'streamers' }));
  assert.ok(an.recipients >= 1);
  assert.equal((await expectOk(api('GET', '/api/announcements', S.token))).length, 1);
  assert.equal((await expectOk(api('GET', '/api/announcements', C.token))).length, 0, 'un cliente no recibe avisos de transmisores');
  await expectOk(api('POST', `/api/announcements/${an.id}/read`, S.token));
  assert.equal((await expectOk(api('GET', '/api/announcements', S.token))).length, 0);
  assert.equal((await api('POST', `/api/announcements/${an.id}/read`, C.token)).status, 404);
  const one1 = await expectOk(api('POST', '/api/admin/announcements', A.token, { title: 'Hola Luis', body: 'Tu recarga tenía un error.', audience: 'user', phone: '52000002' }));
  assert.equal(one1.recipients, 1);
  assert.equal((await expectOk(api('GET', '/api/announcements', C.token)))[0].title, 'Hola Luis');
  assert.equal((await api('POST', '/api/admin/announcements', A.token, { title: 'Hola nadie', body: 'abc', audience: 'user', phone: '50000000' })).status, 404);
  const sent = await expectOk(api('GET', '/api/admin/announcements', A.token));
  assert.equal(sent.find((x: any) => x.id === an.id).reads, 1);
  assert.equal((await api('POST', '/api/admin/announcements', C.token, { title: 'Hack', body: 'nope', audience: 'all' })).status, 403);
  ok('avisos del admin: a transmisores o a una persona; se marcan leídos y el admin ve cuántos lo leyeron');

  console.log('Avisos push y segundo plano');
  const key = await expectOk(api('GET', '/api/push/key'));
  assert.ok(key.key.length > 60);
  assert.equal((await expectOk(api('GET', '/api/push/key'))).key, key.key, 'la clave no cambia entre llamadas');
  await expectOk(api('POST', '/api/push/subscribe', S.token, { endpoint: 'https://push.example/abc', keys: { p256dh: 'BPk'.padEnd(87, 'x'), auth: 'authauthauth' } }));
  assert.equal((await expectOk(api('GET', '/api/push/status', S.token))).devices, 1);
  pushes.length = 0;
  const rp = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de Cuatro Caminos' }));
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].payload.title, /Cliente Luis quiere ver tu zona/);
  assert.equal(pushes[0].payload.tag, `pedido-${rp.id}`);
  await expectOk(api('POST', `/api/requests/${rp.id}/cancel`, C.token));
  ok('al llegar un pedido sale un aviso push al teléfono del transmisor');

  // Segundo plano: con push sigue visible aunque no mande GPS; sin push, no
  await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, background: true }));
  await q(`UPDATE presence SET updated_at = now() - interval '5 minutes' WHERE user_id = $1`, [S.user.id]);
  let nb = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C.token));
  assert.equal(nb.length, 1);
  assert.equal(nb[0].in_background, true);
  const rbg = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de Cuatro Caminos' }));
  await expectOk(api('POST', `/api/requests/${rbg.id}/cancel`, C.token));
  ok('en segundo plano con avisos push: sigue en el mapa (marcado) y se le puede pedir');

  await q(`UPDATE presence SET background_until = now() - interval '1 second' WHERE user_id = $1`, [S.user.id]);
  assert.equal((await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C.token))).length, 0);
  ok('pasados 10 minutos en segundo plano sale del mapa');

  await q(`UPDATE presence SET background_until = now() + interval '5 minutes' WHERE user_id = $1`, [S.user.id]);
  deadEndpoints.add('https://push.example/abc');
  const rdead = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de Cuatro Caminos' }));
  await expectOk(api('POST', `/api/requests/${rdead.id}/cancel`, C.token));
  assert.equal((await expectOk(api('GET', '/api/push/status', S.token))).devices, 0);
  assert.equal((await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C.token))).length, 0);
  ok('si el teléfono ya no acepta avisos, se borra su suscripción y deja de verse en segundo plano');

  await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664 }));
  assert.equal((await one('SELECT background_until FROM presence WHERE user_id = $1', [S.user.id])).background_until, null);
  ok('al volver a la app, deja de contar como segundo plano');

  // App Android: en segundo plano sigue visible sin push del navegador, y el GPS trae el pedido pendiente
  await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, background: true, native: true }));
  await q(`UPDATE presence SET updated_at = now() - interval '5 minutes' WHERE user_id = $1`, [S.user.id]);
  nb = await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C.token));
  assert.equal(nb.length, 1);
  const rn = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de Cuatro Caminos' }));
  const pres = await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, background: true, native: true }));
  assert.equal(pres.pending_request.id, rn.id);
  assert.equal(pres.pending_request.client_name, 'Cliente Luis');
  assert.ok(pres.pending_request.expires_in_sec > 0);
  await expectOk(api('POST', `/api/requests/${rn.id}/cancel`, C.token));
  assert.equal((await expectOk(api('PUT', '/api/presence', S.token, { in_service: true, lat: 23.11361, lng: -82.36664, native: true }))).pending_request, null);
  ok('app Android: visible en segundo plano sin push, y cada envío de GPS trae el pedido pendiente');

  console.log('Casos límite');
  // Pedido que vence sin respuesta
  const r2 = await expectOk(api('POST', '/api/requests', C.token, { streamer_id: S.user.id, category: 'feria', description: 'Ver la feria de 17 y K' }));
  await q(`UPDATE requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [r2.id]);
  await workerTick();
  assert.equal((await one('SELECT status FROM requests WHERE id = $1', [r2.id])).status, 'expired');
  assert.deepEqual(Object.values(await wallet(C.token)).slice(0, 2), [23000, 0]);
  ok('pedido sin respuesta vence y devuelve lo retenido');

  // Se acaba el saldo a mitad de transmisión
  await expectOk(api('PUT', '/api/me/streamer', S.token, { price_per_min_cents: 500 }));
  const t3 = await expectOk(api('POST', '/api/wallet/topups', C2.token, { method: 'enzona', amount_cents: 3000, reference: 'ENZ-1' }));
  await expectOk(api('POST', `/api/admin/topups/${t3.id}/approve`, A.token, {}));
  const sM = await socketFor(C2.token);
  const r3 = await expectOk(api('POST', '/api/requests', C2.token, { streamer_id: S.user.id, category: 'turismo', description: 'Ver el Malecón ahora mismo' }));
  await expectOk(api('POST', `/api/requests/${r3.id}/accept`, S.token));
  await expectOk(api('POST', `/api/sessions/${r3.id}/live`, S.token));

  // Barrido de salas: cierra las de sesiones terminadas o desconocidas, nunca la que está en vivo
  lk.deleted.length = 0;
  lk.rooms = [`s_${r3.id}`, `s_${sid}`, 's_inventada', 's_00000000-0000-0000-0000-000000000000'];
  assert.equal(await sweepRooms(), 3);
  assert.deepEqual(lk.rooms, [`s_${r3.id}`]);
  assert.ok(!lk.deleted.includes(`s_${r3.id}`));
  ok('el worker barre y cierra salas sobrantes sin tocar la que está en vivo');

  lk.deleted.length = 0;
  for (let i = 0; i < 10; i++) {
    await forceCharge(r3.id);
    await workerTick();
  }
  s = await one('SELECT * FROM sessions WHERE id = $1', [r3.id]);
  assert.equal(s.status, 'ended');
  assert.equal(s.end_reason, 'saldo_agotado');
  assert.equal(s.minutes_charged, 6);
  w = await wallet(C2.token);
  assert.deepEqual([w.balance_cents, w.held_cents], [0, 0]);
  await sleep(200);
  assert.ok(sM.events.some((e) => e.event === 'session:low_balance'));
  assert.deepEqual(lk.deleted, [`s_${r3.id}`]);
  ok('saldo agotado: avisa antes, cobra 6 min de 5 CUP, corta solo y cierra la sala');

  // El transmisor nunca empieza
  const t4 = await expectOk(api('POST', '/api/wallet/topups', C2.token, { method: 'enzona', amount_cents: 5000, reference: 'ENZ-2' }));
  await expectOk(api('POST', `/api/admin/topups/${t4.id}/approve`, A.token, {}));
  const r4 = await expectOk(api('POST', '/api/requests', C2.token, { streamer_id: S.user.id, category: 'compraventa', description: 'Ver el carro antes de comprarlo' }));
  await expectOk(api('POST', `/api/requests/${r4.id}/accept`, S.token));
  await q(`UPDATE sessions SET created_at = now() - interval '1 hour' WHERE id = $1`, [r4.id]);
  await workerTick();
  s = await one('SELECT * FROM sessions WHERE id = $1', [r4.id]);
  assert.equal(s.end_reason, 'no_empezo');
  assert.equal((await wallet(C2.token)).balance_cents, 5000);
  ok('si el transmisor no empieza, se cierra y se devuelve todo');

  // Bloqueo de cuenta
  await expectOk(api('POST', `/api/admin/users/${S.user.id}/ban`, A.token, { banned: true, reason: 'prueba' }));
  assert.equal((await api('GET', '/api/me', S.token)).status, 403);
  assert.equal((await expectOk(api('GET', '/api/streamers/near?lat=23.12&lng=-82.37', C2.token))).length, 0);
  ok('cuenta bloqueada: no entra y sale del mapa');

  console.log('Límite de intentos');
  const ipHeaders = (ip: string) => ({ 'x-forwarded-for': ip });
  const tryLogin = (phone: string, password: string, ip = randIp()) =>
    api('POST', '/api/auth/login', undefined, { phone, password }, ipHeaders(ip));
  // ya hubo 1 clave mala al principio de la prueba: 4 más completan las 5
  for (let i = 0; i < 4; i++) assert.equal((await tryLogin('52000002', 'mala-' + i)).status, 401);
  const locked = await tryLogin('52000002', 'clave-segura-1');
  assert.equal(locked.status, 429);
  assert.equal(locked.data.error, 'demasiados_intentos');
  assert.equal((await tryLogin('52000004', 'clave-segura-1')).status, 200);
  ok('5 claves malas (aunque vengan de IPs distintas) bloquean ese teléfono 15 min; los demás entran');

  const res429 = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': randIp() },
    body: JSON.stringify({ phone: '52000002', password: 'x' }),
  });
  assert.ok(Number(res429.headers.get('retry-after')) > 0);
  ok('la respuesta 429 dice en cuántos segundos reintentar');

  const ip = '203.0.113.7';
  for (let i = 0; i < 20; i++) await tryLogin(`5300${String(i).padStart(4, '0')}`, 'cualquiera', ip);
  assert.equal((await tryLogin('52000004', 'clave-segura-1', ip)).status, 429);
  ok('una misma IP no puede pasar de 20 intentos de login en 15 min');

  const regIp = '198.51.100.9';
  const reg = (n: number, xff = regIp) =>
    api('POST', '/api/auth/register', undefined, { phone: `5400${n}000`, password: 'clave-segura-1', display_name: `Prueba ${n}` }, ipHeaders(xff));
  for (let i = 0; i < 5; i++) assert.equal((await reg(i)).status, 200);
  assert.equal((await reg(6)).status, 429);
  assert.equal((await reg(7, `8.8.8.8, ${regIp}`)).status, 429, 'inventar una IP delante no sirve');
  assert.equal((await reg(8, '192.0.2.50')).status, 200);
  ok('registro: máximo 5 cuentas por IP por hora, y no se salta poniendo una IP falsa');

  for (let i = 0; i < 10; i++) await api('POST', '/webhooks/sms', undefined, { body: 'x' }, { 'x-sms-secret': 'mal', ...ipHeaders('192.0.2.99') });
  assert.equal((await api('POST', '/webhooks/sms', undefined, { body: 'x' }, { 'x-sms-secret': 'sms-secret', ...ipHeaders('192.0.2.99') })).status, 429);
  ok('webhook de SMS: 10 secretos malos bloquean esa IP');

  // Libro cuadra: todo el dinero que entró = saldos + retenido + comisiones + retiros pagados
  const totals = await one(`SELECT
      (SELECT sum(credited_cents) FROM topups WHERE status = 'approved') AS entro,
      (SELECT sum(balance_cents + held_cents) FROM wallets) AS en_monederos,
      (SELECT sum(balance_delta) FROM ledger WHERE kind = 'fee') AS comisiones,
      (SELECT COALESCE(sum(amount_cents),0) FROM withdrawals WHERE status IN ('paid','pending')) AS retirado`);
  const adjusted = 435000 - 25000; // el ajuste manual de la prueba Zelle
  assert.equal(totals.entro - adjusted, totals.en_monederos + totals.comisiones + totals.retirado);
  ok('el libro cuadra: entradas = monederos + comisiones + retiros');

  console.log(`\n${passed} pruebas pasaron ✅`);
} catch (e) {
  console.error('\n❌ FALLÓ:', e);
  process.exitCode = 1;
} finally {
  for (const x of sockets) x.close();
  await rt.close();
  await app.close();
  await pool.end();
  fakeLk.close();
  process.exit(process.exitCode ?? 0); // los temporizadores de limpieza de los límites no cuentan
}
