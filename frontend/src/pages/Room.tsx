import {
  ConnectionState,
  createLocalTracks,
  LocalAudioTrack,
  LocalVideoTrack,
  Room as LkRoom,
  RoomEvent,
  Track,
  type RemoteTrack,
} from 'livekit-client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { get, post, type QualityLevel, type SessionRow } from '../api';
import { CATEGORY_LABELS, cup, END_REASONS, mmss, QUALITY_LABELS, REPORT_REASONS } from '../format';
import { keepAwake, navigate, useBus, useStore } from '../store';
import { isNative } from '../native';

interface Detail extends SessionRow {
  my_role: 'client' | 'streamer';
  other_name?: string;
  request: {
    category: string;
    description: string;
    target_lat: number | null;
    target_lng: number | null;
    audio_only: boolean;
  };
  streamer_location?: {
    lat: number;
    lng: number;
    accuracy_m: number | null;
  } | null;
}
interface Chat {
  mine: boolean;
  text: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Niveles del zoom digital (ampliar el video que ya llegó). */
const DIGITAL_STEPS = [1, 1.5, 2, 3, 4];

export default function Room({ id }: { id: string }) {
  const { config, toast, wallet } = useStore();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conn, setConn] = useState<ConnectionState>(ConnectionState.Disconnected);
  const [hasVideo, setHasVideo] = useState(false);
  const [needTap, setNeedTap] = useState(false);
  const [chat, setChat] = useState<Chat[]>([]);
  const [lowBalance, setLowBalance] = useState<number | null>(null);
  const [mb, setMb] = useState(0);
  const [micOn, setMicOn] = useState(false);
  const micActual = () =>
    roleRef.current === 'streamer' ? !!micRef.current && !micRef.current.isMuted : !!lk.current?.localParticipant.isMicrophoneEnabled;
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [now, setNow] = useState(Date.now());
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [panelHidden, setPanelHidden] = useState(false); // solo la cámara a pantalla completa
  const [typing, setTyping] = useState(false); // teclado abierto para el chat
  const [unread, setUnread] = useState<string | null>(null); // último mensaje recibido con el panel oculto
  const panelHiddenRef = useRef(false);
  panelHiddenRef.current = panelHidden;
  const roomEl = useRef<HTMLDivElement>(null);

  // Con el teclado abierto, la sala ocupa solo lo que queda visible (Chrome y la app no siempre la encogen)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => {
      const el = roomEl.current;
      if (!el) return;
      const covered = window.innerHeight - vv.height > 80; // teclado abierto
      el.style.height = covered ? `${vv.height}px` : '';
      el.style.transform = covered && vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
    };
  }, []);

  const lk = useRef<LkRoom | null>(null);
  const videoEl = useRef<HTMLVideoElement>(null);
  const audioEl = useRef<HTMLAudioElement>(null);
  const camRef = useRef<LocalVideoTrack | null>(null);
  const micRef = useRef<LocalAudioTrack | null>(null);
  const qualityRef = useRef<QualityLevel>('auto');
  const facingRef = useRef(facing);
  facingRef.current = facing;
  const roleRef = useRef<Detail['my_role'] | null>(null);
  const chatBox = useRef<HTMLDivElement>(null);

  // Zoom de la cámara del transmisor (si el teléfono lo permite), controlado por los dos
  const [zoomCaps, setZoomCaps] = useState<{
    min: number;
    max: number;
    step: number;
  } | null>(null);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const zoomSendTimer = useRef<number | null>(null);
  // Zoom digital del cliente (pellizcar el video que ya llegó)
  const [dz, setDz] = useState({ s: 1, x: 0, y: 0 });
  const [dzAnim, setDzAnim] = useState(false); // true: el cambio viene de un botón y se anima
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinchStart = useRef<{ d: number; s: number } | null>(null);
  const lastTap = useRef(0);
  const lastWheel = useRef(0);
  const skewRef = useRef(0); // hora del servidor menos hora del teléfono
  const dzCanvas = useRef<HTMLCanvasElement>(null);
  const dzTarget = useRef(dz);
  dzTarget.current = dz;
  const dzAnimRef = useRef(dzAnim);
  dzAnimRef.current = dzAnim;

  // Si el video se pausa solo (Android lo hace al cambiar de cámara o al volver a la app), reanudarlo.
  // Si Android cortó la cámara mientras la app estaba atrás, abrirla otra vez.
  useEffect(() => {
    const v = videoEl.current;
    const onPause = () => {
      if (!document.hidden) setTimeout(() => videoEl.current?.paused && videoEl.current.play().catch(() => {}), 300);
    };
    v?.addEventListener('pause', onPause);
    const onVis = () => {
      if (document.hidden) return;
      const cam = camRef.current;
      if (cam && cam.mediaStreamTrack?.readyState === 'ended' && qualityRef.current !== 'audio')
        restartCam(facingRef.current, preset(qualityRef.current)).catch(() => {});
      else resumePreview();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      v?.removeEventListener('pause', onPause);
      document.removeEventListener('visibilitychange', onVis);
    };
  });

  // Dibuja el zoom digital del cliente en el lienzo (con un paso suave cuando viene de un botón)
  useEffect(() => {
    let raf = 0;
    const cur = { s: 1, x: 0, y: 0 };
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const cv = dzCanvas.current;
      const v = videoEl.current;
      if (!cv || !v) return;
      const t = dzTarget.current;
      if (dzAnimRef.current) {
        cur.s += (t.s - cur.s) * 0.22;
        cur.x += (t.x - cur.x) * 0.22;
        cur.y += (t.y - cur.y) * 0.22;
        if (Math.abs(t.s - cur.s) < 0.005) Object.assign(cur, t);
      } else Object.assign(cur, t);
      const show = cur.s > 1.001 && v.videoWidth > 0;
      cv.style.display = show ? 'block' : 'none';
      if (!show) return;
      const cw = cv.clientWidth;
      const ch = cv.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
        cv.width = Math.round(cw * dpr);
        cv.height = Math.round(ch * dpr);
      }
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      // Igual que object-fit: contain, luego mover y ampliar desde el centro
      const k = Math.min(cw / v.videoWidth, ch / v.videoHeight);
      const dw = v.videoWidth * k;
      const dh = v.videoHeight * k;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cw, ch);
      ctx.translate(cw / 2 + cur.x, ch / 2 + cur.y);
      ctx.scale(cur.s, cur.s);
      ctx.translate(-cw / 2, -ch / 2);
      ctx.drawImage(v, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Mensaje nuevo: bajar el chat hasta el último
  useEffect(() => {
    const el = chatBox.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat]);

  const isStreamer = d?.my_role === 'streamer';
  const audioOnlyReq = !!d?.request.audio_only;

  // ── Cargar la sesión y conectarse ──
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const det = await get<Detail>(`/api/sessions/${id}`);
        if (cancelled) return;
        // El reloj del teléfono puede estar mal: se cuenta con la hora del servidor
        if (typeof (det as any).server_now === 'number') skewRef.current = (det as any).server_now - Date.now();
        setD(det);
        roleRef.current = det.my_role;
        qualityRef.current = det.quality;
        if (det.status === 'ended') return;
        keepAwake(true);
        await connect(det);
      } catch (e: any) {
        if (!cancelled) setError(e.message);
      }
    })();
    const tick = setInterval(() => {
      setNow(Date.now());
      setMicOn(micActual()); // el botón dice siempre lo que de verdad pasa con el micrófono
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(tick);
      keepAwake(false);
      lk.current?.disconnect();
      camRef.current?.stop();
      micRef.current?.stop();
    };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function connect(det: Detail) {
    const t = await post<{ url: string; token: string }>(`/api/sessions/${det.id}/token`);
    const room = new LkRoom({
      adaptiveStream: det.my_role === 'client',
      dynacast: false,
    });
    lk.current = room;

    room.on(RoomEvent.ConnectionStateChanged, setConn);
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => setNeedTap(!room.canPlaybackAudio));
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === Track.Kind.Video && videoEl.current) {
        track.attach(videoEl.current);
        setHasVideo(true);
      }
      if (track.kind === Track.Kind.Audio && audioEl.current) track.attach(audioEl.current);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
      track.detach();
      if (track.kind === Track.Kind.Video) setHasVideo(false);
    });
    room.on(RoomEvent.TrackMuted, (pub) => {
      if (pub.kind === Track.Kind.Video && det.my_role === 'client') setHasVideo(false);
    });
    room.on(RoomEvent.TrackUnmuted, (pub) => {
      if (pub.kind === Track.Kind.Video && det.my_role === 'client') setHasVideo(true);
    });
    room.on(RoomEvent.DataReceived, (payload: Uint8Array) => {
      try {
        const msg = JSON.parse(dec.decode(payload));
        if (msg.t === 'chat' && typeof msg.text === 'string') {
          setChat((c) => [...c.slice(-30), { mine: false, text: msg.text.slice(0, 300) }]);
          if (panelHiddenRef.current) setUnread(msg.text.slice(0, 300));
          navigator.vibrate?.(120);
        }
        if (msg.t === 'quality' && roleRef.current === 'streamer') applyQuality(msg.level);
        // Zoom: el cliente pide, el transmisor aplica y avisa lo que soporta su cámara
        if (roleRef.current === 'streamer') {
          if (msg.t === 'hello') sendZoomCaps();
          if (msg.t === 'zoom' && typeof msg.value === 'number') applyZoom(msg.value);
        } else {
          if (msg.t === 'zoomcaps') {
            setZoomCaps(msg.caps ?? null);
            if (typeof msg.value === 'number') setZoom(msg.value);
          }
          if (msg.t === 'zoomvalue' && typeof msg.value === 'number') setZoom(msg.value);
        }
      } catch {
        /* mensaje raro: se ignora */
      }
    });

    room.on(RoomEvent.ParticipantConnected, () => {
      if (roleRef.current === 'streamer') sendZoomCaps();
    });

    await room.connect(t.url, t.token);
    setNeedTap(!room.canPlaybackAudio);

    if (det.my_role === 'streamer') await startPublishing(det);
    else sendData({ t: 'hello' }); // pide al transmisor qué zoom tiene su cámara
  }

  // ── Transmisor: cámara y micrófono ──
  function preset(level: QualityLevel) {
    const p = config?.quality_presets;
    if (!p) return { width: 640, height: 360, fps: 20, maxBitrate: 600_000 };
    if (level === 'auto' || level === 'audio') return { ...p['360p'], maxBitrate: 800_000 };
    return p[level];
  }

  /** Opciones de la cámara. El permiso de zoom solo en el navegador: en la app de Android no existe. */
  function camOptions(facingMode: string, p: ReturnType<typeof preset>, withZoom = !isNative) {
    return {
      facingMode,
      resolution: { width: p.width, height: p.height, frameRate: p.fps },
      ...(withZoom ? { zoom: true } : {}),
    } as any;
  }

  /**
   * Reabre la cámara (otra calidad u otra cámara) y la cambia en la transmisión sin cortarla.
   * Primero se suelta la cámara actual: en Android no se pueden abrir las dos a la vez.
   * No se usa restartTrack de LiveKit: le pasaba el permiso de zoom donde no va y la cámara quedaba en negro.
   */
  async function restartCam(facingMode: string, p: ReturnType<typeof preset>) {
    const cam = camRef.current;
    if (!cam) return;
    cam.mediaStreamTrack?.stop();
    const base = {
      width: { ideal: p.width },
      height: { ideal: p.height },
      frameRate: { ideal: p.fps },
    };
    const tries: MediaTrackConstraints[] = [
      {
        ...base,
        facingMode: { exact: facingMode },
        ...(isNative ? {} : ({ zoom: true } as any)),
      },
      { ...base, facingMode: { exact: facingMode } },
      { ...base, facingMode },
    ];
    let track: MediaStreamTrack | null = null;
    for (const video of tries) {
      try {
        track = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks()[0];
        break;
      } catch {
        /* probar la siguiente forma */
      }
    }
    if (!track) {
      toast('No se pudo abrir la cámara. Prueba otra vez.', 'error');
      return;
    }
    await cam.replaceTrack(track, true);
    resumePreview();
  }

  /** En Android, al cambiar la cámara el <video> se queda en pausa (icono de play): se reanuda. */
  function resumePreview() {
    const v = videoEl.current;
    const cam = camRef.current;
    if (!v) return;
    if (cam && roleRef.current === 'streamer') cam.attach(v);
    if (v.paused) v.play().catch(() => {});
  }

  async function startPublishing(det: Detail) {
    const room = lk.current!;
    const level = det.quality;
    const p = preset(level);
    const tracks = await createLocalTracks({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: det.request.audio_only ? false : camOptions(facingRef.current, p),
    });
    for (const tr of tracks) {
      if (tr instanceof LocalVideoTrack) {
        camRef.current = tr;
        if (videoEl.current) tr.attach(videoEl.current);
        setHasVideo(true);
        await room.localParticipant.publishTrack(tr, {
          source: Track.Source.Camera,
          simulcast: false, // una sola capa: no gastar datos de más
          videoEncoding: { maxBitrate: p.maxBitrate, maxFramerate: p.fps },
        });
      } else if (tr instanceof LocalAudioTrack) {
        micRef.current = tr;
        setMicOn(true);
        await room.localParticipant.publishTrack(tr, {
          source: Track.Source.Microphone,
          dtx: true,
        });
      }
    }
    if (level === 'audio') await applyQuality('audio');
    sendZoomCaps();
    // Aviso de respaldo por si el webhook de LiveKit tarda
    post(`/api/sessions/${det.id}/live`).catch(() => {});
  }

  async function applyQuality(level: QualityLevel) {
    qualityRef.current = level;
    const cam = camRef.current;
    if (!cam) return;
    try {
      if (level === 'audio') {
        await cam.mute();
        setHasVideo(false);
        return;
      }
      if (cam.isMuted) await cam.unmute();
      setHasVideo(true);
      const p = preset(level);
      await restartCam(facingRef.current, p);
      if (zoomRef.current > 1) {
        // reiniciar la cámara borra el zoom: volver a ponerlo
        const z = zoomRef.current;
        zoomRef.current = 1;
        await applyZoom(z);
      }
      const sender = cam.sender;
      if (sender) {
        const params = sender.getParameters();
        if (params.encodings?.[0]) {
          params.encodings[0].maxBitrate = p.maxBitrate;
          params.encodings[0].maxFramerate = p.fps;
          await sender.setParameters(params);
        }
      }
    } catch (e) {
      console.warn('no se pudo cambiar la calidad', e);
    }
  }

  function sendData(msg: unknown) {
    lk.current?.localParticipant.publishData(enc.encode(JSON.stringify(msg)), { reliable: true }).catch(() => {});
  }

  /** Lo que permite la cámara actual del transmisor (null si no tiene zoom). */
  function readZoomCaps() {
    const mt = camRef.current?.mediaStreamTrack as any;
    const caps = mt?.getCapabilities?.()?.zoom;
    if (!caps || typeof caps.max !== 'number' || caps.max <= (caps.min ?? 1)) return null;
    return { min: caps.min ?? 1, max: caps.max, step: caps.step || 0.1 };
  }

  function sendZoomCaps() {
    const caps = readZoomCaps();
    setZoomCaps(caps);
    sendData({ t: 'zoomcaps', caps, value: zoomRef.current });
  }

  /**
   * Transmisor: acerca o aleja su cámara de verdad.
   * Un solo cambio por salto, y uno detrás de otro: en Android, varios cambios seguidos congelan la cámara.
   * Se conservan la resolución y los cuadros por segundo: applyConstraints reemplaza todo lo pedido,
   * y sin ellos Chrome reabre la cámara con otra resolución y el video se traba.
   */
  const zoomBusy = useRef(false);
  const zoomWanted = useRef<number | null>(null);
  async function applyZoom(v: number) {
    const caps = readZoomCaps();
    if (!caps || !camRef.current) return;
    const target = Math.round(Math.min(caps.max, Math.max(caps.min, v)) * 100) / 100;
    setZoom(target);
    zoomWanted.current = target;
    if (zoomBusy.current) return; // al terminar el cambio en curso se aplica el último pedido
    zoomBusy.current = true;
    try {
      while (zoomWanted.current !== null) {
        const want = zoomWanted.current;
        zoomWanted.current = null;
        if (Math.abs(want - zoomRef.current) < 0.01) continue;
        const mt = camRef.current?.mediaStreamTrack as any;
        if (!mt || mt.readyState !== 'live') break;
        const { advanced: _a, zoom: _z, ...base } = (mt.getConstraints?.() ?? {}) as any;
        try {
          await mt.applyConstraints({ ...base, advanced: [{ zoom: want }] });
          zoomRef.current = want;
          sendData({ t: 'zoomvalue', value: want });
        } catch {
          break; // la cámara no aceptó ese valor
        }
        await new Promise((r) => setTimeout(r, 250)); // dejar que la cámara se asiente
      }
    } finally {
      zoomBusy.current = false;
    }
    // Si la cámara se cayó con el cambio, abrirla otra vez con el mismo zoom
    if (camRef.current?.mediaStreamTrack?.readyState === 'ended') {
      await restartCam(facingRef.current, preset(qualityRef.current)).catch(() => {});
      if (zoomRef.current > 1) {
        const z = zoomRef.current;
        zoomRef.current = 1;
        applyZoom(z);
      }
    }
  }

  /** Niveles de zoom a los que se salta con los botones. */
  const zoomSteps = (() => {
    if (zoomCaps) {
      const list = [1, 1.5, 2, 3, 4, 6, 8, 10].filter((x) => x >= zoomCaps.min && x <= zoomCaps.max);
      if (!list.length || list[0] > zoomCaps.min + 0.05) list.unshift(zoomCaps.min);
      if (zoomCaps.max - list[list.length - 1] > 0.4) list.push(zoomCaps.max);
      return list;
    }
    return DIGITAL_STEPS;
  })();
  const cameraZoom = !!zoomCaps;
  const curZoom = cameraZoom ? zoom : dz.s;

  /** Salta a un nivel: con la cámara del transmisor si la tiene; si no, ampliando el video que llega. */
  function goZoom(level: number) {
    if (cameraZoom) {
      setZoom(level);
      if (isStreamer) return void applyZoom(level);
      if (zoomSendTimer.current) clearTimeout(zoomSendTimer.current);
      zoomSendTimer.current = window.setTimeout(() => sendData({ t: 'zoom', value: level }), 80);
    } else {
      setDzAnim(true);
      setDz((z) => clampDz({ ...z, s: level }));
    }
  }
  function stepZoom(dir: 1 | -1) {
    const list = zoomSteps;
    const next = dir > 0 ? list.find((x) => x > curZoom + 0.05) : [...list].reverse().find((x) => x < curZoom - 0.05);
    if (next !== undefined) goZoom(next);
  }

  // ── Zoom digital del cliente: pellizcar, arrastrar y doble toque para volver ──
  function clampDz(n: { s: number; x: number; y: number }) {
    const el = videoEl.current;
    const s = Math.min(4, Math.max(1, n.s));
    if (!el || s === 1) return { s: 1, x: 0, y: 0 };
    const mx = ((s - 1) * el.clientWidth) / 2;
    const my = ((s - 1) * el.clientHeight) / 2;
    return {
      s,
      x: Math.min(mx, Math.max(-mx, n.x)),
      y: Math.min(my, Math.max(-my, n.y)),
    };
  }
  function onPointerDown(e: React.PointerEvent) {
    if (isStreamer || (e.target as HTMLElement).closest('button')) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDzAnim(false);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchStart.current = { d: Math.hypot(a.x - b.x, a.y - b.y), s: dz.s };
    } else {
      const now = Date.now();
      if (now - lastTap.current < 300) {
        setDzAnim(true);
        setDz({ s: 1, x: 0, y: 0 });
      }
      lastTap.current = now;
    }
  }
  function onPointerMove(e: React.PointerEvent) {
    if (isStreamer || !pointers.current.has(e.pointerId)) return;
    const prev = pointers.current.get(e.pointerId)!;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchStart.current) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      setDz((z) =>
        clampDz({
          ...z,
          s: pinchStart.current!.s * (d / pinchStart.current!.d),
        }),
      );
    } else if (pointers.current.size === 1 && dz.s > 1) {
      setDz((z) =>
        clampDz({
          ...z,
          x: z.x + (e.clientX - prev.x),
          y: z.y + (e.clientY - prev.y),
        }),
      );
    }
  }
  function onPointerUp(e: React.PointerEvent) {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchStart.current = null;
  }
  function onWheel(e: React.WheelEvent) {
    if (isStreamer) return;
    // La rueda salta de nivel en nivel, igual que los botones
    const now = Date.now();
    if (now - lastWheel.current < 250) return;
    lastWheel.current = now;
    stepZoom(e.deltaY < 0 ? 1 : -1);
  }

  async function flipCamera() {
    const next = facing === 'environment' ? 'user' : 'environment';
    setFacing(next);
    facingRef.current = next;
    const p = preset(qualityRef.current);
    await restartCam(next, p);
    zoomRef.current = 1;
    setZoom(1);
    sendZoomCaps(); // la otra cámara puede tener otro zoom (o ninguno)
  }

  // ── Cliente: micrófono para hablarle al transmisor ──
  async function toggleMic() {
    const room = lk.current;
    if (!room) return;
    if (isStreamer) {
      const m = micRef.current;
      if (!m) return;
      if (m.isMuted) await m.unmute();
      else await m.mute();
      setMicOn(!m.isMuted);
      return;
    }
    try {
      await room.localParticipant.setMicrophoneEnabled(!micOn);
      setMicOn(!micOn);
    } catch {
      toast('Sin permiso de micrófono.', 'error');
    }
  }

  async function chooseQuality(level: QualityLevel) {
    if (!d) return;
    qualityRef.current = level;
    setD({ ...d, quality: level });
    sendData({ t: 'quality', level });
    post(`/api/sessions/${d.id}/quality`, { level }).catch(() => {});
  }

  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const input = e.currentTarget.elements.namedItem('msg') as HTMLInputElement;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    setChat((c) => [...c.slice(-30), { mine: true, text }]);
    await lk.current?.localParticipant
      .publishData(enc.encode(JSON.stringify({ t: 'chat', text })), {
        reliable: true,
      })
      .catch(() => {});
  }

  async function end() {
    setConfirmEnd(false);
    try {
      const s = await post<SessionRow>(`/api/sessions/${id}/end`);
      onEnded(s);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  function onEnded(s: SessionRow) {
    lk.current?.disconnect();
    camRef.current?.stop();
    micRef.current?.stop();
    keepAwake(false);
    setD((x) => (x ? { ...x, ...s } : x));
  }

  // ── Avisos del servidor ──
  useBus<SessionRow>('session', (s) => {
    if (s.id !== id) return;
    if (s.status === 'ended') onEnded(s);
    else {
      setD((x) => (x ? { ...x, ...s } : x));
      if (roleRef.current === 'streamer' && s.quality !== qualityRef.current) applyQuality(s.quality);
    }
  });
  useBus<{ session_id: string; minutes_left: number }>('low_balance', (x) => {
    if (x.session_id === id) setLowBalance(x.minutes_left);
  });

  // ── Datos gastados (lo que el teléfono ha enviado o recibido por el video) ──
  useEffect(() => {
    const t = setInterval(async () => {
      const room = lk.current;
      if (!room || room.state !== ConnectionState.Connected) return;
      let bytes = 0;
      const tracks: (Track | undefined)[] = [];
      room.localParticipant.trackPublications.forEach((p) => tracks.push(p.track));
      room.remoteParticipants.forEach((rp) => rp.trackPublications.forEach((p) => tracks.push(p.track)));
      for (const tr of tracks) {
        const rep = await (tr as any)?.getRTCStatsReport?.();
        rep?.forEach((s: any) => {
          if (s.type === 'outbound-rtp') bytes += s.bytesSent ?? 0;
          if (s.type === 'inbound-rtp') bytes += s.bytesReceived ?? 0;
        });
      }
      setMb(bytes / 1_000_000);
    }, 3000);
    return () => clearInterval(t);
  }, []);

  // ───────────── Pantallas ─────────────
  if (error)
    return (
      <div className="center-page">
        <p className="error">{error}</p>
        <button className="btn" onClick={() => navigate('/mapa')}>
          Volver al mapa
        </button>
      </div>
    );
  if (!d) return <div className="center-page muted">Abriendo la transmisión…</div>;
  if (d.status === 'ended') return <Summary d={d} />;

  const liveSec = d.live_at ? Math.max(0, (now + skewRef.current - new Date(d.live_at).getTime()) / 1000) : 0;
  const net = Math.floor(d.charged_cents * (1 - d.fee_bps / 10000));
  const levels = (config?.quality_levels ?? ['auto', 'audio', '240p', '360p', '480p']).filter((l) => !audioOnlyReq || l === 'audio');
  const curPreset = d.quality !== 'auto' ? config?.quality_presets[d.quality] : undefined;

  return (
    <div ref={roomEl} className={`room ${panelHidden ? 'panel-hidden' : ''} ${typing ? 'typing' : ''}`}>
      <div
        className={`stage ${isStreamer ? '' : 'zoomable'}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
      >
        <video ref={videoEl} autoPlay playsInline muted={isStreamer} className={isStreamer && facing === 'user' ? 'mirror' : ''} />
        {/* Zoom digital: se dibuja el video ampliado en un lienzo. En la app de Android,
            ampliar el <video> con CSS deja la pantalla en blanco. */}
        {!isStreamer && <canvas ref={dzCanvas} className="dz-canvas" aria-hidden="true" />}
        {!isStreamer && dz.s > 1 && (
          <button
            className="dz-reset"
            onClick={() => {
              setDzAnim(true);
              setDz({ s: 1, x: 0, y: 0 });
            }}
          >
            Ampliado ×{dz.s.toFixed(1).replace('.', ',')}. Volver
          </button>
        )}
        <audio ref={audioEl} autoPlay />
        {!hasVideo && (
          <div className="stage-empty">
            {audioOnlyReq || d.quality === 'audio'
              ? 'Solo audio'
              : d.status === 'waiting'
                ? isStreamer
                  ? 'Encendiendo la cámara…'
                  : `Esperando a que ${d.other_name ?? 'el transmisor'} encienda la cámara`
                : 'Video en pausa'}
          </div>
        )}

        <div className="meter" aria-live="off">
          <span className={`meter-dot ${d.status === 'live' ? 'on' : ''}`} />
          <span className="meter-time">{d.status === 'live' ? mmss(liveSec) : 'Conectando'}</span>
          <span className="meter-money">{isStreamer ? `+${cup(net)}` : cup(d.charged_cents)}</span>
        </div>
        {conn === ConnectionState.Reconnecting && <div className="stage-banner">Señal débil, reconectando…</div>}
        {lowBalance !== null && !isStreamer && (
          <div className="stage-banner warn">
            Te queda saldo para {lowBalance} min. <button onClick={() => navigate('/monedero')}>Recargar</button>
          </div>
        )}
        {needTap && (
          <button className="tap-audio" onClick={() => lk.current?.startAudio().then(() => setNeedTap(false))}>
            Toca para oír el sonido
          </button>
        )}
      </div>

      {panelHidden && (
        <div className="panel-peek">
          {unread && (
            <button
              className="peek-msg"
              onClick={() => {
                setPanelHidden(false);
                setUnread(null);
              }}
            >
              {unread}
            </button>
          )}
          <button
            className="btn peek-btn"
            onClick={() => {
              setPanelHidden(false);
              setUnread(null);
            }}
            aria-expanded="false"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path fill="currentColor" d="M7 14l5-5 5 5z" />
            </svg>
            Mostrar controles{unread ? ' y chat' : ''}
          </button>
        </div>
      )}

      <div className="room-panel" hidden={panelHidden}>
        <button
          type="button"
          className="panel-handle"
          onClick={() => setPanelHidden(true)}
          aria-expanded="true"
          aria-label="Ocultar controles y ver solo la cámara"
        >
          <span />
        </button>
        <div className="room-scroll">
          <div className="room-who">
            <strong>{isStreamer ? `Transmites para ${d.other_name}` : d.other_name}</strong>
            <span className="muted">
              {CATEGORY_LABELS[d.request.category]}. {cup(d.price_per_min_cents)}/min
            </span>
          </div>
          <p className="room-ask">{d.request.description}</p>

          {isStreamer ? (
            <>
              <p className="muted small">
                El cliente pidió: <strong>{QUALITY_LABELS[d.quality]}</strong>. Gastado: {mb.toFixed(1).replace('.', ',')} MB
                {curPreset && ` (unos ${String(curPreset.mb_per_min).replace('.', ',')} MB/min)`}
              </p>
              {d.request.target_lat != null && (
                <a
                  className="link small"
                  target="_blank"
                  rel="noreferrer"
                  href={`https://www.openstreetmap.org/?mlat=${d.request.target_lat}&mlon=${d.request.target_lng}#map=17/${d.request.target_lat}/${d.request.target_lng}`}
                >
                  Ver en el mapa el punto que pide
                </a>
              )}
            </>
          ) : (
            <>
              <div className="chips" role="radiogroup" aria-label="Calidad del video">
                {levels.map((l) => (
                  <button
                    key={l}
                    role="radio"
                    aria-checked={d.quality === l}
                    className={d.quality === l ? 'on' : ''}
                    onClick={() => chooseQuality(l)}
                  >
                    {QUALITY_LABELS[l]}
                  </button>
                ))}
              </div>
              <p className="muted small">
                Si el video se traba, baja la calidad. Datos usados: {mb.toFixed(1).replace('.', ',')} MB. Saldo:{' '}
                {cup(wallet.balance_cents + wallet.held_cents)}
              </p>
            </>
          )}

          {hasVideo && (cameraZoom || !isStreamer) && (
            <div className="zoom-steps" role="group" aria-label="Zoom">
              <span className="zoom-steps-label">
                {cameraZoom
                  ? isStreamer
                    ? 'Zoom de tu cámara'
                    : `Zoom de la cámara de ${d.other_name ?? 'el transmisor'}`
                  : 'Ampliar el video'}
              </span>
              <div className="zoom-steps-row">
                <button
                  type="button"
                  className="zoom-btn"
                  onClick={() => stepZoom(-1)}
                  disabled={curZoom <= zoomSteps[0] + 0.05}
                  aria-label="Alejar"
                >
                  −
                </button>
                {zoomSteps.map((x) => (
                  <button
                    type="button"
                    key={x}
                    className={`zoom-lvl ${Math.abs(curZoom - x) < 0.05 ? 'on' : ''}`}
                    onClick={() => goZoom(x)}
                    aria-pressed={Math.abs(curZoom - x) < 0.05}
                  >
                    ×{String(Math.round(x * 10) / 10).replace('.', ',')}
                  </button>
                ))}
                <button
                  type="button"
                  className="zoom-btn"
                  onClick={() => stepZoom(1)}
                  disabled={curZoom >= zoomSteps[zoomSteps.length - 1] - 0.05}
                  aria-label="Acercar"
                >
                  +
                </button>
              </div>
              {!cameraZoom && (
                <small className="muted">Su cámara no tiene zoom: se amplía el video que ya llega. También puedes pellizcarlo.</small>
              )}
            </div>
          )}

          <div className="chat" aria-live="polite" ref={chatBox}>
            {chat.length === 0 && (
              <div className="chat-empty">
                {isStreamer ? 'Aquí verás lo que te escriba el cliente.' : 'Escríbele para guiarlo: hacia dónde caminar, qué enfocar.'}
              </div>
            )}
            {chat.map((m, i) => (
              <p key={i} className={m.mine ? 'mine' : ''}>
                {m.text}
              </p>
            ))}
          </div>
        </div>
        <div className="room-bottom">
          <form className="chat-form" onSubmit={send}>
            <input
              onFocus={() => setTyping(true)}
              onBlur={(e) => {
                const el = e.currentTarget;
                setTimeout(() => setTyping(document.activeElement === el), 150);
              }}
              name="msg"
              maxLength={300}
              placeholder={isStreamer ? 'Escríbele al cliente' : 'Ej.: camina hacia la esquina'}
              aria-label="Mensaje"
              autoComplete="off"
            />
            <button className="btn">Enviar</button>
          </form>

          <div className="row room-actions">
            <button className={`btn ${micOn ? '' : 'btn-ghost'}`} onClick={toggleMic} aria-pressed={micOn}>
              {micOn ? 'Silenciar' : 'Hablar'}
            </button>
            {isStreamer && !audioOnlyReq && (
              <button className="btn btn-ghost" onClick={flipCamera}>
                Cambiar cámara
              </button>
            )}
            <button className="btn btn-danger grow" onClick={() => setConfirmEnd(true)}>
              Terminar
            </button>
          </div>
        </div>
      </div>

      {confirmEnd && (
        <div className="modal-back">
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="end-title">
            <h2 id="end-title">¿Terminar la transmisión?</h2>
            <p className="muted">
              {isStreamer
                ? `Llevas ${d.minutes_charged} min cobrados.`
                : `Llevas ${d.minutes_charged} min (${cup(d.charged_cents)}). Lo retenido que sobre vuelve a tu saldo.`}
            </p>
            <div className="row">
              <button className="btn btn-ghost grow" onClick={() => setConfirmEnd(false)}>
                Seguir
              </button>
              <button className="btn btn-danger grow" onClick={end}>
                Terminar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ───────────── Al terminar: resumen, valoración y reporte ─────────────
function Summary({ d }: { d: Detail }) {
  const { toast } = useStore();
  const isStreamer = d.my_role === 'streamer';
  const [stars, setStars] = useState(0);
  const [comment, setComment] = useState('');
  const [rated, setRated] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reason, setReason] = useState('fuera_de_categoria');
  const [details, setDetails] = useState('');
  const net = Math.floor(d.charged_cents * (1 - d.fee_bps / 10000));

  async function rate() {
    try {
      await post(`/api/sessions/${d.id}/rating`, {
        stars,
        comment: comment || undefined,
      });
      setRated(true);
    } catch (e: any) {
      if (e.code === 'ya_valoraste') setRated(true);
      else toast(e.message, 'error');
    }
  }
  async function report(e: FormEvent) {
    e.preventDefault();
    try {
      await post('/api/reports', {
        reported_id: isStreamer ? d.client_id : d.streamer_id,
        session_id: d.id,
        reason,
        details: details || undefined,
      });
      setReporting(false);
      toast('Reporte enviado. El administrador lo va a revisar.');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  return (
    <div className="summary">
      <h1>Transmisión terminada</h1>
      <p className="muted">{END_REASONS[d.end_reason ?? ''] ?? 'Terminó la transmisión'}</p>
      <dl className="figures">
        <div>
          <dt>Minutos</dt>
          <dd>{d.minutes_charged}</dd>
        </div>
        <div>
          <dt>{isStreamer ? 'Ganaste' : 'Pagaste'}</dt>
          <dd>{cup(isStreamer ? net : d.charged_cents)}</dd>
        </div>
      </dl>

      {!rated ? (
        <div className="card stack">
          <p>¿Cómo fue con {d.other_name}?</p>
          <div className="stars" role="radiogroup" aria-label="Valoración">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                role="radio"
                aria-checked={stars === n}
                aria-label={`${n} de 5`}
                className={n <= stars ? 'on' : ''}
                onClick={() => setStars(n)}
              >
                ★
              </button>
            ))}
          </div>
          <input
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            maxLength={300}
            placeholder="Comentario (opcional)"
            aria-label="Comentario"
          />
          <button className="btn btn-primary" disabled={!stars} onClick={rate}>
            Enviar valoración
          </button>
        </div>
      ) : (
        <p className="ok">Gracias por valorar.</p>
      )}

      {reporting ? (
        <form className="card stack" onSubmit={report}>
          <label>
            ¿Qué pasó?
            <select value={reason} onChange={(e) => setReason(e.target.value)}>
              {Object.entries(REPORT_REASONS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <textarea
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            rows={3}
            maxLength={1000}
            placeholder="Cuéntalo en pocas palabras"
          />
          <div className="row">
            <button type="button" className="btn btn-ghost grow" onClick={() => setReporting(false)}>
              Cancelar
            </button>
            <button className="btn btn-danger grow">Enviar reporte</button>
          </div>
        </form>
      ) : (
        <button className="btn btn-ghost" onClick={() => setReporting(true)}>
          Reportar un problema
        </button>
      )}

      <button className="btn btn-primary btn-block" onClick={() => navigate(isStreamer ? '/transmitir' : '/mapa')}>
        {isStreamer ? 'Volver a transmitir' : 'Volver al mapa'}
      </button>
    </div>
  );
}
