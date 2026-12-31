import L from 'leaflet';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { get, post, type NearStreamer, type RequestRow } from '../api';
import { CATEGORY_LABELS, cup } from '../format';
import { navigate, useStore } from '../store';

const HAVANA: [number, number] = [23.1136, -82.3666];
const LAST_VIEW_KEY = 'viewit_last_view';

function lastView(): { center: [number, number]; zoom: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_VIEW_KEY) ?? '');
    if (Array.isArray(v.center) && typeof v.zoom === 'number') return v;
  } catch {
    /* primera vez */
  }
  return null;
}

export default function MapPage() {
  const { user } = useStore();
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const [streamers, setStreamers] = useState<NearStreamer[]>([]);
  const [selected, setSelected] = useState<NearStreamer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Crear el mapa una sola vez
  useEffect(() => {
    if (!box.current || map.current) return;
    const saved = lastView();
    const v = saved ?? { center: HAVANA, zoom: 14 };
    const m = L.map(box.current, { zoomControl: false, attributionControl: true }).setView(v.center, v.zoom);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap',
    }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    map.current = m;

    let t: number | undefined;
    const reload = () => {
      clearTimeout(t);
      t = window.setTimeout(load, 400);
    };
    m.on('moveend', reload);
    load();
    // La primera vez, el mapa empieza donde está la persona
    if (!saved)
      navigator.geolocation?.getCurrentPosition(
        (p) => m.setView([p.coords.latitude, p.coords.longitude], 15),
        () => {},
        { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
      );
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  async function load() {
    const m = map.current;
    if (!m) return;
    const c = m.getCenter();
    try {
      localStorage.setItem(LAST_VIEW_KEY, JSON.stringify({ center: [c.lat, c.lng], zoom: m.getZoom() }));
    } catch {
      /* sin almacenamiento */
    }
    const radius = Math.min(50, Math.max(0.5, c.distanceTo(m.getBounds().getNorthEast()) / 1000));
    setLoading(true);
    try {
      const list = await get<NearStreamer[]>(
        `/api/streamers/near?lat=${c.lat.toFixed(5)}&lng=${c.lng.toFixed(5)}&radius_km=${radius.toFixed(1)}`,
      );
      setStreamers(list);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  // Pintar los marcadores
  useEffect(() => {
    const g = layer.current;
    if (!g) return;
    g.clearLayers();
    for (const s of streamers) {
      const icon = L.divIcon({
        className: '',
        html: `<button class="eye-marker ${selected?.user_id === s.user_id ? 'on' : ''} ${s.in_background ? 'away' : ''}" aria-label="${s.display_name}, ${cup(s.price_per_min_cents)} por minuto"><span class="eye-dot"></span>${cup(s.price_per_min_cents).replace(' CUP', '')}</button>`,
        iconSize: [64, 34],
        iconAnchor: [32, 17],
      });
      L.marker([s.approx_lat, s.approx_lng], { icon, keyboard: true })
        .on('click', () => setSelected(s))
        .addTo(g);
    }
  }, [streamers, selected]);

  function locateMe() {
    navigator.geolocation?.getCurrentPosition(
      (p) => map.current?.setView([p.coords.latitude, p.coords.longitude], 15),
      () => setError('No se pudo leer tu ubicación. Busca el lugar por su nombre.'),
      { enableHighAccuracy: false, timeout: 15_000 },
    );
  }

  return (
    <div className="map-page">
      <div ref={box} className="map" />
      <div className="crosshair" aria-hidden="true" />
      <PlaceSearch onPick={(lat, lng) => map.current?.setView([lat, lng], 16)} />
      <button className="fab fab-locate" onClick={locateMe} aria-label="Ir a mi ubicación" hidden={!!selected}>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <path fill="currentColor" d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm9 3h-2.1A7 7 0 0 0 13 5.1V3h-2v2.1A7 7 0 0 0 5.1 11H3v2h2.1a7 7 0 0 0 5.9 5.9V21h2v-2.1a7 7 0 0 0 5.9-5.9H21v-2zm-9 6a5 5 0 1 1 0-10 5 5 0 0 1 0 10z" />
        </svg>
      </button>

      <div className="map-status" role="status" hidden={!!selected}>
        {error
          ? error
          : loading
            ? 'Buscando quién está cerca…'
            : streamers.length
              ? `${streamers.length} ${streamers.length === 1 ? 'persona puede' : 'personas pueden'} mostrarte esta zona`
              : 'Nadie en servicio en esta zona ahora. Mueve el mapa o vuelve en un rato.'}
      </div>

      {selected && (
        <RequestSheet
          streamer={selected}
          target={map.current?.getCenter()}
          onClose={() => setSelected(null)}
          isMe={selected.user_id === user?.id}
        />
      )}
    </div>
  );
}

function PlaceSearch({ onPick }: { onPick: (lat: number, lng: number) => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<{ display_name: string; lat: string; lon: string }[]>([]);
  const [busy, setBusy] = useState(false);

  async function search(e: FormEvent) {
    e.preventDefault();
    if (q.trim().length < 3) return;
    setBusy(true);
    try {
      const r = await fetch(
        `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=cu&accept-language=es&q=${encodeURIComponent(q)}`,
      );
      setResults(await r.json());
    } catch {
      setResults([]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="search" onSubmit={search} role="search">
      <input
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          if (!e.target.value) setResults([]);
        }}
        placeholder="¿Qué lugar quieres ver? Ej.: Parque Central"
        aria-label="Buscar un lugar"
        enterKeyHint="search"
      />
      <button className="btn btn-primary" disabled={busy}>
        {busy ? '…' : 'Buscar'}
      </button>
      {results.length > 0 && (
        <ul className="search-results">
          {results.map((r) => (
            <li key={r.lat + r.lon}>
              <button
                type="button"
                onClick={() => {
                  onPick(Number(r.lat), Number(r.lon));
                  setResults([]);
                }}
              >
                {r.display_name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}

function RequestSheet({
  streamer,
  target,
  onClose,
  isMe,
}: {
  streamer: NearStreamer;
  target?: L.LatLng;
  onClose: () => void;
  isMe: boolean;
}) {
  const { config, wallet, setWaiting } = useStore();
  const [category, setCategory] = useState('cola_tienda');
  const [description, setDescription] = useState('');
  const [audioOnly, setAudioOnly] = useState(streamer.audio_only);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const holdMin = config?.hold_minutes ?? 5;
  const hold = streamer.price_per_min_cents * holdMin;
  const enough = wallet.balance_cents >= hold;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<RequestRow>('/api/requests', {
        streamer_id: streamer.user_id,
        category,
        description,
        audio_only: audioOnly,
        target_lat: target?.lat,
        target_lng: target?.lng,
      });
      setWaiting({ ...r, streamer_name: streamer.display_name });
      onClose();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div className="sheet-head">
        <div>
          <h2 id="sheet-title">{streamer.display_name}</h2>
          <p className="muted">
            {streamer.exact ? 'A' : 'A unos'} {String(streamer.distance_km).replace('.', ',')} km del centro del mapa
            {streamer.rating ? ` · ${String(streamer.rating).replace('.', ',')} de 5 (${streamer.rating_count})` : ' · Sin valoraciones todavía'}
          </p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Cerrar">
          ✕
        </button>
      </div>
      {streamer.bio && <p className="bio">{streamer.bio}</p>}
      {streamer.in_background && (
        <p className="note">Ahora está fuera de la app. Le llega un aviso y puede tardar unos segundos más en responder.</p>
      )}
      <p className="price">
        <strong>{cup(streamer.price_per_min_cents)}</strong> por minuto{streamer.audio_only && ' · solo audio'}
      </p>

      {isMe ? (
        <p className="muted">Eres tú. Así te ven los clientes en el mapa.</p>
      ) : (
        <form onSubmit={submit} className="stack">
          <label>
            ¿Para qué es?
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              {(config?.categories ?? Object.keys(CATEGORY_LABELS)).map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_LABELS[c] ?? c}
                </option>
              ))}
            </select>
          </label>
          <label>
            ¿Qué quieres ver?
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              required
              minLength={10}
              maxLength={500}
              rows={3}
              placeholder="Ej.: la cola del mercado de 19 y B, cuánta gente hay y si ya sacaron el pollo"
            />
          </label>
          <p className="fine">El punto que quieres ver es el centro del mapa (la cruz). Muévelo antes de pedir si hace falta.</p>
          {!streamer.audio_only && (
            <label className="check">
              <input type="checkbox" checked={audioOnly} onChange={(e) => setAudioOnly(e.target.checked)} />
              Solo audio (gasta mucho menos datos)
            </label>
          )}
          <p className="fine">
            Al pedir se retienen {cup(hold)} ({holdMin} min). Pagas solo los minutos que transmita; lo demás vuelve a tu saldo.
          </p>
          {error && <p className="error" role="alert">{error}</p>}
          {enough ? (
            <button className="btn btn-primary btn-block" disabled={busy}>
              {busy ? 'Enviando…' : `Pedir ${audioOnly ? 'audio' : 'video'} en vivo`}
            </button>
          ) : (
            <button type="button" className="btn btn-block" onClick={() => navigate('/monedero')}>
              Te faltan {cup(hold - wallet.balance_cents)}. Recargar saldo
            </button>
          )}
        </form>
      )}
    </div>
  );
}
