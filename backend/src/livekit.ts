import {
  AccessToken,
  DirectFileOutput,
  EgressClient,
  RoomServiceClient,
  TrackSource,
  WebhookReceiver,
} from 'livekit-server-sdk';
import { config } from './config.js';

export const webhookReceiver = new WebhookReceiver(config.livekit.apiKey, config.livekit.apiSecret);
const roomService = new RoomServiceClient(config.livekit.apiUrl, config.livekit.apiKey, config.livekit.apiSecret);

export const roomNameFor = (sessionId: string) => `s_${sessionId}`;
export const sessionIdFromRoom = (room: string | undefined) =>
  room && room.startsWith('s_') ? room.slice(2) : null;

/**
 * Crea la sala al aceptar el pedido. Así LiveKit puede trabajar con
 * `room.auto_create: false` y nadie puede abrir una sala por su cuenta.
 */
export async function createRoomFor(sessionId: string) {
  try {
    await roomService.createRoom({
      name: roomNameFor(sessionId),
      emptyTimeout: config.startTimeoutSec, // si nadie entra, se cierra sola
      departureTimeout: config.disconnectGraceSec, // margen para reconectar
      maxParticipants: 4, // cliente + transmisor + admin observando (+ grabación más adelante)
    });
    return true;
  } catch (e: any) {
    console.error(`no se pudo crear la sala ${sessionId}:`, e?.message ?? e);
    return false;
  }
}

/**
 * Cierra la sala y saca a todos. Se llama cada vez que una sesión termina,
 * para que el video no siga pasando sin cobrarse.
 */
export async function closeRoom(roomName: string): Promise<boolean> {
  try {
    await roomService.deleteRoom(roomName);
    return true;
  } catch (e: any) {
    // Si la sala ya no existe, está bien: ya está cerrada
    if (e?.status === 404 || e?.code === 'not_found' || /not.?found/i.test(String(e?.message))) return true;
    console.error(`no se pudo cerrar la sala ${roomName}:`, e?.message ?? e);
    return false;
  }
}

/** Nombres de las salas de sesiones abiertas ahora mismo en LiveKit. */
export async function listSessionRooms(): Promise<string[]> {
  const rooms = await roomService.listRooms();
  return rooms.map((r) => r.name).filter((n) => n.startsWith('s_'));
}

/**
 * Token para entrar a la sala de una sesión.
 * - Transmisor: publica cámara y micrófono.
 * - Cliente: solo micrófono (para hablarle al transmisor si quiere) y mensajes de datos.
 */
export async function sessionToken(opts: {
  sessionId: string;
  userId: string;
  name: string;
  role: 'streamer' | 'client';
}) {
  const at = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, {
    identity: opts.userId,
    name: opts.name,
    ttl: '2h',
    metadata: JSON.stringify({ role: opts.role }),
  });
  at.addGrant({
    room: roomNameFor(opts.sessionId),
    roomJoin: true,
    canSubscribe: true,
    canPublish: true,
    canPublishData: true,
    canPublishSources:
      opts.role === 'streamer' ? [TrackSource.CAMERA, TrackSource.MICROPHONE] : [TrackSource.MICROPHONE],
  });
  return at.toJwt();
}

/**
 * Token del admin para mirar una transmisión sin que lo vean:
 * oculto en la sala, sin cámara, sin micrófono y sin mensajes.
 */
export async function observerToken(sessionId: string, adminId: string, name: string) {
  const at = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, {
    identity: `admin:${adminId}`,
    name,
    ttl: '1h',
    metadata: JSON.stringify({ role: 'observer' }),
  });
  at.addGrant({
    room: roomNameFor(sessionId),
    roomJoin: true,
    canSubscribe: true,
    canPublish: false,
    canPublishData: false,
    hidden: true,
  });
  return at.toJwt();
}

/**
 * Niveles de calidad que el CLIENTE puede pedir. El navegador del transmisor
 * recibe el pedido por el canal de datos de LiveKit y ajusta su cámara a esto.
 * Bitrates pensados para datos móviles de ETECSA.
 */
export const QUALITY_PRESETS = {
  audio: { video: false, width: 0, height: 0, fps: 0, maxBitrate: 0, audioBitrate: 24_000 },
  '144p': { video: true, width: 256, height: 144, fps: 12, maxBitrate: 100_000, audioBitrate: 24_000 },
  '240p': { video: true, width: 426, height: 240, fps: 15, maxBitrate: 250_000, audioBitrate: 32_000 },
  '360p': { video: true, width: 640, height: 360, fps: 20, maxBitrate: 500_000, audioBitrate: 32_000 },
  '480p': { video: true, width: 854, height: 480, fps: 24, maxBitrate: 900_000, audioBitrate: 48_000 },
  '720p': { video: true, width: 1280, height: 720, fps: 30, maxBitrate: 1_700_000, audioBitrate: 64_000 },
} as const;
export type QualityLevel = keyof typeof QUALITY_PRESETS | 'auto';
export const QUALITY_LEVELS = ['auto', ...Object.keys(QUALITY_PRESETS)] as QualityLevel[];

/** MB aproximados por minuto en cada nivel (para mostrárselo al transmisor). */
export function mbPerMinute(level: keyof typeof QUALITY_PRESETS) {
  const p = QUALITY_PRESETS[level];
  return Math.round((((p.maxBitrate + p.audioBitrate) * 60) / 8 / 1_000_000) * 10) / 10;
}

// ───── Fase 2: grabación con Egress (sin recodificar, una pista a archivo) ─────
export const recordingEnabled = process.env.RECORDING_ENABLED === 'true';
const egress = recordingEnabled
  ? new EgressClient(config.livekit.apiUrl, config.livekit.apiKey, config.livekit.apiSecret)
  : null;

export async function startTrackRecording(roomName: string, trackSid: string, sessionId: string) {
  if (!egress) return null;
  const output = new DirectFileOutput({ filepath: `/out/${sessionId}/${trackSid}-{time}` });
  const info = await egress.startTrackEgress(roomName, output, trackSid);
  return info.egressId;
}
