import { Room as LkRoom, RoomEvent, Track, type RemoteTrack } from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { post } from '../api';
import { CATEGORY_LABELS, cup } from '../format';
import { useStore } from '../store';

export interface LiveRow {
  id: string;
  status: string;
  live_at: string | null;
  minutes_charged: number;
  charged_cents: number;
  client_id: string;
  streamer_id: string;
  client_name: string;
  streamer_name: string;
  category: string;
  description: string;
  audio_only: boolean;
  flagged: boolean;
  flag_reason: string | null;
}

/**
 * El admin mira una transmisión sin que lo vean: entra oculto, sin cámara ni micrófono.
 * Desde aquí puede cortarla y bloquear a cualquiera de los dos.
 */
export default function Observer({ s, onClose }: { s: LiveRow; onClose: () => void }) {
  const { toast } = useStore();
  const videoEl = useRef<HTMLVideoElement>(null);
  const audioEl = useRef<HTMLAudioElement>(null);
  const room = useRef<LkRoom | null>(null);
  const [state, setState] = useState<'connecting' | 'watching' | 'no-video' | 'error'>('connecting');
  const [muted, setMuted] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const t = await post<{ url: string; token: string }>(`/api/admin/sessions/${s.id}/watch`);
        const r = new LkRoom({ adaptiveStream: true });
        room.current = r;
        r.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
          if (track.kind === Track.Kind.Video && videoEl.current) {
            track.attach(videoEl.current);
            setState('watching');
          }
          if (track.kind === Track.Kind.Audio && audioEl.current) track.attach(audioEl.current);
        });
        r.on(RoomEvent.Disconnected, () => alive && setState('error'));
        await r.connect(t.url, t.token);
        if (alive) setState((x) => (x === 'connecting' ? 'no-video' : x));
      } catch (e: any) {
        if (alive) {
          setState('error');
          toast(e.message ?? 'No se pudo entrar a la transmisión', 'error');
        }
      }
    })();
    return () => {
      alive = false;
      room.current?.disconnect();
    };
  }, [s.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function endIt() {
    if (!confirm('¿Cortar esta transmisión ahora? Al cliente se le cobra solo lo ya transmitido.')) return;
    try {
      await post(`/api/admin/sessions/${s.id}/end`);
      toast('Transmisión cortada.');
      onClose();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }
  async function ban(userId: string, name: string) {
    const reason = prompt(`¿Por qué bloqueas a ${name}? Se corta la transmisión y su saldo queda retenido.`);
    if (reason === null) return;
    try {
      await post(`/api/admin/users/${userId}/ban`, { banned: true, reason: reason || 'Mal uso' });
      toast(`${name} quedó bloqueado.`);
      onClose();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  return (
    <div className="modal-back observer-back">
      <div className="observer" role="dialog" aria-modal="true" aria-labelledby="obs-title">
        <div className="observer-stage">
          <video ref={videoEl} autoPlay playsInline muted />
          <audio ref={audioEl} autoPlay muted={muted} />
          {state !== 'watching' && (
            <div className="stage-empty">
              {state === 'connecting'
                ? 'Entrando sin que te vean…'
                : state === 'no-video'
                  ? s.audio_only
                    ? 'Es solo audio. Activa el sonido para escuchar.'
                    : 'Todavía no hay video.'
                  : 'Se cerró la transmisión.'}
            </div>
          )}
          <span className="observer-tag">Mirando oculto</span>
        </div>
        <div className="observer-panel">
          <h2 id="obs-title">
            {s.streamer_name} transmite para {s.client_name}
          </h2>
          <p className="muted">
            {CATEGORY_LABELS[s.category] ?? s.category}. {s.minutes_charged} min, {cup(s.charged_cents)}
          </p>
          <blockquote>{s.description}</blockquote>
          {s.flagged && <p className="reminder small">Marcado: {s.flag_reason}</p>}
          <div className="row wrap">
            <button className="btn grow" onClick={() => setMuted(!muted)}>
              {muted ? 'Activar sonido' : 'Silenciar'}
            </button>
            <button className="btn btn-danger grow" onClick={endIt}>
              Cortar transmisión
            </button>
          </div>
          <div className="row wrap">
            <button className="btn btn-ghost grow" onClick={() => ban(s.streamer_id, s.streamer_name)}>
              Bloquear transmisor
            </button>
            <button className="btn btn-ghost grow" onClick={() => ban(s.client_id, s.client_name)}>
              Bloquear cliente
            </button>
          </div>
          <button className="btn btn-ghost btn-block" onClick={onClose}>
            Salir
          </button>
        </div>
      </div>
    </div>
  );
}
