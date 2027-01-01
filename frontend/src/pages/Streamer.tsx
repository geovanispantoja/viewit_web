import { useEffect, useState, type FormEvent } from 'react';
import { post, put } from '../api';
import { disablePush, enablePush } from '../push';
import { askBatteryExemption, batteryRestricted, hasNativePedidos, isNative } from '../native';
import { REMINDER, REMINDER_SHORT } from '../rules';
import { CATEGORY_LABELS, cup, toCents } from '../format';
import { useStore } from '../store';

export default function Streamer() {
  const { user, config, service, startService, stopService, refreshMe, toast, push } = useStore();
  const sp = user?.streamer;
  const [editing, setEditing] = useState(!sp);
  const [audioOnly, setAudioOnly] = useState(service.audioOnly);
  const [, force] = useState(0);

  // refrescar "hace X s"
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, []);

  if (editing || !sp)
    return (
      <ProfileForm
        onSaved={async () => {
          await refreshMe();
          setEditing(false);
          toast('Perfil guardado.');
        }}
        onCancel={sp ? () => setEditing(false) : undefined}
      />
    );

  const ago = service.lastSent ? Math.round((Date.now() - service.lastSent) / 1000) : null;
  const fee = (config?.fee_bps ?? 2000) / 10000;

  return (
    <div className="streamer">
      <RulesStrip />
      <section className={`service ${service.on ? 'is-on' : ''}`}>
        <button
          className="service-toggle"
          aria-pressed={service.on}
          onClick={() => (service.on ? stopService() : startService(audioOnly))}
        >
          <span className="service-eye" aria-hidden="true" />
          <span className="service-label">{service.on ? 'EN SERVICIO' : 'Ponerme en servicio'}</span>
          <span className="service-sub">
            {service.on
              ? service.error
                ? service.error
                : ago === null
                  ? 'Buscando tu ubicación…'
                  : `Apareces en el mapa. Ubicación enviada hace ${ago} s`
              : 'Toca para aparecer en el mapa y recibir pedidos'}
          </span>
        </button>
        {service.on && (
          <p className="fine">
            {isNative
              ? 'Puedes usar otras apps o bloquear el teléfono: ViewIT sigue enviando tu ubicación y te avisa con cada pedido. Para dejar de recibir pedidos, toca otra vez el botón.'
              : push === 'on'
              ? 'Si cambias de app o bloqueas el teléfono, sigues en el mapa hasta 10 minutos y te llega un aviso con cada pedido.'
              : 'Deja esta pantalla abierta: si cambias de app o bloqueas el teléfono, sales del mapa hasta que vuelvas. Activa los avisos para seguir visible.'}
          </p>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={audioOnly}
            onChange={(e) => {
              setAudioOnly(e.target.checked);
              if (service.on) startService(e.target.checked);
            }}
          />
          Solo ofrezco audio (sin cámara)
        </label>
      </section>

      <OfferCard />

      <PushCard />

      <section className="card">
        <div className="row between">
          <h2>Tu perfil de transmisor</h2>
          <button className="btn btn-ghost" onClick={() => setEditing(true)}>
            Editar
          </button>
        </div>
        <dl className="kv">
          <dt>Cobras</dt>
          <dd>
            {cup(sp.price_per_min_cents)} por minuto. Te quedan unos {cup(Math.round(sp.price_per_min_cents * (1 - fee)))}
          </dd>
          <dt>En el mapa</dt>
          <dd>{sp.show_exact ? 'Te ven en tu ubicación exacta' : 'Te ven a unos 200 m de donde estás'}</dd>
          <dt>Tarjeta para retiros</dt>
          <dd>{sp.card_cup ? `Termina en ${sp.card_cup.slice(-4)}` : 'Sin tarjeta: ponla para poder retirar'}</dd>
          <dt>Valoración</dt>
          <dd>
            {sp.rating_count
              ? `${(sp.rating_sum / sp.rating_count).toFixed(1).replace('.', ',')} de 5, con ${sp.rating_count} ${sp.rating_count === 1 ? 'opinión' : 'opiniones'}`
              : 'Todavía nadie te ha valorado'}
          </dd>
        </dl>
      </section>

      <section className="card tips">
        <h2>Antes de transmitir</h2>
        <ul>
          <li>Solo usos útiles: colas, ferias, compras, lugares y eventos con permiso.</li>
          <li>Si te piden seguir o vigilar a alguien, rechaza y repórtalo.</li>
          <li>Transmitir gasta tus datos. Con calidad 240p son unos {config?.quality_presets['240p'].mb_per_min.toString().replace('.', ',') ?? '2'} MB por minuto.</li>
        </ul>
      </section>
    </div>
  );
}

function ProfileForm({ onSaved, onCancel }: { onSaved: () => void; onCancel?: () => void }) {
  const { user, config } = useStore();
  const sp = user?.streamer;
  const [price, setPrice] = useState(sp ? String(sp.price_per_min_cents / 100) : '');
  const [card, setCard] = useState(sp?.card_cup ?? '');
  const [holder, setHolder] = useState(sp?.card_holder ?? '');
  const [bio, setBio] = useState(sp?.bio ?? '');
  const [approx, setApprox] = useState(sp ? !sp.show_exact : false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const min = (config?.min_price_cents ?? 500) / 100;
  const max = (config?.max_price_cents ?? 20000) / 100;

  async function save(e: FormEvent) {
    e.preventDefault();
    const cents = toCents(price);
    if (!Number.isFinite(cents)) return setError('Pon el precio en números, por ejemplo 15');
    setBusy(true);
    setError(null);
    try {
      await put('/api/me/streamer', {
        price_per_min_cents: cents,
        card_cup: card.replace(/\D/g, '') || undefined,
        card_holder: holder || undefined,
        bio: bio || undefined,
        show_exact: !approx,
      });
      onSaved();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={save}>
      <h2>{sp ? 'Editar perfil' : 'Gana dinero mostrando tu zona'}</h2>
      {!sp && <p className="muted">Pon tu precio y tu tarjeta. Después te pones en servicio y te llegan los pedidos de gente cerca.</p>}
      <label>
        Precio por minuto (CUP)
        <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" required placeholder={`Entre ${min} y ${max}`} />
      </label>
      <label>
        Tarjeta CUP para cobrar
        <input value={card} onChange={(e) => setCard(e.target.value)} inputMode="numeric" placeholder="16 dígitos" maxLength={19} />
      </label>
      <label>
        Nombre del titular
        <input value={holder} onChange={(e) => setHolder(e.target.value)} maxLength={80} autoComplete="name" />
      </label>
      <label>
        Algo sobre ti (opcional)
        <textarea value={bio} onChange={(e) => setBio(e.target.value)} maxLength={300} rows={2} placeholder="Ej.: me muevo por el Vedado y Centro Habana en bicicleta" />
      </label>
      <label className="check">
        <input type="checkbox" checked={approx} onChange={(e) => setApprox(e.target.checked)} />
        Mostrarme en el mapa a unos 200 m, no en mi punto exacto
      </label>
      <p className="fine">
        Por defecto los clientes te ven justo donde estás, para que te elijan por estar ahí. Marca esto si prefieres que
        no puedan seguir tus pasos exactos; al aceptar un pedido, ese cliente sí ve dónde estás.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        {onCancel && (
          <button type="button" className="btn btn-ghost grow" onClick={onCancel}>
            Cancelar
          </button>
        )}
        <button className="btn btn-primary grow" disabled={busy}>
          {busy ? 'Guardando…' : 'Guardar perfil'}
        </button>
      </div>
    </form>
  );
}

function PushCard() {
  const { push, setPush, toast } = useStore();
  const [busy, setBusy] = useState(false);
  if (isNative) return <NativePushCard />;

  async function run(fn: () => Promise<any>) {
    setBusy(true);
    try {
      await fn();
    } catch (e: any) {
      toast(e?.message ?? 'No se pudo activar los avisos en este teléfono.', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`card push-card push-${push}`}>
      <h2>Avisos de pedidos</h2>
      {push === 'on' && (
        <>
          <p>Activados en este teléfono. Te suena y vibra cada pedido aunque estés en otra app.</p>
          <div className="row wrap">
            <button
              className="btn grow"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await post<{ sent: number }>('/api/push/test');
                  toast(r.sent ? 'Aviso de prueba enviado. Sal de la app para verlo llegar.' : 'No se pudo enviar. Desactiva y vuelve a activar los avisos.', r.sent ? 'info' : 'error');
                })
              }
            >
              Probar aviso
            </button>
            <button className="btn btn-ghost grow" disabled={busy} onClick={() => run(async () => setPush(await disablePush()))}>
              Desactivar
            </button>
          </div>
        </>
      )}
      {push === 'off' && (
        <>
          <p>Actívalos para enterarte de los pedidos aunque tengas el teléfono en el bolsillo o estés en WhatsApp.</p>
          <button className="btn btn-primary btn-block" disabled={busy} onClick={() => run(async () => setPush(await enablePush()))}>
            {busy ? 'Activando…' : 'Activar avisos'}
          </button>
        </>
      )}
      {push === 'denied' && (
        <p>
          Bloqueaste los avisos para este sitio. Para activarlos: toca el candado junto a la dirección, entra en
          Permisos y pon Notificaciones en Permitir. Luego recarga la página.
        </p>
      )}
      {push === 'unsupported' && (
        <p>
          Este navegador no permite avisos. Usa Chrome en Android y, mejor aún, instala ViewIT como app: menú de Chrome ›
          Agregar a la pantalla de inicio.
        </p>
      )}
    </section>
  );
}

/** Franja roja de una línea con lo prohibido. Se abre al tocarla y recuerda si quedó abierta. */
function RulesStrip() {
  const KEY = 'viewit_rules_strip_open';
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(KEY) === '1';
    } catch {
      return false;
    }
  });
  function toggle() {
    const v = !open;
    setOpen(v);
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      /* sin almacenamiento */
    }
  }
  return (
    <div className={`rules-strip ${open ? 'open' : ''}`} role="note">
      <button type="button" className="rules-strip-head" onClick={toggle} aria-expanded={open}>
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path fill="currentColor" d="M12 2 1 21h22L12 2zm1 15h-2v-2h2v2zm0-4h-2V9h2v4z" />
        </svg>
        <span>{REMINDER_SHORT}</span>
        <svg className="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path fill="currentColor" d="M7 10l5 5 5-5z" />
        </svg>
      </button>
      {open && (
        <p className="rules-strip-body">
          {REMINDER} <a href="#/reglas">Ver las reglas</a>
        </p>
      )}
    </div>
  );
}

/** En la app: los avisos van solos. Solo hace falta que Android no la duerma por ahorro de batería. */
function NativePushCard() {
  const [restricted, setRestricted] = useState<boolean | null>(null);
  useEffect(() => {
    const check = () => batteryRestricted().then(setRestricted);
    check();
    // Al volver de los ajustes del teléfono, se revisa otra vez
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, []);
  return (
    <section className={`card push-card ${restricted ? '' : 'push-on'}`}>
      <h2>Avisos de pedidos</h2>
      {!hasNativePedidos ? (
        <p>
          Esta versión de la app no avisa bien con la pantalla apagada. Instala la nueva desde{' '}
          <a href="https://github.com/geovanispantoja/viewit_app/releases/latest/download/ViewIT.apk">este enlace</a>.
        </p>
      ) : restricted ? (
        <>
          <p>Tu teléfono puede dormir a ViewIT para ahorrar batería y no te llegarían los pedidos.</p>
          <button type="button" className="btn primary" onClick={() => askBatteryExemption()}>
            Permitir que ViewIT avise con la pantalla apagada
          </button>
        </>
      ) : (
        <p>Los avisos llegan solos mientras estés EN SERVICIO, aunque uses otras apps o bloquees el teléfono.</p>
      )}
    </section>
  );
}

/** Qué ofrece el transmisor y si quiere salir en la lista «En servicio». */
function OfferCard() {
  const { user, config, service, refreshMe, toast } = useStore();
  const sp = user?.streamer;
  const [title, setTitle] = useState(sp?.offer_title ?? '');
  const [category, setCategory] = useState(sp?.offer_category ?? 'turismo');
  const [listed, setListed] = useState(!!sp?.listed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!sp) return null;
  const changed = title !== (sp.offer_title ?? '') || category !== (sp.offer_category ?? 'turismo') || listed !== !!sp.listed;

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await put('/api/me/streamer', {
        price_per_min_cents: sp!.price_per_min_cents,
        offer_title: title.trim(),
        offer_category: category,
        listed,
      });
      await refreshMe();
      toast(listed ? 'Listo. Sales en la lista mientras estés EN SERVICIO.' : 'Guardado. No sales en la lista.');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Salir en la lista «En servicio»</h2>
      <p className="muted small">
        Los clientes ven una lista de quién está EN SERVICIO y qué ofrece, además del mapa. En la lista solo se ve tu apodo ({user?.display_name}), tu
        barrio y la distancia aproximada. Si sales en la lista, en el mapa tampoco se ve tu punto exacto.
      </p>
      <form className="stack" onSubmit={save}>
        <label>
          ¿Qué ofreces ahora?
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} placeholder="Ej.: el Malecón al atardecer, la feria de 17 y K" />
        </label>
        <label>
          Tipo
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {(config?.categories ?? Object.keys(CATEGORY_LABELS)).map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABELS[c] ?? c}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={listed} onChange={(e) => setListed(e.target.checked)} />
          Quiero salir en la lista
        </label>
        {listed && service.on && (
          <p className="fine">Se te ve en: {service.zone ?? 'calculando tu barrio…'}</p>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {changed && (
          <button className="btn btn-primary" disabled={busy}>
            {busy ? 'Guardando…' : 'Guardar'}
          </button>
        )}
      </form>
    </section>
  );
}
