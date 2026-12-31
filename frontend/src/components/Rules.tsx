import { useState } from 'react';
import { post } from '../api';
import { RULES, RULES_VERSION } from '../rules';
import { navigate, useStore } from '../store';

function RulesText() {
  return (
    <>
      {RULES.map((sec) => (
        <section key={sec.title} className="rules-sec">
          <h2>{sec.title}</h2>
          <ul>
            {sec.items.map((it) => (
              <li key={it}>{it}</li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/** Pantalla que bloquea la app hasta aceptar las reglas vigentes. */
export function RulesGate() {
  const { refreshMe, toast, logout } = useStore();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);

  async function accept() {
    setBusy(true);
    try {
      await post('/api/me/rules', { version: RULES_VERSION });
      await refreshMe();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rules-page">
      <h1>Reglas de uso</h1>
      <p className="muted">Léelas antes de empezar. Valen para quien pide y para quien transmite.</p>
      <RulesText />
      <label className="check rules-check">
        <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        Leí las reglas y me comprometo a cumplirlas
      </label>
      <button className="btn btn-primary btn-block" disabled={!checked || busy} onClick={accept}>
        {busy ? 'Guardando…' : 'Aceptar y entrar'}
      </button>
      <button className="btn btn-ghost btn-block" onClick={logout}>
        No acepto, salir
      </button>
    </div>
  );
}

/** Las reglas para consultarlas en cualquier momento (#/reglas). */
export function RulesPage() {
  return (
    <div className="rules-page">
      <h1>Reglas de uso</h1>
      <RulesText />
      <button className="btn btn-block" onClick={() => history.back()}>
        Volver
      </button>
      <button className="btn btn-ghost btn-block" onClick={() => navigate('/mapa')}>
        Ir al mapa
      </button>
    </div>
  );
}
