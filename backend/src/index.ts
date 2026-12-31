import { config } from './config.js';
import { pool } from './db.js';
import { runMigrations } from './migrate.js';
import { attachRealtime } from './realtime.js';
import { buildServer } from './server.js';

await runMigrations();
const app = await buildServer();
const rt = await attachRealtime(app.server);
await app.listen({ port: config.port, host: '0.0.0.0' });

const stop = async () => {
  await rt.close();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
