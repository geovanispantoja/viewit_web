import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { zoneFor } from './zone';
import { hasNativePedidos, isNative, nativeNotify, startNativeLocation, startNativePedidos, stopNativeLocation, stopNativePedidos } from './native';
import { pushState, type PushState } from './push';
import {
  api,
  ApiError,
  del,
  get,
  getToken,
  put,
  setToken,
  setUnauthorizedHandler,
  type AppConfig,
  type RequestRow,
  type SessionRow,
  type User,
} from './api';

// ───────── Navegación por #/ruta (sirve sin configurar nada en el servidor) ─────────
export function navigate(path: string) {
  if (location.hash !== `#${path}`) location.hash = path;
}
export function useRoute() {
  const read = () => location.hash.replace(/^#/, '') || '/mapa';
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}

// ───────── Avisos entre partes de la app ─────────
export const bus = new EventTarget();
export function emit(name: string, detail?: unknown) {
  bus.dispatchEvent(new CustomEvent(name, { detail }));
}
export function useBus<T = any>(name: string, fn: (detail: T) => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const h = (e: Event) => ref.current((e as CustomEvent).detail);
    bus.addEventListener(name, h);
    return () => bus.removeEventListener(name, h);
  }, [name]);
}

/** Tono corto + vibración para que el transmisor note el pedido aunque no mire. */
export function alertSound() {
  try {
    navigator.vibrate?.([200, 100, 200, 100, 400]);
    const ctx = new AudioContext();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.2);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + t);
      o.stop(ctx.currentTime + t + 0.2);
    });
  } catch {
    /* sin audio */
  }
}

// ───────── Mantener la pantalla encendida (GPS y cámara se apagan si se bloquea) ─────────
let wakeLock: any = null;
export async function keepAwake(on: boolean) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator) {
      wakeLock = await (navigator as any).wakeLock.request('screen');
      wakeLock.addEventListener?.('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* el navegador no lo permite */
  }
}

// ───────── Estado global ─────────
interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}
interface Service {
  on: boolean;
  /** La app está en segundo plano: sin avisos push, se sale del mapa hasta volver */
  paused: boolean;
  /** En segundo plano pero visible, porque tiene avisos push (hasta 10 min) */
  background: boolean;
  audioOnly: boolean;
  lastSent: number | null;
  error: string | null;
  position: { lat: number; lng: number; accuracy: number } | null;
  /** Barrio donde estás, tal como sale en la lista «En servicio» */
  zone: string | null;
}
interface Store {
  user: User | null;
  config: AppConfig | null;
  wallet: { balance_cents: number; held_cents: number };
  ready: boolean;
  online: boolean;
  incoming: RequestRow | null; // pedido que me llegó (transmisor)
  waiting: RequestRow | null; // pedido que hice y espera respuesta (cliente)
  service: Service;
  toasts: Toast[];
  toast: (text: string, kind?: 'info' | 'error') => void;
  login: (token: string) => Promise<void>;
  logout: () => void;
  refreshMe: () => Promise<void>;
  setWaiting: (r: RequestRow | null) => void;
  setIncoming: (r: RequestRow | null) => void;
  startService: (audioOnly: boolean) => void;
  stopService: () => Promise<void>;
  push: PushState;
  setPush: (p: PushState) => void;
}

/**
 * La cuenta atrás no puede usar la hora del teléfono contra la del servidor: muchos teléfonos
 * están adelantados o atrasados. Se convierte "faltan N segundos" (del servidor) a la hora local.
 */
function withDeadline(r: RequestRow | null, fallbackSec = 60): RequestRow | null {
  if (!r) return null;
  if (r.local_deadline) return r;
  const sec = typeof r.expires_in_sec === 'number' ? r.expires_in_sec : fallbackSec;
  return { ...r, local_deadline: Date.now() + sec * 1000 };
}

const Ctx = createContext<Store>(null as any);
export const useStore = () => useContext(Ctx);

const PRESENCE_EVERY_MS = 30_000;

export function StoreProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [wallet, setWallet] = useState({ balance_cents: 0, held_cents: 0 });
  const [ready, setReady] = useState(false);
  const [online, setOnline] = useState(true);
  const [incoming, setIncomingRaw] = useState<RequestRow | null>(null);
  const [waiting, setWaitingRaw] = useState<RequestRow | null>(null);
  const setIncoming = useCallback((r: RequestRow | null) => setIncomingRaw(withDeadline(r)), []);
  const setWaiting = useCallback((r: RequestRow | null) => setWaitingRaw(withDeadline(r)), []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [push, setPush] = useState<PushState>('unsupported');
  const pushRef = useRef(push);
  pushRef.current = push;
  const [service, setService] = useState<Service>({
    on: false,
    paused: false,
    background: false,
    audioOnly: false,
    lastSent: null,
    error: null,
    position: null,
    zone: null,
  });

  const socketRef = useRef<Socket | null>(null);
  const watchRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const posRef = useRef<Service['position']>(null);
  const serviceRef = useRef(service);
  serviceRef.current = service;
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  const incomingRef = useRef(incoming);
  incomingRef.current = incoming;
  const userRef = useRef(user);
  userRef.current = user;

  const toast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 4000);
  }, []);

  const refreshMe = useCallback(async () => {
    const me = await get<User>('/api/me');
    setUser(me);
    setWallet({ balance_cents: me.balance_cents ?? 0, held_cents: me.held_cents ?? 0 });
  }, []);

  // ── GPS del transmisor ──
  const lastSendRef = useRef(0);
  const notifiedRef = useRef<string | null>(null);
  const sendPresence = useCallback(async () => {
    const p = posRef.current;
    const s = serviceRef.current;
    const hidden = document.visibilityState === 'hidden';
    // En el navegador, en segundo plano no se manda nada (ya se avisó al irse).
    // En la app sí: el GPS sigue y cada envío trae el pedido pendiente, si lo hay.
    if (!p || !s.on || (hidden && !isNative)) return;
    lastSendRef.current = Date.now();
    const zone = zoneFor(p.lat, p.lng, (label) => setService((x) => ({ ...x, zone: label })));
    try {
      const r = await put<{ pending_request?: RequestRow | null }>('/api/presence', {
        in_service: true,
        lat: p.lat,
        lng: p.lng,
        accuracy_m: Math.round(p.accuracy),
        audio_only: s.audioOnly,
        ...(zone ? { zone_label: zone } : {}),
        ...(isNative ? { native: true, background: hidden } : {}),
      });
      setService((x) => ({ ...x, lastSent: Date.now(), error: null }));
      const pr = r.pending_request;
      if (pr && notifiedRef.current !== pr.id && !incomingRef.current) {
        notifiedRef.current = pr.id;
        setIncoming(pr);
        if (hidden && !hasNativePedidos) nativeNotify({ title: `${pr.client_name} quiere ver tu zona`, body: `${pr.description}. Abre ViewIT para aceptar.`, urgent: true });
        else alertSound();
      }
    } catch (e: any) {
      setService((x) => ({ ...x, error: e.message }));
    }
  }, []);

  const nativeWatchRef = useRef<string | null>(null);
  const stopWatching = () => {
    if (watchRef.current !== null) navigator.geolocation.clearWatch(watchRef.current);
    if (timerRef.current !== null) clearInterval(timerRef.current);
    watchRef.current = timerRef.current = null;
    if (nativeWatchRef.current) stopNativeLocation(nativeWatchRef.current);
    nativeWatchRef.current = null;
    stopNativePedidos();
  };

  const startService = useCallback(
    (audioOnly: boolean) => {
      if (isNative) {
        // App Android: GPS en segundo plano con notificación fija; se envía cada 15 s
        stopWatching();
        setService((x) => ({ ...x, on: true, paused: false, audioOnly, error: null }));
        startNativeLocation(
          (p) => {
            posRef.current = p;
            setService((x) => ({ ...x, position: p, error: null }));
            if (Date.now() - lastSendRef.current > 15_000) sendPresence();
          },
          (msg) => setService((x) => ({ ...x, error: msg })),
        )
          .then((id) => {
            nativeWatchRef.current = id;
            startNativePedidos(getToken());
          })
          .catch(() => setService((x) => ({ ...x, error: 'No se pudo encender el GPS de la app.' })));
        return;
      }
      if (!('geolocation' in navigator)) {
        toast('Este navegador no da la ubicación. Prueba con Chrome.', 'error');
        return;
      }
      stopWatching();
      setService((x) => ({ ...x, on: true, audioOnly, error: null }));
      let first = true;
      watchRef.current = navigator.geolocation.watchPosition(
        (pos) => {
          posRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
          setService((x) => ({ ...x, position: posRef.current }));
          if (first) {
            first = false;
            sendPresence();
          }
        },
        (err) => {
          const msg =
            err.code === err.PERMISSION_DENIED
              ? 'Sin permiso de ubicación. Actívalo en el candado de la barra de direcciones.'
              : 'No se pudo leer el GPS. Sal a un lugar abierto o activa la ubicación del teléfono.';
          setService((x) => ({ ...x, error: msg }));
        },
        { enableHighAccuracy: true, maximumAge: 15_000, timeout: 30_000 },
      );
      timerRef.current = window.setInterval(sendPresence, PRESENCE_EVERY_MS);
      keepAwake(true);
    },
    [sendPresence, toast],
  );

  const stopService = useCallback(async () => {
    stopWatching();
    setService((x) => ({ ...x, on: false, paused: false, background: false, lastSent: null }));
    keepAwake(false);
    try {
      await del('/api/presence');
    } catch {
      /* si no hay conexión, el servidor lo saca solo a los 2 minutos */
    }
  }, []);

  // ── La app pasa a segundo plano o vuelve ──
  // Chrome deja de dar el GPS y de sonar en una pestaña de fondo. Para no mostrar en el mapa a alguien
  // que no puede responder: con avisos push se queda visible hasta 10 min (le llega la notificación);
  // sin avisos, sale del mapa hasta que vuelva.
  useEffect(() => {
    const onVis = () => {
      const s = serviceRef.current;
      if (!userRef.current) return;
      if (document.visibilityState === 'hidden') {
        if (!s.on) return;
        if (isNative) {
          // La app sigue enviando el GPS; solo se avisa que está fuera de la pantalla
          sendPresence();
          setService((x) => ({ ...x, background: true, paused: false }));
          return;
        }
        const p = posRef.current;
        if (pushRef.current === 'on' && p) {
          api('PUT', '/api/presence', { in_service: true, lat: p.lat, lng: p.lng, accuracy_m: Math.round(p.accuracy), audio_only: s.audioOnly, background: true }, { keepalive: true }).catch(() => {});
          setService((x) => ({ ...x, background: true, paused: false }));
        } else {
          api('DELETE', '/api/presence', undefined, { keepalive: true }).catch(() => {});
          setService((x) => ({ ...x, paused: true, background: false }));
        }
      } else {
        // De vuelta: recuperar pedidos que llegaron mientras tanto y volver al mapa normal
        restoreRef.current?.().catch(() => {});
        if (s.on) {
          setService((x) => ({ ...x, paused: false, background: false }));
          // Volver al mapa enseguida con la última ubicación; después se afina con el GPS
          sendPresence();
          navigator.geolocation?.getCurrentPosition(
            (pos) => {
              posRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
              setService((x) => ({ ...x, position: posRef.current }));
              sendPresence();
            },
            () => {},
            { enableHighAccuracy: true, maximumAge: 30_000, timeout: 20_000 },
          );
          keepAwake(true);
        }
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [sendPresence]);

  // ── Socket ──
  const connectSocket = useCallback(
    (token: string) => {
      socketRef.current?.close();
      const s = io({ auth: { token }, transports: ['websocket', 'polling'] });
      socketRef.current = s;
      s.on('connect', () => setOnline(true));
      s.on('disconnect', () => setOnline(false));

      s.on('request:new', (r: RequestRow) => {
        setIncoming(r);
        notifiedRef.current = r.id;
        if (isNative && document.visibilityState === 'hidden') {
          if (!hasNativePedidos) nativeNotify({ title: `${r.client_name ?? 'Alguien'} quiere ver tu zona`, body: `${r.description}. Abre ViewIT para aceptar.`, urgent: true });
        } else alertSound();
      });
      s.on('request:updated', (r: RequestRow) => {
        if (incomingRef.current?.id === r.id && r.status !== 'pending') {
          setIncoming(null);
          if (r.status === 'expired') toast('El pedido se venció sin respuesta.');
          if (r.status === 'cancelled') toast('El cliente canceló el pedido.');
        }
        if (waitingRef.current?.id === r.id) {
          setWaiting(null);
          if (r.status === 'accepted') navigate(`/sala/${r.id}`);
          if (r.status === 'rejected') toast(r.reject_reason ? `Rechazado: ${r.reject_reason}` : 'El transmisor no pudo aceptar. Prueba con otro.');
          if (r.status === 'expired') toast('El transmisor no respondió a tiempo. Prueba con otro.');
        }
      });
      s.on('session:updated', (x: SessionRow) => emit('session', x));
      s.on('announcement:new', (a: any) => {
        emit('announcement', a);
        if (isNative && document.visibilityState === 'hidden') nativeNotify({ title: a.title, body: a.body });
      });
      s.on('moderation:flag', (f: any) => {
        toast(`Pedido marcado para revisar: ${f.reason}`, 'error');
        emit('flag', f);
      });
      s.on('session:low_balance', (x: any) => emit('low_balance', x));
      s.on('wallet:updated', (w: any) => setWallet({ balance_cents: w.balance_cents, held_cents: w.held_cents }));
      s.on('topup:updated', (t: any) => {
        toast(t.status === 'approved' ? 'Tu recarga ya está en el saldo.' : 'Tu recarga fue rechazada. Mira el motivo en Monedero.', t.status === 'approved' ? 'info' : 'error');
        emit('refresh');
      });
      s.on('withdrawal:updated', (w: any) => {
        toast(w.status === 'paid' ? 'Tu retiro ya se transfirió a la tarjeta.' : 'Tu retiro fue rechazado y el dinero volvió al saldo.');
        emit('refresh');
      });
    },
    [toast],
  );

  // Recuperar lo que estaba en curso (si recargó la página, perdió la conexión o vuelve de otra app)
  const restoreRef = useRef<(() => Promise<void>) | null>(null);
  const restore = useCallback(async () => {
    const a = await get<{ requests: RequestRow[]; sessions: SessionRow[] }>('/api/active');
    const me = userRef.current;
    if (!me) return;
    const live = a.sessions[0];
    if (live && !location.hash.startsWith(`#/sala/${live.id}`)) navigate(`/sala/${live.id}`);
    setWaiting(a.requests.find((r) => r.client_id === me.id) ?? null);
    setIncoming(a.requests.find((r) => r.streamer_id === me.id) ?? null);
  }, []);
  restoreRef.current = restore;

  const logout = useCallback(() => {
    if (serviceRef.current.on) stopService();
    socketRef.current?.close();
    setToken(null);
    setUser(null);
    setIncoming(null);
    setWaiting(null);
    navigate('/mapa');
  }, [stopService]);

  const login = useCallback(
    async (token: string) => {
      setToken(token);
      await refreshMe();
      connectSocket(token);
      await restore();
      pushState().then(setPush).catch(() => {});
    },
    [refreshMe, connectSocket, restore],
  );

  // Arranque
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setToken(null);
      setUser(null);
    });
    (async () => {
      try {
        setConfig(await get<AppConfig>('/api/config'));
      } catch {
        /* se reintenta al volver la conexión */
      }
      const t = getToken();
      if (t) {
        try {
          await login(t);
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) setToken(null);
        }
      }
      setReady(true);
    })();
    const onOnline = () => {
      setOnline(true);
      if (getToken()) restore().catch(() => {});
    };
    const onOffline = () => setOnline(false);
    addEventListener('online', onOnline);
    addEventListener('offline', onOffline);
    return () => {
      removeEventListener('online', onOnline);
      removeEventListener('offline', onOffline);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useBus('refresh', () => {
    if (userRef.current) refreshMe().catch(() => {});
  });

  const value = useMemo<Store>(
    () => ({
      user,
      config,
      wallet,
      ready,
      online,
      incoming,
      waiting,
      service,
      toasts,
      toast,
      login,
      logout,
      refreshMe,
      setWaiting,
      setIncoming,
      startService,
      stopService,
      push,
      setPush,
    }),
    [user, config, wallet, ready, online, incoming, waiting, service, toasts, toast, login, logout, refreshMe, startService, stopService, push],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
