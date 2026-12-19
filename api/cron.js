import { runPushCron } from './proxy.js';

// Recordatorio diario (ver vercel.json). Si CRON_SECRET existe, Vercel lo manda en el header Authorization.
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'No autorizado' });
  try {
    return res.status(200).json(await runPushCron());
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
