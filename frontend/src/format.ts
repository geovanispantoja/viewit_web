// Textos y formatos que se repiten en toda la app

const num = new Intl.NumberFormat('es', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

/** 1250 → "12,50 CUP" ; 1000 → "10 CUP" */
export function cup(cents: number | null | undefined) {
  return `${num.format((cents ?? 0) / 100)} CUP`;
}
export function usd(cents: number) {
  return `${num.format(cents / 100)} USD`;
}
/** "12,5" o "12.5" → 1250 centavos. Devuelve NaN si no es un número. */
export function toCents(text: string) {
  const n = Number(text.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

export const CATEGORY_LABELS: Record<string, string> = {
  cola_tienda: 'Cola o tienda',
  feria: 'Feria',
  compraventa: 'Ver algo que voy a comprar',
  inmueble_vehiculo: 'Casa o vehículo',
  turismo: 'Lugar o zona turística',
  evento_laboral: 'Evento de trabajo',
  evento_privado: 'Evento familiar o privado (con permiso)',
};

export const QUALITY_LABELS: Record<string, string> = {
  auto: 'Auto',
  audio: 'Solo audio',
  '144p': '144p',
  '240p': '240p',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
};

export const END_REASONS: Record<string, string> = {
  cliente_termino: 'El cliente terminó la transmisión',
  transmisor_termino: 'El transmisor terminó la transmisión',
  saldo_agotado: 'Se acabó el saldo',
  transmisor_desconectado: 'El transmisor perdió la conexión',
  cliente_desconectado: 'El cliente perdió la conexión',
  no_empezo: 'La transmisión no llegó a empezar',
  admin: 'La cortó el administrador',
  cuenta_bloqueada: 'Se bloqueó una de las cuentas',
};

export const LEDGER_LABELS: Record<string, string> = {
  topup: 'Recarga',
  hold: 'Retenido para un pedido',
  release: 'Devuelto',
  charge: 'Minuto de transmisión',
  earning: 'Ganancia por transmitir',
  withdrawal: 'Retiro a tarjeta',
  withdrawal_refund: 'Retiro rechazado: devuelto',
  adjustment: 'Ajuste',
};

export const STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  approved: 'Aprobada',
  rejected: 'Rechazada',
  paid: 'Pagado',
};

export const REPORT_REASONS: Record<string, string> = {
  persona_vigilada: 'Me pidieron vigilar o seguir a una persona',
  contenido_sexual: 'Contenido sexual',
  fraude: 'Fraude o engaño',
  acoso: 'Acoso o insultos',
  fuera_de_categoria: 'No era lo que se pidió',
  otro: 'Otro motivo',
};

export function when(iso: string) {
  return new Date(iso).toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function mmss(totalSec: number) {
  const s = Math.max(0, Math.floor(totalSec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
