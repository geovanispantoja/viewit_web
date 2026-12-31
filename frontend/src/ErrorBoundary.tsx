import { Component, type ReactNode } from 'react';

/** Si una pantalla falla, en vez de quedar en blanco muestra el error y deja volver. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    return (
      <div className="center-page crash">
        <h1>Algo falló en esta pantalla</h1>
        <p>Toca «Volver a cargar». Si se repite, mándale una captura de esto al administrador.</p>
        <pre>{e.message}</pre>
        <button className="btn primary" onClick={() => location.reload()}>
          Volver a cargar
        </button>
      </div>
    );
  }
}
