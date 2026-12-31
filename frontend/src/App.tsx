import { lazy, Suspense } from 'react';
import Announcements from './components/Announcements';
import IncomingRequest from './components/IncomingRequest';
import { RulesGate, RulesPage } from './components/Rules';
import { RULES_VERSION } from './rules';
import WaitingRequest from './components/WaitingRequest';
import { cup } from './format';
import History from './pages/History';
import Login from './pages/Login';
import MapPage from './pages/MapPage';
import Streamer from './pages/Streamer';
import Wallet from './pages/Wallet';
import { navigate, useRoute, useStore } from './store';

// La sala (video) y el admin se bajan solo cuando se abren: la app arranca gastando menos datos
const Room = lazy(() => import('./pages/Room'));
const Admin = lazy(() => import('./pages/Admin'));

const TABS = [
  { path: '/mapa', label: 'Ver un lugar', icon: 'M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z' },
  { path: '/transmitir', label: 'Transmitir', icon: 'M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z' },
  { path: '/monedero', label: 'Monedero', icon: 'M21 7H5a1 1 0 0 1 0-2h14V3H5a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h16V7zm-3 8a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z' },
  { path: '/historial', label: 'Historial', icon: 'M13 3a9 9 0 1 0 8.9 10h-2A7 7 0 1 1 13 5v3l4-4-4-4v3zm-1 5v5l4 2.5.8-1.3-3.3-2V8H12z' },
];

export default function App() {
  const { ready, user, wallet, toasts, online, service } = useStore();
  const route = useRoute();

  if (!ready) return <div className="splash" aria-label="Cargando ViewIT" />;
  if (!user) return (
    <>
      <Login />
      <Toasts toasts={toasts} />
    </>
  );

  // Hay que aceptar las reglas vigentes antes de usar la app
  if ((user.rules_version_accepted ?? 0) < RULES_VERSION)
    return (
      <>
        <RulesGate />
        <Toasts toasts={toasts} />
      </>
    );

  const inRoom = route.startsWith('/sala/');
  const tabs = user.role === 'admin' ? [...TABS, { path: '/admin', label: 'Admin', icon: 'M12 1 3 5v6c0 5.5 3.8 10.7 9 12 5.2-1.3 9-6.5 9-12V5l-9-4z' }] : TABS;

  let page;
  if (inRoom) page = <Room id={route.slice(6)} />;
  else if (route.startsWith('/transmitir')) page = <Streamer />;
  else if (route.startsWith('/monedero')) page = <Wallet />;
  else if (route.startsWith('/historial')) page = <History />;
  else if (route.startsWith('/admin') && user.role === 'admin') page = <Admin />;
  else if (route.startsWith('/reglas')) page = <RulesPage />;
  else page = <MapPage />;

  return (
    <div className={`app ${inRoom ? 'app-room' : ''}`}>
      {!inRoom && (
        <header className="topbar">
          <span className="brand">
            <svg viewBox="0 0 512 512" width="26" height="26" aria-hidden="true">
              <circle cx="256" cy="256" r="150" fill="none" stroke="currentColor" strokeWidth="44" />
              <circle cx="256" cy="256" r="70" fill="currentColor" />
            </svg>
            ViewIT
          </span>
          {service.on && (
            <span className={`pill ${service.paused ? 'pill-paused' : 'pill-live'}`}>{service.paused ? 'PAUSADO' : 'EN SERVICIO'}</span>
          )}
          <button className="balance" onClick={() => navigate('/monedero')} aria-label="Ver mi saldo">
            {cup(wallet.balance_cents)}
          </button>
        </header>
      )}
      {!online && <div className="offline">Sin conexión. Se reconecta solo cuando vuelva la señal.</div>}
      <main className="page">
        <Suspense fallback={<div className="center-page muted">Cargando…</div>}>{page}</Suspense>
      </main>
      {!inRoom && (
        <nav className="tabs" aria-label="Secciones">
          {tabs.map((t) => (
            <a key={t.path} href={`#${t.path}`} className={route.startsWith(t.path) ? 'on' : ''} aria-current={route.startsWith(t.path) ? 'page' : undefined}>
              <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                <path d={t.icon} fill="currentColor" />
              </svg>
              {t.label}
            </a>
          ))}
        </nav>
      )}
      <IncomingRequest />
      <WaitingRequest />
      <Announcements />
      <Toasts toasts={toasts} />
    </div>
  );
}

function Toasts({ toasts }: { toasts: { id: number; text: string; kind: string }[] }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}
