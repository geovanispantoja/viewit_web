import { useEffect, useState } from 'react';
import { get, post } from '../api';
import { useBus, useStore } from '../store';

interface Announcement {
  id: string;
  title: string;
  body: string;
  created_at: string;
}

/** Avisos del administrador: se muestran uno a uno hasta que la persona toca "Entendido". */
export default function Announcements() {
  const { user } = useStore();
  const [list, setList] = useState<Announcement[]>([]);

  useEffect(() => {
    if (user) get<Announcement[]>('/api/announcements').then(setList).catch(() => {});
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useBus<Announcement>('announcement', (a) => setList((l) => (l.some((x) => x.id === a.id) ? l : [...l, a])));

  const a = list[0];
  if (!a) return null;

  async function ok() {
    setList((l) => l.slice(1));
    post(`/api/announcements/${a.id}/read`).catch(() => {});
  }

  return (
    <div className="modal-back">
      <div className="modal announcement" role="alertdialog" aria-modal="true" aria-labelledby="ann-title">
        <p className="muted small">Aviso de ViewIT{list.length > 1 ? ` (1 de ${list.length})` : ''}</p>
        <h2 id="ann-title">{a.title}</h2>
        <p className="ann-body">{a.body}</p>
        <button className="btn btn-primary btn-block" onClick={ok}>
          Entendido
        </button>
      </div>
    </div>
  );
}
