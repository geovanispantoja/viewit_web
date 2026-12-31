import { pool } from './db.js';

/** Uso: npm run make-admin -- 5XXXXXXX   (el usuario tiene que estar registrado) */
const phone = process.argv[2];
if (!phone) {
  console.error('Uso: npm run make-admin -- <telefono>');
  process.exit(1);
}
const r = await pool.query(`UPDATE users SET role = 'admin' WHERE phone = $1 RETURNING id, display_name`, [phone]);
console.log(r.rowCount ? `Ahora es admin: ${r.rows[0].display_name}` : 'No hay ningún usuario con ese teléfono');
await pool.end();
