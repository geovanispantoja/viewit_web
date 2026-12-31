import { useEffect, useState, type FormEvent } from 'react';
import { get, post, put, type PaymentInfo } from '../api';
import { cup, REPORT_REASONS, toCents, usd, when } from '../format';
import Observer, { type LiveRow } from '../components/Observer';
import { CATEGORY_LABELS } from '../format';
import { useBus, useStore } from '../store';

type Tab = 'live' | 'topups' | 'withdrawals' | 'reports' | 'notices' | 'settings';
const TABS: [Tab, string][] = [
  ['live', 'En vivo'],
  ['topups', 'Recargas'],
  ['withdrawals', 'Retiros'],
  ['reports', 'Reportes'],
  ['notices', 'Avisos'],
  ['settings', 'Ajustes'],
];

export default function Admin() {
  const [tab, setTab] = useState<Tab>('live');
  const [summary, setSummary] = useState<any>(null);
  const reloadSummary = () => get('/api/admin/summary').then(setSummary).catch(() => {});
  useEffect(() => {
    reloadSummary();
  }, [tab]);

  return (
    <div className="admin">
      {summary && (
        <div className="owed">
          <p className="muted">Les debes a los usuarios</p>
          <p className="big">{cup(summary.owed_cents)}</p>
          <p className="fine">
            Saldos, dinero retenido y retiros sin pagar. En la tarjeta de ViewIT tiene que haber al menos esto: lo que
            sobre es tuyo. Ganado en comisiones hasta hoy: {cup(summary.fees_cents)}.
          </p>
        </div>
      )}
      {summary && (
        <dl className="figures small">
          <div>
            <dt>En servicio</dt>
            <dd>{summary.in_service}</dd>
          </div>
          <div>
            <dt>Transmitiendo</dt>
            <dd>{summary.active_sessions}</dd>
          </div>
          <div>
            <dt>Usuarios</dt>
            <dd>{summary.users}</dd>
          </div>
          <div>
            <dt>Reclamos</dt>
            <dd>{summary.open_disputes}</dd>
          </div>
        </dl>
      )}
      <div className="segmented" role="tablist">
        {TABS.map(([k, label]) => {
          const n =
            k === 'topups'
              ? summary?.pending_topups
              : k === 'withdrawals'
                ? Number(summary?.pending_withdrawals ?? 0) + Number(summary?.open_disputes ?? 0)
                : k === 'reports'
                  ? summary?.open_reports
                  : 0;
          return (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
              {label}
              {n > 0 && <span className="badge">{n}</span>}
            </button>
          );
        })}
      </div>
      {tab === 'live' && <Live />}
      {tab === 'notices' && <Notices />}
      {tab === 'topups' && <Topups onChange={reloadSummary} />}
      {tab === 'withdrawals' && <Withdrawals onChange={reloadSummary} />}
      {tab === 'reports' && <Reports onChange={reloadSummary} />}
      {tab === 'settings' && <Settings />}
    </div>
  );
}

function Topups({ onChange }: { onChange: () => void }) {
  const { toast } = useStore();
  const [rows, setRows] = useState<any[]>([]);
  const load = () => get('/api/admin/topups?status=pending').then(setRows);
  useEffect(() => {
    load();
  }, []);

  async function act(id: string, action: 'approve' | 'reject') {
    const note = action === 'reject' ? prompt('¿Por qué se rechaza? (lo verá el usuario)') ?? undefined : undefined;
    if (action === 'reject' && note === undefined) return;
    try {
      await post(`/api/admin/topups/${id}/${action}`, note ? { note } : {});
      await load();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  if (!rows.length) return <p className="muted pad">No hay recargas por revisar.</p>;
  return (
    <ul className="admin-list">
      {rows.map((t) => (
        <li key={t.id} className="card">
          <div className="row between">
            <strong>{t.currency === 'USD' ? usd(t.amount_cents) : cup(t.amount_cents)}</strong>
            <span className="muted">{t.method}</span>
          </div>
          <p>
            {t.display_name}, {t.phone}
          </p>
          <p className="mono-ref">Transacción: {t.reference}</p>
          <p className="muted small">{when(t.created_at)}. Compáralo con el SMS o el historial del banco antes de aprobar.</p>
          <div className="row">
            <button className="btn btn-ghost grow" onClick={() => act(t.id, 'reject')}>
              Rechazar
            </button>
            <button className="btn btn-primary grow" onClick={() => act(t.id, 'approve')}>
              Aprobar y acreditar
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Withdrawals({ onChange }: { onChange: () => void }) {
  const { toast } = useStore();
  const [rows, setRows] = useState<any[]>([]);
  const [disputes, setDisputes] = useState<any[]>([]);
  const load = () =>
    Promise.all([get('/api/admin/withdrawals?status=pending'), get('/api/admin/withdrawals?status=disputed')]).then(([p, d]) => {
      setRows(p);
      setDisputes(d);
    });

  async function resolve(id: string) {
    const resolution = prompt('¿Qué hiciste? Lo verá el usuario. Ej.: "Se volvió a transferir, nro. TMW…"');
    if (!resolution) return;
    try {
      await post(`/api/admin/withdrawals/${id}/resolve-dispute`, { resolution });
      await load();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }
  useEffect(() => {
    load();
  }, []);

  return (
    <>
      {disputes.length > 0 && (
        <ul className="admin-list">
          {disputes.map((w) => (
            <li key={w.id} className="card dispute">
              <p>
                <strong>{w.display_name}</strong> dice que no le llegó el retiro
              </p>
              <div className="row between">
                <strong>{cup(w.amount_cents)}</strong>
                <span className="muted">pagado {when(w.processed_at)}</span>
              </div>
              <p className="mono-ref">
                Transferencia {w.reference}. Tarjeta {w.card_cup.replace(/(\d{4})(?=\d)/g, '$1 ')}
              </p>
              <blockquote>{w.dispute_note}</blockquote>
              <p className="fine">Busca esa transferencia en el historial de la tarjeta de ViewIT antes de responder.</p>
              <button className="btn btn-primary btn-block" onClick={() => resolve(w.id)}>
                Responder y cerrar el reclamo
              </button>
            </li>
          ))}
        </ul>
      )}
      {!rows.length ? (
        <p className="muted pad">No hay retiros por pagar.</p>
      ) : (
        <WithdrawalList rows={rows} load={load} onChange={onChange} />
      )}
    </>
  );
}

function WithdrawalList({ rows, load, onChange }: { rows: any[]; load: () => Promise<any>; onChange: () => void }) {
  const { toast } = useStore();

  async function paid(id: string) {
    const reference = prompt('Número de la transferencia que hiciste');
    if (!reference) return;
    try {
      await post(`/api/admin/withdrawals/${id}/paid`, { reference });
      await load();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }
  async function reject(id: string) {
    const note = prompt('¿Por qué se rechaza? El dinero vuelve a su saldo.');
    if (note === null) return;
    try {
      await post(`/api/admin/withdrawals/${id}/reject`, { note });
      await load();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  return (
    <ul className="admin-list">
      {rows.map((w) => (
        <li key={w.id} className="card">
          <div className="row between">
            <strong>{cup(w.amount_cents)}</strong>
            <span className="muted">{when(w.created_at)}</span>
          </div>
          <p>
            {w.display_name}, {w.phone}
          </p>
          <p className="mono-ref">
            Tarjeta {w.card_cup.replace(/(\d{4})(?=\d)/g, '$1 ')}
            {w.card_holder ? `, ${w.card_holder}` : ''}
          </p>
          <div className="row">
            <button className="btn btn-ghost grow" onClick={() => reject(w.id)}>
              Rechazar
            </button>
            <button className="btn btn-primary grow" onClick={() => paid(w.id)}>
              Ya lo transferí
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Reports({ onChange }: { onChange: () => void }) {
  const { toast } = useStore();
  const [rows, setRows] = useState<any[]>([]);
  const load = () => get('/api/admin/reports?status=open').then(setRows);
  useEffect(() => {
    load();
  }, []);

  async function resolve(id: string, status: 'resolved' | 'dismissed') {
    await post(`/api/admin/reports/${id}/resolve`, { status });
    await load();
    onChange();
  }
  async function ban(userId: string, name: string) {
    const reason = prompt(`¿Por qué bloqueas a ${name}? Se corta su transmisión si tiene una.`);
    if (reason === null) return;
    try {
      await post(`/api/admin/users/${userId}/ban`, { banned: true, reason });
      toast(`${name} quedó bloqueado.`);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  if (!rows.length) return <p className="muted pad">No hay reportes abiertos.</p>;
  return (
    <ul className="admin-list">
      {rows.map((r) => (
        <li key={r.id} className="card">
          <p>
            <strong>{r.reporter_name}</strong> reportó a <strong>{r.reported_name}</strong>
          </p>
          <p>{REPORT_REASONS[r.reason] ?? r.reason}</p>
          {r.details && <blockquote>{r.details}</blockquote>}
          {r.description && <p className="muted small">Pedido: {r.description}</p>}
          <p className="muted small">{when(r.created_at)}</p>
          <div className="row wrap">
            <button className="btn btn-ghost grow" onClick={() => resolve(r.id, 'dismissed')}>
              Descartar
            </button>
            <button className="btn grow" onClick={() => resolve(r.id, 'resolved')}>
              Marcar resuelto
            </button>
            <button className="btn btn-danger grow" onClick={() => ban(r.reported_id, r.reported_name)}>
              Bloquear cuenta
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Settings() {
  const { toast } = useStore();
  const [s, setS] = useState<any>(null);
  useEffect(() => {
    get('/api/admin/settings').then(setS);
  }, []);
  if (!s) return <p className="muted pad">Cargando…</p>;
  const pi: PaymentInfo = s.payment_info;

  const setPi = (k: keyof PaymentInfo, v: string) => setS({ ...s, payment_info: { ...pi, [k]: v } });

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      const out = await put('/api/admin/settings', {
        usd_cup_rate: Number(String(s.usd_cup_rate).replace(',', '.')),
        fee_bps: Math.round(Number(String(s.fee_pct ?? s.fee_bps / 100).replace(',', '.')) * 100),
        hold_minutes: Number(s.hold_minutes),
        request_ttl_sec: Number(s.request_ttl_sec),
        min_price_cents: toCents(String(s.min_price ?? s.min_price_cents / 100)),
        max_price_cents: toCents(String(s.max_price ?? s.max_price_cents / 100)),
        min_withdraw_cents: toCents(String(s.min_withdraw ?? s.min_withdraw_cents / 100)),
        payment_info: pi,
      });
      setS(out);
      toast('Ajustes guardados. Los usuarios los ven al recargar la app.');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }

  const field = (label: string, key: string, value: any, hint?: string) => (
    <label>
      {label}
      <input value={value} onChange={(e) => setS({ ...s, [key]: e.target.value })} inputMode="decimal" />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );

  return (
    <form className="card stack" onSubmit={save}>
      <h2>Dinero</h2>
      {field('Tasa: CUP por 1 USD', 'usd_cup_rate', s.usd_cup_rate, 'Se usa al aprobar recargas de Zelle')}
      {field('Comisión de la plataforma (%)', 'fee_pct', s.fee_pct ?? s.fee_bps / 100)}
      {field('Minutos que se retienen al pedir', 'hold_minutes', s.hold_minutes)}
      {field('Segundos para aceptar un pedido', 'request_ttl_sec', s.request_ttl_sec)}
      {field('Precio mínimo por minuto (CUP)', 'min_price', s.min_price ?? s.min_price_cents / 100)}
      {field('Precio máximo por minuto (CUP)', 'max_price', s.max_price ?? s.max_price_cents / 100)}
      {field('Retiro mínimo (CUP)', 'min_withdraw', s.min_withdraw ?? s.min_withdraw_cents / 100)}

      <h2>Cuentas para recibir recargas</h2>
      <p className="muted small">Esto es lo que ve el cliente cuando va a recargar.</p>
      <label>
        Tarjeta para Transfermóvil
        <input value={pi.transfermovil_card} onChange={(e) => setPi('transfermovil_card', e.target.value)} inputMode="numeric" />
      </label>
      <label>
        Móvil a confirmar
        <input value={pi.transfermovil_phone} onChange={(e) => setPi('transfermovil_phone', e.target.value)} inputMode="tel" />
      </label>
      <label>
        Tarjeta para EnZona (si es otra)
        <input value={pi.enzona_card} onChange={(e) => setPi('enzona_card', e.target.value)} inputMode="numeric" />
      </label>
      <label>
        Correo o teléfono de Zelle
        <input value={pi.zelle_email} onChange={(e) => setPi('zelle_email', e.target.value)} />
      </label>
      <label>
        Nombre en Zelle
        <input value={pi.zelle_name} onChange={(e) => setPi('zelle_name', e.target.value)} />
      </label>
      <label>
        Nota para el cliente (opcional)
        <textarea value={pi.notes} onChange={(e) => setPi('notes', e.target.value)} rows={2} maxLength={500} />
      </label>
      <button className="btn btn-primary btn-block">Guardar ajustes</button>
    </form>
  );
}

// ───── En vivo: transmisiones activas y pedidos marcados ─────
function Live() {
  const [rows, setRows] = useState<LiveRow[]>([]);
  const [flags, setFlags] = useState<any[]>([]);
  const [watching, setWatching] = useState<LiveRow | null>(null);
  const load = () =>
    Promise.all([get<LiveRow[]>('/api/admin/live'), get('/api/admin/flags')])
      .then(([l, f]) => {
        setRows(l);
        setFlags(f);
      })
      .catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  useBus('flag', () => load());

  return (
    <>
      {rows.length === 0 ? (
        <p className="muted pad">Ahora no hay transmisiones. Esta lista se actualiza sola.</p>
      ) : (
        <ul className="admin-list">
          {rows.map((s) => (
            <li key={s.id} className={`card ${s.flagged ? 'dispute' : ''}`}>
              <div className="row between">
                <strong>
                  {s.streamer_name} → {s.client_name}
                </strong>
                <span className={`pill ${s.status === 'live' ? 'pill-live' : 'pill-paused'}`}>{s.status === 'live' ? 'EN VIVO' : 'EMPEZANDO'}</span>
              </div>
              <p className="muted small">
                {CATEGORY_LABELS[s.category] ?? s.category}. {s.minutes_charged} min{s.audio_only ? '. Solo audio' : ''}
              </p>
              <blockquote>{s.description}</blockquote>
              {s.flagged && <p className="reminder small">Marcado: {s.flag_reason}</p>}
              <button className="btn btn-primary btn-block" onClick={() => setWatching(s)}>
                Mirar sin que me vean
              </button>
            </li>
          ))}
        </ul>
      )}

      {flags.length > 0 && (
        <section className="card">
          <h2>Pedidos marcados (últimas 48 h)</h2>
          <ul className="list">
            {flags.map((f) => (
              <li key={f.id}>
                <span>
                  {f.client_name} → {f.streamer_name}: "{f.description}"
                  <small className="muted">
                    {f.flag_reason}. {when(f.created_at)}.{' '}
                    {f.session_status ? `Se transmitió ${f.minutes_charged} min` : `Pedido ${f.status === 'pending' ? 'pendiente' : f.status === 'accepted' ? 'aceptado' : 'no aceptado'}`}
                  </small>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {watching && (
        <Observer
          s={watching}
          onClose={() => {
            setWatching(null);
            load();
          }}
        />
      )}
    </>
  );
}

// ───── Avisos a los usuarios ─────
const AUDIENCE_LABELS: Record<string, string> = { streamers: 'Todos los transmisores', all: 'Todos los usuarios', user: 'Una persona' };
const TEMPLATES = [
  { title: 'Prohibido el contenido sexual', body: 'ViewIT no se puede usar para contenido sexual de ningún tipo. Si te lo piden, rechaza el pedido y repórtalo.' },
  { title: 'Prohibido espiar a personas', body: 'No está permitido seguir, vigilar o espiar a nadie, ni filmar dentro de casas sin permiso. Si te lo piden, rechaza y reporta.' },
  {
    title: 'Sanciones por mal uso',
    body: 'Si se comprueba mal uso, la cuenta se bloquea y el saldo queda retenido mientras se revisa el caso. Lo cobrado por transmisiones prohibidas se devuelve a quien pagó.',
  },
];

function Notices() {
  const { toast } = useStore();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [audience, setAudience] = useState('streamers');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<any[]>([]);
  const load = () => get('/api/admin/announcements').then(setSent).catch(() => {});
  useEffect(() => {
    load();
  }, []);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!confirm(`¿Enviar a: ${AUDIENCE_LABELS[audience]}${audience === 'user' ? ` (${phone})` : ''}?`)) return;
    setBusy(true);
    try {
      const r = await post('/api/admin/announcements', { title, body, audience, phone: audience === 'user' ? phone : undefined });
      toast(`Aviso enviado a ${r.recipients} ${r.recipients === 1 ? 'persona' : 'personas'}.`);
      setTitle('');
      setBody('');
      load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="card stack" onSubmit={send}>
        <h2>Enviar un aviso</h2>
        <p className="muted small">Le llega como notificación y le queda en la app hasta que toque Entendido.</p>
        <div className="chips" aria-label="Plantillas">
          {TEMPLATES.map((t) => (
            <button
              type="button"
              key={t.title}
              onClick={() => {
                setTitle(t.title);
                setBody(t.body);
              }}
            >
              {t.title}
            </button>
          ))}
        </div>
        <label>
          A quién
          <select value={audience} onChange={(e) => setAudience(e.target.value)}>
            {Object.entries(AUDIENCE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {audience === 'user' && (
          <label>
            Teléfono de esa persona
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" required />
          </label>
        )}
        <label>
          Título
          <input value={title} onChange={(e) => setTitle(e.target.value)} required minLength={3} maxLength={80} />
        </label>
        <label>
          Mensaje
          <textarea value={body} onChange={(e) => setBody(e.target.value)} required minLength={3} maxLength={600} rows={4} />
        </label>
        <button className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Enviando…' : 'Enviar aviso'}
        </button>
      </form>

      {sent.length > 0 && (
        <section className="card">
          <h2>Enviados</h2>
          <ul className="list">
            {sent.map((a) => (
              <li key={a.id}>
                <span>
                  {a.title}
                  <small className="muted">
                    {a.audience === 'user' ? `A ${a.target_name}` : AUDIENCE_LABELS[a.audience]}. {when(a.created_at)}
                  </small>
                </span>
                <strong>{a.reads} {a.reads === 1 ? 'lo leyó' : 'lo leyeron'}</strong>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
