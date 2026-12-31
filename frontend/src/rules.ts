// Reglas de uso de ViewIT. Si cambias este texto, sube RULES_VERSION aquí Y en
// backend/src/moderation.ts: todos tendrán que aceptarlas otra vez.
export const RULES_VERSION = 1;

export const RULES: { title: string; items: string[] }[] = [
  {
    title: 'Para qué sirve ViewIT',
    items: [
      'Para ver lugares en vivo: colas y tiendas, ferias, algo que vas a comprar, una casa o un carro, zonas turísticas, eventos de trabajo y eventos familiares o privados con permiso del dueño.',
    ],
  },
  {
    title: 'Está prohibido',
    items: [
      'Contenido sexual de cualquier tipo.',
      'Espiar, seguir o vigilar a una persona, aunque sea en la calle.',
      'Filmar dentro de casas, patios o locales sin permiso de quien vive o trabaja allí.',
      'Pedir o transmitir algo distinto de lo que dice el pedido.',
      'Engañar con los pagos o con lo que se muestra.',
    ],
  },
  {
    title: 'Supervisión',
    items: [
      'Las transmisiones pueden ser supervisadas por el administrador mientras ocurren, para comprobar que se cumplen estas reglas.',
      'Los pedidos con palabras sospechosas se rechazan o se marcan para revisarlos.',
      'Si te piden algo prohibido, rechaza el pedido y repórtalo.',
    ],
  },
  {
    title: 'Si se incumplen',
    items: [
      'Si se comprueba mal uso, la cuenta se bloquea y el saldo queda retenido mientras se revisa el caso.',
      'Lo cobrado por transmisiones prohibidas se devuelve a quien pagó.',
      'Esto vale igual para quien pide y para quien transmite.',
    ],
  },
];

/** Versión de una línea, para la franja plegada en Transmitir. */
export const REMINDER_SHORT = 'Prohibido: contenido sexual y espiar a personas';

/** Recordatorio corto que se ve en Transmitir y en cada pedido. */
export const REMINDER = 'Prohibido el contenido sexual y espiar o seguir a personas. Si te lo piden, rechaza y reporta.';
