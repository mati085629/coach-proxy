import { timingSafeEqual, createHash } from 'node:crypto';

// Graba frases con la voz de Gemini para las meditaciones de la app (mati-coach/tools/voz).
// Usa la GEMINI_API_KEY del servidor, que nunca sale de aquí. Es una herramienta temporal para generar los audios,
// no la usa la app: solo responde a quien tenga el token cuyo SHA-256 está abajo, y deja de funcionar en EXPIRA.
// Las cuotas de Google son por modelo, así que grabar no gasta los pedidos del chat (que usa otros modelos).
const TOKEN_SHA256 = '1b25873682585f8fab64f585bd13dbbd52abf4b9ce8a7f23cb23fbdaf3963df0';
const EXPIRA = Date.parse('2027-01-12T00:00:00Z');
const MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];

export const config = { maxDuration: 60 };

function allowed(req) {
  const t = req.headers['x-voz-token'];
  if (typeof t !== 'string' || Date.now() > EXPIRA) return false;
  return timingSafeEqual(createHash('sha256').update(t).digest(), Buffer.from(TOKEN_SHA256, 'hex'));
}

// El audio viene en base64 dentro de un bloque { type: 'audio', data }.
export function findAudio(x) {
  if (!x || typeof x !== 'object') return null;
  if (x.type === 'audio' && typeof x.data === 'string') return x.data;
  for (const v of Object.values(x)) { const a = findAudio(v); if (a) return a; }
  return null;
}

// POST { text, style?, voice, model? } → audio WAV (24 kHz, mono)
export default async function handler(req, res) {
  if (!allowed(req)) return res.status(404).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
  const { text, style, voice, model = MODELS[0] } = req.body || {};
  if (typeof text !== 'string' || !text || text.length > 4000) return res.status(400).json({ error: 'Texto inválido' });
  if (!/^[A-Z][a-z]+$/.test(voice || '') || !MODELS.includes(model)) return res.status(400).json({ error: 'Voz o modelo inválido' });
  const content = { type: 'text', text };
  if (style) content.annotations = [{ type: 'speech_metadata', style: String(style).slice(0, 600) }];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ model, input: [{ type: 'user_input', content: [content] }], response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice }] } }),
      signal: AbortSignal.timeout(55000),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) return res.status(r.status === 429 ? 429 : 502).json({ error: `Gemini ${r.status}: ${String(d?.error?.message || '').slice(0, 500)}` });
    const audio = findAudio(d);
    if (!audio) return res.status(502).json({ error: 'Gemini no devolvió audio' });
    res.setHeader('Content-Type', 'audio/wav');
    // En pedazos: Vercel no deja mandar más de 4,5 MB de una sola vez.
    const buf = Buffer.from(audio, 'base64');
    res.status(200);
    for (let i = 0; i < buf.length; i += 256e3) res.write(buf.subarray(i, i + 256e3));
    return res.end();
  } catch (e) {
    return res.status(504).json({ error: `Gemini no respondió: ${e.name}` });
  }
}
