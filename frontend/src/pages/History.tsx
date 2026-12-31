import { useEffect, useState } from 'react';
import { get } from '../api';
import { CATEGORY_LABELS, cup, END_REASONS, when } from '../format';
import { navigate } from '../store';

interface Item {
  id: string;
  status: string;
  minutes_charged: number;
  charged_cents: number;
  created_at: string;
  end_reason: string | null;
  category: string;
  description: string;
  my_role: 'client' | 'streamer';
  other_name: string;
}

export default function History() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<Item[]>('/api/sessions').then(setItems).catch((e) => setError(e.message));
  }, []);

  if (error) return <p className="error pad">{error}</p>;
  if (!items) return <p className="muted pad">Cargando…</p>;
  if (!items.length)
    return (
      <div className="center-page">
        <p className="muted">Aquí verás cada video que pidas o transmitas.</p>
        <button className="btn btn-primary" onClick={() => navigate('/mapa')}>
          Buscar un lugar en el mapa
        </button>
      </div>
    );

  return (
    <ul className="history">
      {items.map((i) => (
        <li key={i.id}>
          <button onClick={() => navigate(`/sala/${i.id}`)}>
            <span className="h-who">
              {i.my_role === 'client' ? `Le pediste a ${i.other_name}` : `Transmitiste para ${i.other_name}`}
            </span>
            <span className="h-what">
              {CATEGORY_LABELS[i.category]}: {i.description}
            </span>
            <span className="h-meta muted">
              {when(i.created_at)}. {i.status === 'ended' ? (END_REASONS[i.end_reason ?? ''] ?? 'Terminada') : 'En curso'}
            </span>
            <strong className={i.my_role === 'client' ? 'neg' : 'pos'}>
              {i.minutes_charged} min, {cup(i.charged_cents)}
            </strong>
          </button>
        </li>
      ))}
    </ul>
  );
}
