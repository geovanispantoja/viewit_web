// Cliente de la API de ViewIT. El token se guarda en el teléfono.

const TOKEN_KEY = 'viewit_token';

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
export function setToken(t: string | null) {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* sin almacenamiento: la sesión dura lo que dure la pestaña */
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T = any>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<T> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      keepalive: opts.keepalive, // termina de enviarse aunque la pestaña pase a segundo plano
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'sin_conexion', 'No hay conexión. Revisa tus datos o el wifi y vuelve a probar.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && token) onUnauthorized();
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Algo falló, inténtalo de nuevo');
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const put = <T = any>(p: string, b: unknown) => api<T>('PUT', p, b);
export const del = <T = any>(p: string) => api<T>('DELETE', p);

// ───── Tipos que devuelve la API ─────
export interface User {
  id: string;
  phone: string;
  display_name: string;
  role: 'user' | 'admin';
  rules_version_accepted?: number;
  streamer?: StreamerProfile | null;
  presence?: { in_service: boolean; audio_only: boolean } | null;
  balance_cents?: number;
  held_cents?: number;
}
export interface StreamerProfile {
  price_per_min_cents: number;
  card_cup: string | null;
  card_holder: string | null;
  bio: string | null;
  show_exact: boolean;
  rating_sum: number;
  rating_count: number;
  offer_title: string | null;
  offer_category: string | null;
  listed: boolean;
}
export interface NearStreamer {
  user_id: string;
  display_name: string;
  exact: boolean;
  approx_lat: number;
  approx_lng: number;
  distance_km: number;
  price_per_min_cents: number;
  audio_only: boolean;
  in_background?: boolean;
  rating: number | null;
  rating_count: number;
  bio: string | null;
}
/** Un transmisor en la lista «En servicio»: solo zona y distancia redondeada, nunca el punto exacto. */
export interface ListedStreamer extends Omit<NearStreamer, 'distance_km'> {
  distance_km: number | null;
  offer_title: string;
  offer_category: string | null;
  zone_label: string | null;
  busy: boolean;
}
export interface RequestRow {
  id: string;
  client_id: string;
  streamer_id: string;
  category: string;
  description: string;
  target_lat: number | null;
  target_lng: number | null;
  audio_only: boolean;
  price_per_min_cents: number;
  hold_cents: number;
  status: 'pending' | 'accepted' | 'rejected' | 'expired' | 'cancelled';
  reject_reason?: string | null;
  expires_at: string;
  expires_in_sec?: number; // segundos que faltan, según el reloj del servidor
  local_deadline?: number; // ese mismo momento, pasado al reloj de este teléfono
  client_name?: string;
  streamer_name?: string;
}
export interface SessionRow {
  id: string;
  client_id: string;
  streamer_id: string;
  room_name: string;
  price_per_min_cents: number;
  fee_bps: number;
  status: 'waiting' | 'live' | 'ended';
  quality: QualityLevel;
  minutes_charged: number;
  charged_cents: number;
  end_reason: string | null;
  created_at: string;
  live_at: string | null;
  ended_at: string | null;
}
export type QualityLevel = 'auto' | 'audio' | '144p' | '240p' | '360p' | '480p' | '720p';
export interface QualityPreset {
  video: boolean;
  width: number;
  height: number;
  fps: number;
  maxBitrate: number;
  audioBitrate: number;
  mb_per_min: number;
}
export interface PaymentInfo {
  transfermovil_card: string;
  transfermovil_phone: string;
  enzona_card: string;
  zelle_email: string;
  zelle_name: string;
  notes: string;
}
export interface AppConfig {
  categories: string[];
  quality_levels: QualityLevel[];
  quality_presets: Record<Exclude<QualityLevel, 'auto'>, QualityPreset>;
  livekit_url: string;
  hold_minutes: number;
  request_ttl_sec: number;
  usd_cup_rate: number;
  min_price_cents: number;
  max_price_cents: number;
  min_withdraw_cents: number;
  payment_info: PaymentInfo;
  fee_bps: number;
  rules_version: number;
}
