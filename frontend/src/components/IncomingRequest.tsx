import { useState } from 'react';
import { post } from '../api';
import { CATEGORY_LABELS, cup } from '../format';
import { navigate, useStore } from '../store';
import { Ring, useSecondsLeft } from './Countdown';
import { REMINDER } from '../rules';

const REJECT_REASONS = ['Estoy lejos de ese punto', 'Ahora no puedo', 'No es un uso permitido'];

/** Pedido que le llega al transmisor. Aparece encima de cualquier pantalla. */
export default function IncomingRequest() {
  const { incoming, setIncoming, config, toast } = useStore();
  const left = useSecondsLeft(incoming?.local_deadline);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);

  if (!incoming) return null;
  const fee = (config?.fee_bps ?? 2000) / 10000;
  const total = config?.request_ttl_sec ?? 60;

  async function accept() {
    setBusy(true);
    try {
      await post(`/api/requests/${incoming!.id}/accept`);
      setIncoming(null);
      navigate(`/sala/${incoming!.id}`);
    } catch (e: any) {
      toast(e.message, 'error');
      setIncoming(null);
    } finally {
      setBusy(false);
    }
  }
  async function reject(reason: string) {
    setBusy(true);
    try {
      await post(`/api/requests/${incoming!.id}/reject`, { reason });
    } catch {
      /* ya venció o lo cancelaron */
    }
    setIncoming(null);
    setRejecting(false);
    setBusy(false);
  }

  const mapLink =
    incoming.target_lat != null
      ? `https://www.openstreetmap.org/?mlat=${incoming.target_lat}&mlon=${incoming.target_lng}#map=17/${incoming.target_lat}/${incoming.target_lng}`
      : null;

  return (
    <div className="modal-back">
      <div className="modal incoming" role="alertdialog" aria-modal="true" aria-labelledby="inc-title">
        <div className="incoming-head">
          <div>
            <h2 id="inc-title">{incoming.client_name ?? 'Alguien'} quiere {incoming.audio_only ? 'oír' : 'ver'} tu zona</h2>
            <p className="muted">{CATEGORY_LABELS[incoming.category] ?? incoming.category}</p>
          </div>
          <Ring left={left} total={total} />
        </div>
        <blockquote>{incoming.description}</blockquote>
        {mapLink && (
          <a href={mapLink} target="_blank" rel="noreferrer" className="link">
            Ver en el mapa el punto que pide
          </a>
        )}
        <p className="reminder small">{REMINDER}</p>
        <p className="earn">
          Ganas unos <strong>{cup(Math.round(incoming.price_per_min_cents * (1 - fee)))}</strong> por minuto
          {incoming.audio_only && ' (solo audio)'}
        </p>

        {rejecting ? (
          <div className="stack">
            <p className="muted">¿Por qué no puedes?</p>
            {REJECT_REASONS.map((r) => (
              <button key={r} className="btn btn-block" onClick={() => reject(r)} disabled={busy}>
                {r}
              </button>
            ))}
            <button className="btn btn-ghost btn-block" onClick={() => setRejecting(false)}>
              Volver
            </button>
          </div>
        ) : (
          <div className="row">
            <button className="btn btn-ghost" onClick={() => setRejecting(true)} disabled={busy}>
              No puedo
            </button>
            <button className="btn btn-live grow" onClick={accept} disabled={busy}>
              {busy ? 'Aceptando…' : 'Aceptar y transmitir'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
