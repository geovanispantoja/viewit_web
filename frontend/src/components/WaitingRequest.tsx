import { useState } from 'react';
import { post } from '../api';
import { cup } from '../format';
import { useStore } from '../store';
import { Ring, useSecondsLeft } from './Countdown';

/** El cliente espera a que el transmisor acepte. */
export default function WaitingRequest() {
  const { waiting, setWaiting, config, toast } = useStore();
  const left = useSecondsLeft(waiting?.local_deadline);
  const [busy, setBusy] = useState(false);
  if (!waiting) return null;

  async function cancel() {
    setBusy(true);
    try {
      await post(`/api/requests/${waiting!.id}/cancel`);
      setWaiting(null);
      toast(`Pedido cancelado. Te devolvimos ${cup(waiting!.hold_cents)}.`);
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-back">
      <div className="modal waiting" role="dialog" aria-modal="true" aria-labelledby="wait-title">
        <Ring left={left} total={config?.request_ttl_sec ?? 60} />
        <h2 id="wait-title">Esperando a {waiting.streamer_name ?? 'el transmisor'}</h2>
        <p className="muted">
          {left > 0
            ? 'Le llegó tu pedido. Cuando acepte, se abre el video solo.'
            : 'No respondió a tiempo. En unos segundos te devolvemos lo retenido.'}
        </p>
        <p className="fine">Retenido: {cup(waiting.hold_cents)}</p>
        <button className="btn btn-ghost btn-block" onClick={cancel} disabled={busy}>
          Cancelar pedido
        </button>
      </div>
    </div>
  );
}
