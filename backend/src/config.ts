function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 8094),
  databaseUrl: req('DATABASE_URL'),
  jwtSecret: req('JWT_SECRET'),
  jwtTtl: process.env.JWT_TTL ?? '30d',
  corsOrigin: (process.env.CORS_ORIGIN ?? '*').split(',').map((s) => s.trim()),

  livekit: {
    // URL que usan los navegadores (wss://lk.tudominio)
    publicUrl: req('LIVEKIT_PUBLIC_URL', 'ws://localhost:7880'),
    // URL interna para hablar con LiveKit desde la API (http://livekit:7880)
    apiUrl: req('LIVEKIT_API_URL', 'http://localhost:7880'),
    apiKey: req('LIVEKIT_API_KEY'),
    apiSecret: req('LIVEKIT_API_SECRET'),
  },

  // Secreto compartido con el teléfono Android que reenvía los SMS de Transfermóvil
  smsSecret: process.env.SMS_SECRET ?? '',

  // Segundos por "minuto" facturado. Solo se cambia en pruebas.
  billingMinuteSec: Number(process.env.BILLING_MINUTE_SEC ?? 60),
  workerTickMs: Number(process.env.WORKER_TICK_MS ?? 5000),
  // Segundos de gracia si alguien se desconecta antes de cerrar la sesión
  disconnectGraceSec: Number(process.env.DISCONNECT_GRACE_SEC ?? 90),
  // Segundos que se espera a que el transmisor empiece antes de cancelar
  startTimeoutSec: Number(process.env.START_TIMEOUT_SEC ?? 180),
  // Un transmisor deja de aparecer en el mapa si no manda su GPS en este tiempo
  presenceStaleSec: Number(process.env.PRESENCE_STALE_SEC ?? 120),
};
