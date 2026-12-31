// Puente con la app Android (Capacitor). En el navegador todo esto queda apagado.
// La app carga esta misma web; aquí se usan sus plugins nativos:
// - GPS en segundo plano con una notificación fija ("ViewIT en servicio")
// - Notificaciones del teléfono para los pedidos (suenan aunque se use otra app)

const cap = (window as any).Capacitor;
export const isNative: boolean = !!cap?.isNativePlatform?.();

// La web no incluye @capacitor/core: se habla con los plugins por las funciones que inyecta
// la app (nativePromise para métodos normales, nativeCallback para los que avisan varias veces).
function plugin(name: string) {
  if (!isNative || typeof cap?.nativePromise !== 'function') return null;
  return new Proxy({} as Record<string, (opts?: any) => Promise<any>>, {
    get: (_t, method: string) => (opts?: any) => cap.nativePromise(name, method, opts ?? {}),
  });
}
const BG = plugin('BackgroundGeolocation');
const LN = plugin('LocalNotifications');

export interface NativePos {
  lat: number;
  lng: number;
  accuracy: number;
}

/** Empieza a seguir el GPS aunque la app quede en segundo plano. Devuelve el id para pararlo. */
export async function startNativeLocation(onPos: (p: NativePos) => void, onError: (msg: string) => void): Promise<string | null> {
  if (!BG) return null;
  await ensureNotificationPermission(); // Android 13+ la pide para la notificación fija
  // addWatcher avisa en cada lectura del GPS: va por nativeCallback, que devuelve el id del vigilante
  return cap.nativeCallback(
    'BackgroundGeolocation',
    'addWatcher',
    {
      backgroundTitle: 'ViewIT: estás EN SERVICIO',
      backgroundMessage: 'Te avisamos cuando alguien te pida un video. Toca para abrir ViewIT.',
      requestPermissions: true,
      stale: false,
      distanceFilter: 0,
    },
    (location: any, error: any) => {
      if (error) {
        if (error.code === 'NOT_AUTHORIZED')
          onError('ViewIT no tiene permiso de ubicación. Actívalo en Ajustes › Apps › ViewIT › Permisos.');
        else onError('No se pudo leer el GPS. Activa la ubicación del teléfono.');
        return;
      }
      if (location) onPos({ lat: location.latitude, lng: location.longitude, accuracy: location.accuracy ?? 50 });
    },
  );
}

export async function stopNativeLocation(id: string | null) {
  if (BG && id) await BG.removeWatcher({ id }).catch(() => {});
}

let channelReady = false;
let notifId = 1;

async function ensureNotificationPermission() {
  if (!LN) return false;
  try {
    let p = await LN.checkPermissions();
    if (p.display !== 'granted') p = await LN.requestPermissions();
    if (!channelReady) {
      await LN.createChannel({
        id: 'pedidos',
        name: 'Pedidos de video',
        description: 'Avisa cuando alguien te pide transmitir',
        importance: 5, // máxima: suena y aparece arriba de la pantalla
        visibility: 1,
        vibration: true,
        lights: true,
        lightColor: '#F4A300',
      });
      await LN.createChannel({ id: 'general', name: 'Avisos de ViewIT', importance: 4, visibility: 1, vibration: true });
      channelReady = true;
    }
    return p.display === 'granted';
  } catch {
    return false;
  }
}

/** Notificación del teléfono (pedido, aviso del admin, recarga…). */
export async function nativeNotify(n: { title: string; body: string; urgent?: boolean }) {
  if (!LN) return;
  if (!(await ensureNotificationPermission())) return;
  await LN.schedule({
    notifications: [
      {
        id: notifId++,
        title: n.title,
        body: n.body,
        channelId: n.urgent ? 'pedidos' : 'general',
        smallIcon: 'ic_stat_viewit',
        iconColor: '#F4A300',
        autoCancel: true,
      },
    ],
  }).catch(() => {});
}

// ── Avisos de pedidos desde Java (app 1.0.6 en adelante) ──
// Con la app en segundo plano Android congela la página; el plugin nativo pregunta al servidor
// cada pocos segundos y muestra la notificación del pedido aunque la página no corra.
const PEDIDOS = plugin('ViewitPedidos');
export const hasNativePedidos: boolean = !!PEDIDOS && !!cap?.isPluginAvailable?.('ViewitPedidos');

export async function startNativePedidos(token: string | null) {
  if (!hasNativePedidos || !token) return;
  await PEDIDOS!.start({ url: location.origin, token }).catch(() => {});
  // Una vez: pedir que Android no duerma a ViewIT por ahorro de batería
  try {
    const { unrestricted } = await PEDIDOS!.batteryStatus();
    if (!unrestricted && localStorage.getItem('viewit_battery_asked') !== '1') {
      localStorage.setItem('viewit_battery_asked', '1');
      await PEDIDOS!.askBatteryExemption();
    }
  } catch {
    /* sin datos de batería */
  }
}

export async function stopNativePedidos() {
  if (hasNativePedidos) await PEDIDOS!.stop().catch(() => {});
}

/** true si Android puede dormir a ViewIT (ahorro de batería activo). null si no se sabe. */
export async function batteryRestricted(): Promise<boolean | null> {
  if (!hasNativePedidos) return null;
  try {
    return !(await PEDIDOS!.batteryStatus()).unrestricted;
  } catch {
    return null;
  }
}

export async function askBatteryExemption() {
  if (hasNativePedidos) await PEDIDOS!.askBatteryExemption().catch(() => {});
}
