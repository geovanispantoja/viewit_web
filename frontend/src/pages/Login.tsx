import { useState, type FormEvent } from 'react';
import { post } from '../api';
import { useStore } from '../store';

export default function Login() {
  const { login } = useStore();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r =
        mode === 'login'
          ? await post<{ token: string }>('/api/auth/login', { phone, password })
          : await post<{ token: string }>('/api/auth/register', { phone, password, display_name: name });
      await login(r.token);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-hero">
        <svg viewBox="0 0 512 512" width="72" height="72" aria-hidden="true">
          <circle cx="256" cy="256" r="150" fill="none" stroke="#F4A300" strokeWidth="40" />
          <circle cx="256" cy="256" r="70" fill="#F4A300" />
        </svg>
        <h1>Mira cualquier lugar antes de ir</h1>
        <p>Alguien que está allí te lo muestra en vivo: la cola, la feria, el carro que vas a comprar.</p>
      </div>

      <form className="card login-form" onSubmit={submit}>
        <div className="segmented" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'login'} onClick={() => setMode('login')}>
            Entrar
          </button>
          <button type="button" role="tab" aria-selected={mode === 'register'} onClick={() => setMode('register')}>
            Crear cuenta
          </button>
        </div>

        {mode === 'register' && (
          <label>
            Tu apodo
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="nickname"
              required
              minLength={3}
              maxLength={24}
              placeholder="Ej.: Pepe del Vedado"
              aria-describedby="nick-hint"
            />
          </label>
        )}
        {mode === 'register' && (
          <p id="nick-hint" className="muted small">
            Así te verán los demás. No pongas tu nombre real ni tu número.
          </p>
        )}
        <label>
          Teléfono
          <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" required placeholder="5XXXXXXX" />
        </label>
        <label>
          Contraseña
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={mode === 'register' ? 8 : 1}
            placeholder={mode === 'register' ? 'Mínimo 8 caracteres' : ''}
          />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary btn-block" disabled={busy}>
          {busy ? 'Un momento…' : mode === 'login' ? 'Entrar' : 'Crear cuenta'}
        </button>
        {mode === 'register' && (
          <p className="fine">Solo para usos útiles: colas, ferias, compras, lugares y eventos con permiso. No se permite vigilar a personas.</p>
        )}
      </form>
    </div>
  );
}
