import { HttpError } from './auth.js';
import { getSetting, one, tx } from './db.js';
import { notify } from './realtime.js';
import { credit } from './wallet.js';
import { pushTo } from './push.js';

/** Aprueba una recarga y acredita los CUP. adminId = null cuando la aprueba el SMS. */
export async function approveTopup(topupId: string, adminId: string | null, note?: string) {
  const t = await approveTopupTx(topupId, adminId, note);
  await pushTo(t.user_id, {
    title: 'Tu recarga ya está en el saldo',
    body: `Se acreditaron ${(t.credited_cents / 100).toLocaleString('es')} CUP.`,
    url: '/#/monedero',
    tag: `recarga-${t.id}`,
  }).catch(() => 0);
  return t;
}

async function approveTopupTx(topupId: string, adminId: string | null, note?: string) {
  return tx(async (c) => {
    const t = await one(`SELECT * FROM topups WHERE id = $1 FOR UPDATE`, [topupId], c);
    if (!t) throw new HttpError(404, 'no_existe');
    if (t.status !== 'pending') throw new HttpError(409, 'ya_revisada');

    let rate = 1;
    if (t.currency === 'USD') rate = Number(await getSetting<number>('usd_cup_rate', c));
    const credited = Math.round(t.amount_cents * rate);

    const upd = await one(
      `UPDATE topups SET status = 'approved', rate_used = $2, credited_cents = $3, reviewed_by = $4,
              review_note = $5, auto_matched = $6, reviewed_at = now()
        WHERE id = $1 RETURNING *`,
      [topupId, rate, credited, adminId, note ?? null, adminId === null],
      c,
    );
    await credit(c, t.user_id, credited, 'topup', { type: 'topup', id: t.id });
    await notify(t.user_id, 'topup:updated', upd, c);
    return upd;
  });
}

export async function rejectTopup(topupId: string, adminId: string, note?: string) {
  return tx(async (c) => {
    const t = await one(
      `UPDATE topups SET status = 'rejected', reviewed_by = $2, review_note = $3, reviewed_at = now()
        WHERE id = $1 AND status = 'pending' RETURNING *`,
      [topupId, adminId, note ?? null],
      c,
    );
    if (!t) throw new HttpError(409, 'ya_revisada');
    await notify(t.user_id, 'topup:updated', t, c);
    return t;
  });
}

/**
 * Lee un SMS de confirmación de Transfermóvil y saca monto y número de transacción.
 * ⚠ Formato a confirmar con SMS reales del teléfono de la plataforma: ajustar las
 * expresiones si ETECSA/BANDEC/BPA cambian el texto. Ejemplo esperado:
 *   "El titular del telefono 5XXXXXXX le ha realizado una transferencia a la cuenta
 *    9205XXXXXXXXXXXX de 500.00 CUP. Nro. Transaccion TMW123456789."
 */
export function parseTransfermovilSms(body: string): { amountCents: number; reference: string } | null {
  const text = body.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // quita tildes
  const amount = text.match(/de\s+([\d.,]+)\s*CUP/i);
  const ref = text.match(/Nro\.?\s*(?:de\s+)?Transaccion\s*:?\s*([A-Z0-9]+)/i);
  if (!amount || !ref) return null;
  // "1,500.00" o "1500.00" o "1500,00"
  let n = amount[1];
  if (/,\d{2}$/.test(n)) n = n.replace(/\./g, '').replace(',', '.');
  else n = n.replace(/,/g, '');
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return null;
  return { amountCents: Math.round(value * 100), reference: ref[1].toUpperCase() };
}

/** Guarda el SMS y, si coincide con una recarga pendiente (referencia + monto), la aprueba sola. */
export async function handleIncomingSms(sender: string | undefined, body: string) {
  const parsed = parseTransfermovilSms(body);
  const row = await one(
    `INSERT INTO sms_inbox (sender, body, parsed_amount, parsed_reference) VALUES ($1,$2,$3,$4) RETURNING id`,
    [sender ?? null, body, parsed?.amountCents ?? null, parsed?.reference ?? null],
  );
  if (!parsed) return { matched: false, reason: 'no_se_pudo_leer' };

  const t = await one(
    `SELECT id, amount_cents FROM topups
      WHERE method = 'transfermovil' AND status = 'pending' AND upper(reference) = $1`,
    [parsed.reference],
  );
  if (!t) return { matched: false, reason: 'sin_recarga_pendiente', parsed };
  if (t.amount_cents !== parsed.amountCents) return { matched: false, reason: 'monto_distinto', parsed };

  await approveTopup(t.id, null, 'aprobada por SMS');
  await one(`UPDATE sms_inbox SET matched_topup_id = $2 WHERE id = $1 RETURNING id`, [row.id, t.id]);
  return { matched: true, topup_id: t.id };
}
