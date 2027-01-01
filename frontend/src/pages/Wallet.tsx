import { useEffect, useState, type FormEvent } from 'react';
import { get, post, put } from '../api';
import { cup, LEDGER_LABELS, STATUS_LABELS, toCents, usd, when } from '../format';
import { useBus, useStore } from '../store';

type Method = 'transfermovil' | 'enzona' | 'zelle';
const METHOD_LABELS: Record<Method, string> = { transfermovil: 'Transfermóvil', enzona: 'EnZona', zelle: 'Zelle (USD)' };

export default function Wallet() {
  const { wallet, user, logout } = useStore();
  const [ledger, setLedger] = useState<any[]>([]);
  const [topups, setTopups] = useState<any[]>([]);
  const [withdrawals, setWithdrawals] = useState<any[]>([]);
  const [panel, setPanel] = useState<'none' | 'topup' | 'withdraw'>('none');

  async function load() {
    const [l, t, w] = await Promise.all([get('/api/wallet/ledger'), get('/api/wallet/topups'), get('/api/wallet/withdrawals')]);
    setLedger(l);
    setTopups(t);
    setWithdrawals(w);
  }
  useEffect(() => {
    load().catch(() => {});
  }, [wallet.balance_cents]);
  useBus('refresh', () => load().catch(() => {}));

  const pending = [...topups.filter((t) => t.status === 'pending'), ...withdrawals.filter((w) => w.status === 'pending')];

  return (
    <div className="wallet">
      <section className="balance-card">
        <p className="muted">Saldo disponible</p>
        <p className="big">{cup(wallet.balance_cents)}</p>
        {wallet.held_cents > 0 && <p className="muted">Retenido en un pedido: {cup(wallet.held_cents)}</p>}
        <div className="row">
          <button className="btn btn-primary grow" onClick={() => setPanel(panel === 'topup' ? 'none' : 'topup')}>
            Recargar
          </button>
          {user?.streamer && (
            <button className="btn grow" onClick={() => setPanel(panel === 'withdraw' ? 'none' : 'withdraw')}>
              Retirar a mi tarjeta
            </button>
          )}
        </div>
      </section>

      {panel === 'topup' && <TopupForm onDone={() => { setPanel('none'); load(); }} />}
      {panel === 'withdraw' && <WithdrawForm onDone={() => { setPanel('none'); load(); }} />}

      {pending.length > 0 && (
        <section className="card">
          <h2>En revisión</h2>
          <ul className="list">
            {pending.map((p) => (
              <li key={p.id}>
                <span>
                  {'method' in p ? `Recarga por ${METHOD_LABELS[p.method as Method]}` : 'Retiro a tarjeta'}
                  <small className="muted">{when(p.created_at)}</small>
                </span>
                <strong>{p.currency === 'USD' ? usd(p.amount_cents) : cup(p.amount_cents)}</strong>
              </li>
            ))}
          </ul>
        </section>
      )}

      {withdrawals.some((w) => w.status === 'paid') && (
        <section className="card">
          <h2>Tus retiros</h2>
          <ul className="list">
            {withdrawals
              .filter((w) => w.status === 'paid')
              .slice(0, 10)
              .map((w) => (
                <WithdrawalRow key={w.id} w={w} onChange={load} />
              ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h2>Movimientos</h2>
        {ledger.length === 0 ? (
          <p className="muted">Todavía no hay movimientos. Recarga para pedir tu primer video.</p>
        ) : (
          <ul className="list ledger">
            {ledger.map((m) => {
              // Cuánto cambió el dinero del usuario y cuánto le quedó en total (disponible + retenido)
              const isCharge = m.kind === 'charge';
              const isHold = m.kind === 'hold' || m.kind === 'release';
              const amount = isCharge ? m.held_delta : m.balance_delta;
              if (!amount) return null; // traspasos internos sin cambio de dinero
              const after = m.balance_after != null ? m.balance_after + (m.held_after ?? 0) : null;
              return (
                <li key={m.id} className={isHold ? 'ledger-hold' : ''}>
                  <span>
                    {LEDGER_LABELS[m.kind] ?? m.kind}
                    <small className="muted">
                      {when(m.created_at)}
                      {isHold && (m.kind === 'hold' ? '. Apartado, no es un gasto' : '. Vuelve a tu disponible')}
                    </small>
                  </span>
                  <span className="ledger-right">
                    <strong className={amount > 0 ? 'pos' : 'neg'}>
                      {amount > 0 ? '+' : '−'}
                      {cup(Math.abs(amount))}
                    </strong>
                    {after != null && <small className="muted">Saldo: {cup(after)}</small>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {[...topups, ...withdrawals].some((x) => x.status === 'rejected') && (
        <section className="card">
          <h2>Rechazados</h2>
          <ul className="list">
            {[...topups, ...withdrawals]
              .filter((x) => x.status === 'rejected')
              .map((x) => (
                <li key={x.id}>
                  <span>
                    {'method' in x ? `Recarga ${x.reference}` : 'Retiro'}
                    <small className="muted">{x.review_note ?? x.note ?? STATUS_LABELS.rejected}</small>
                  </span>
                  <strong>{x.currency === 'USD' ? usd(x.amount_cents) : cup(x.amount_cents)}</strong>
                </li>
              ))}
          </ul>
        </section>
      )}

      <NickCard />

      <section className="account">
        <p className="muted">
          Tu teléfono: {user?.phone}. Solo lo ve el administrador. <a href="#/reglas">Reglas de uso</a>
        </p>
        <button className="btn btn-ghost" onClick={logout}>
          Cerrar sesión
        </button>
      </section>
    </div>
  );
}

function TopupForm({ onDone }: { onDone: () => void }) {
  const { config, toast } = useStore();
  const [method, setMethod] = useState<Method>('transfermovil');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pi = config?.payment_info;
  const rate = config?.usd_cup_rate ?? 0;
  const cents = toCents(amount);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!Number.isFinite(cents) || cents <= 0) return setError('Pon el monto en números');
    setBusy(true);
    setError(null);
    try {
      await post('/api/wallet/topups', { method, amount_cents: cents, reference });
      toast('Recarga enviada. Se acredita cuando se confirme el pago.');
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h2>Recargar saldo</h2>
      <div className="chips" role="radiogroup" aria-label="Forma de pago">
        {(Object.keys(METHOD_LABELS) as Method[]).map((m) => (
          <button type="button" key={m} role="radio" aria-checked={method === m} className={method === m ? 'on' : ''} onClick={() => setMethod(m)}>
            {METHOD_LABELS[m]}
          </button>
        ))}
      </div>

      <ol className="steps">
        {method === 'transfermovil' && (
          <li>
            Transfiere a la tarjeta <strong className="copy">{pi?.transfermovil_card || 'por configurar'}</strong>
            {pi?.transfermovil_phone && (
              <>
                {' '}con el móvil a confirmar <strong>{pi.transfermovil_phone}</strong>
              </>
            )}
            .
          </li>
        )}
        {method === 'enzona' && (
          <li>
            Paga por EnZona a la tarjeta <strong className="copy">{pi?.enzona_card || pi?.transfermovil_card || 'por configurar'}</strong>.
          </li>
        )}
        {method === 'zelle' && (
          <li>
            Envía por Zelle a <strong className="copy">{pi?.zelle_email || 'por configurar'}</strong>
            {pi?.zelle_name && ` (${pi.zelle_name})`}. Cada dólar son {rate} CUP de saldo.
          </li>
        )}
        <li>Copia el número de transacción que te llega y ponlo aquí abajo.</li>
      </ol>
      {pi?.notes && <p className="fine">{pi.notes}</p>}

      <label>
        Monto que enviaste ({method === 'zelle' ? 'USD' : 'CUP'})
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" required />
      </label>
      {method === 'zelle' && Number.isFinite(cents) && cents > 0 && <p className="fine">Recibirás unos {cup(Math.round(cents * rate))}.</p>}
      <label>
        Número de transacción
        <input value={reference} onChange={(e) => setReference(e.target.value)} required minLength={4} maxLength={60} placeholder={method === 'zelle' ? 'Código de confirmación de Zelle' : 'Ej.: TMW123456789'} autoCapitalize="characters" />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy}>
        {busy ? 'Enviando…' : 'Avisar de mi pago'}
      </button>
    </form>
  );
}

function WithdrawForm({ onDone }: { onDone: () => void }) {
  const { config, wallet, user, toast } = useStore();
  const [amount, setAmount] = useState(String(Math.floor(wallet.balance_cents / 100)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const min = config?.min_withdraw_cents ?? 10000;
  const card = user?.streamer?.card_cup;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const cents = toCents(amount);
    if (!Number.isFinite(cents)) return setError('Pon el monto en números');
    setBusy(true);
    setError(null);
    try {
      await post('/api/wallet/withdrawals', { amount_cents: cents });
      toast('Retiro pedido. Te avisamos cuando se transfiera.');
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h2>Retirar a tu tarjeta</h2>
      <p className="muted">
        {card ? `Va a la tarjeta que termina en ${card.slice(-4)}.` : 'Primero pon tu tarjeta en Transmitir › Editar.'} Mínimo {cup(min)}.
      </p>
      <label>
        Monto (CUP)
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" required />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy || !card || wallet.balance_cents < min}>
        {busy ? 'Enviando…' : 'Pedir retiro'}
      </button>
    </form>
  );
}

/** Un retiro pagado, con la opción de reclamar si no llegó a la tarjeta (hasta 7 días). */
function WithdrawalRow({ w, onChange }: { w: any; onChange: () => void }) {
  const { toast } = useStore();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const canDispute = !w.disputed_at && Date.now() - new Date(w.processed_at).getTime() < 7 * 86_400_000;

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await post(`/api/wallet/withdrawals/${w.id}/dispute`, { note });
      toast('Reclamo enviado. El administrador lo revisa y te responde aquí.');
      setOpen(false);
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="withdrawal">
      <div className="row between">
        <span>
          Pagado a la tarjeta …{w.card_cup.slice(-4)}
          <small className="muted">
            {when(w.processed_at)}. Transferencia {w.reference}
          </small>
        </span>
        <strong>{cup(w.amount_cents)}</strong>
      </div>
      {w.disputed_at && !w.dispute_resolved_at && <p className="note">Reclamaste que no te llegó. En revisión.</p>}
      {w.dispute_resolved_at && <p className="note">Respuesta a tu reclamo: {w.dispute_resolution}</p>}
      {canDispute && !open && (
        <button className="btn btn-ghost" onClick={() => setOpen(true)}>
          No me llegó
        </button>
      )}
      {open && (
        <form className="stack" onSubmit={send}>
          <p className="fine">Antes de reclamar, revisa los SMS de tu banco con el número de transferencia {w.reference}.</p>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} required minLength={3} maxLength={500} placeholder="Ej.: revisé el historial de la tarjeta y no aparece" aria-label="Qué pasó" />
          <div className="row">
            <button type="button" className="btn btn-ghost grow" onClick={() => setOpen(false)}>
              Cancelar
            </button>
            <button className="btn btn-danger grow" disabled={busy}>
              Enviar reclamo
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

/** El apodo es lo único que ven los demás: ni el nombre real ni el teléfono. */
function NickCard() {
  const { user, refreshMe, toast } = useStore();
  const [editing, setEditing] = useState(false);
  const [nick, setNick] = useState(user?.display_name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await put('/api/me/nick', { display_name: nick });
      await refreshMe();
      setEditing(false);
      toast('Apodo cambiado.');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="row between">
        <h2>Tu apodo: {user?.display_name}</h2>
        {!editing && (
          <button className="btn btn-ghost" onClick={() => { setNick(user?.display_name ?? ''); setEditing(true); }}>
            Cambiar
          </button>
        )}
      </div>
      <p className="muted small">Es lo único que ven los demás. Si es tu nombre real, cámbialo por un apodo.</p>
      {editing && (
        <form className="stack" onSubmit={save}>
          <input value={nick} onChange={(e) => setNick(e.target.value)} minLength={3} maxLength={24} required aria-label="Apodo nuevo" autoComplete="nickname" />
          {error && <p className="error" role="alert">{error}</p>}
          <div className="row">
            <button type="button" className="btn btn-ghost grow" onClick={() => setEditing(false)}>
              Cancelar
            </button>
            <button className="btn btn-primary grow" disabled={busy}>
              {busy ? 'Guardando…' : 'Guardar apodo'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
