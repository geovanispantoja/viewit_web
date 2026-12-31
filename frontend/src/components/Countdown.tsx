import { useEffect, useState } from 'react';

/** Segundos que faltan para `deadline` (milisegundos del reloj de este teléfono). */
export function useSecondsLeft(deadline: number | null | undefined) {
  const calc = () => (deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : 0);
  const [left, setLeft] = useState(calc);
  useEffect(() => {
    setLeft(calc());
    const t = setInterval(() => setLeft(calc()), 1000);
    return () => clearInterval(t);
  }, [deadline]); // eslint-disable-line react-hooks/exhaustive-deps
  return left;
}

/** Anillo que se vacía con el tiempo. */
export function Ring({ left, total }: { left: number; total: number }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const frac = total ? left / total : 0;
  return (
    <svg className="ring" viewBox="0 0 64 64" width="64" height="64" aria-label={`Quedan ${left} segundos`}>
      <circle cx="32" cy="32" r={r} className="ring-bg" />
      <circle cx="32" cy="32" r={r} className="ring-fg" strokeDasharray={c} strokeDashoffset={c * (1 - frac)} />
      <text x="32" y="38" textAnchor="middle">
        {left}
      </text>
    </svg>
  );
}
