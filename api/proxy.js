// Coach proxy: guarda la API key de Gemini fuera del navegador.
//
// Variables de entorno (Vercel):
//   GEMINI_API_KEY  (obligatoria)
//   GEMINI_MODEL    (opcional) lista separada por comas, en orden de preferencia.
//                   Por defecto usa los alias "latest" de Google, que apuntan siempre
//                   al Flash vigente, para que la app no se rompa cuando Google apague
//                   un modelo viejo (como pasó con gemini-2.5-flash).

const MODELS = (process.env.GEMINI_MODEL || 'gemini-flash-latest,gemini-flash-lite-latest')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const API = 'https://generativelanguage.googleapis.com/v1beta/models';

// Prueba cada modelo en orden. Si uno no existe (404) o está saturado (429/5xx),
// pasa al siguiente.
async function callGemini(body) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('Falta GEMINI_API_KEY en el servidor');
  let lastError = 'Sin modelos configurados';
  for (const model of MODELS) {
    const r = await fetch(`${API}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
    });
    if (r.ok) return { data: await r.json(), model };
    const text = await r.text();
    console.error(`Gemini ${model} -> ${r.status}: ${text.slice(0, 500)}`);
    lastError = `Gemini ${model} respondió ${r.status}`;
    if (r.status === 404 || r.status === 429 || r.status >= 500) continue;
    break; // 400/401/403: el problema no se arregla cambiando de modelo
  }
  throw new Error(lastError);
}

function replyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;

  // Salud: GET /api/proxy?action=ping
  if (action === 'ping') return res.status(200).json({ ok: true, models: MODELS });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });

  // Chat / texto. Body: { message, system?, history?, json? }
  //   history: [{ role: 'user' | 'model', parts: [{ text }] }]
  //   json: true pide la respuesta en JSON puro.
  if (!action || action === 'chat') {
    try {
      const { message, system, history, json } = req.body || {};
      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: 'Falta el mensaje' });
      }
      const body = {
        contents: [...(Array.isArray(history) ? history : []), { role: 'user', parts: [{ text: message }] }],
      };
      if (system) body.systemInstruction = { parts: [{ text: String(system) }] };
      if (json) body.generationConfig = { responseMimeType: 'application/json' };
      const { data, model } = await callGemini(body);
      return res.status(200).json({ reply: replyText(data) || 'Sin respuesta', model });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // Foto de comida. Body: el request de Gemini tal cual ({ contents: [...] }).
  if (action === 'analizar-foto') {
    try {
      const { data } = await callGemini(req.body);
      return res.status(200).json(data);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // Las acciones viejas de Supabase (comidas, agua, hábitos) se retiraron:
  // el proyecto de Supabase quedó pausado y la app nueva guarda los datos en el teléfono.
  return res.status(410).json({ error: 'Acción retirada o no reconocida' });
}
