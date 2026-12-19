import { timingSafeEqual, createHash } from 'node:crypto';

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

// Para el chat se prefiere el modelo "lite", que responde mucho más rápido.
const CHAT_MODELS = (process.env.GEMINI_CHAT_MODEL || 'gemini-flash-lite-latest,gemini-flash-latest')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const API = 'https://generativelanguage.googleapis.com/v1beta/models';

// ── Supabase (sincronización de la app) ──
//   SUPABASE_URL          https://xxxx.supabase.co
//   SUPABASE_SECRET_KEY   clave secreta (sb_secret_...) o service_role. Nunca va al navegador.
//   COACH_PIN             PIN que pide la app para leer/escribir tus datos.

function pinOk(req) {
  const expected = process.env.COACH_PIN;
  const given = req.headers['x-coach-pin'];
  if (!expected || typeof given !== 'string') return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

async function supa(path, init = {}) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY;
  if (!url || !key) throw new Error('Falta configurar la base de datos en el servidor');
  const headers = { 'Content-Type': 'application/json', apikey: key, ...(init.headers || {}) };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`; // claves JWT antiguas
  const r = await fetch(`${url.replace(/\/$/, '')}/rest/v1/${path}`, { ...init, headers });
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// Prueba cada modelo en orden. Si uno no existe (404) o está saturado (429/5xx),
// pasa al siguiente.
async function callGemini(body, opts = {}) {
  const method = opts.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('Falta GEMINI_API_KEY en el servidor');
  let lastError = 'Sin modelos configurados';
  // Cada modelo se intenta hasta 2 veces (Google a veces responde 503 "ocupado")
  // y con un límite de 25 s para no dejar la app colgada.
  const attempts = (opts.models || MODELS).flatMap((m) => [m, m]);
  for (let i = 0; i < attempts.length; i++) {
    const model = attempts[i];
    if (i > 0) await new Promise((z) => setTimeout(z, 800));
    let r;
    try {
      r = await fetch(`${API}/${model}:${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
      });
    } catch (e) {
      lastError = `Gemini ${model} no respondió a tiempo`;
      continue;
    }
    if (r.ok) return opts.stream ? { response: r, model } : { data: await r.json(), model };
    const text = await r.text();
    console.error(`Gemini ${model} -> ${r.status}: ${text.slice(0, 500)}`);
    lastError = `Gemini ${model} respondió ${r.status}`;
    if (r.status === 400 && body.generationConfig?.thinkingConfig) {
      // el modelo no acepta ese nivel de razonamiento: repetir sin él
      body = { ...body, generationConfig: { ...body.generationConfig, thinkingConfig: undefined } };
      i--; continue;
    }
    if (r.status === 404) { i += i % 2 === 0 ? 1 : 0; continue; } // no existe: no reintentar ese modelo
    if (r.status === 429 || r.status >= 500) continue;
    break; // 400/401/403: el problema no se arregla cambiando de modelo
  }
  throw new Error(lastError);
}

function replyText(data, raw = false) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const t = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('');
  return raw ? t : t.trim();
}

// ── Almacenamiento: Redis (Upstash, creado desde Vercel → Storage) o Supabase ──
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_KEY = 'coach_data:main';

async function redis(cmd, body) {
  const r = await fetch(`${REDIS_URL.replace(/\/$/, '')}/${cmd}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    body,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(`Redis: ${d.error || r.status}`);
  return d.result;
}

const store = {
  async get() {
    if (REDIS_URL && REDIS_TOKEN) {
      const v = await redis(`get/${REDIS_KEY}`);
      return v ? JSON.parse(v) : { data: null, updated_at: null };
    }
    const rows = await supa('coach_data?id=eq.main&select=data,updated_at');
    return rows && rows[0] ? rows[0] : { data: null, updated_at: null };
  },
  async put(data, updated_at) {
    if (REDIS_URL && REDIS_TOKEN) return redis(`set/${REDIS_KEY}`, JSON.stringify({ data, updated_at }));
    return supa('coach_data?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ id: 'main', data, updated_at }),
    });
  },
};

// ── Límite de uso de Gemini ──
// Sin el PIN correcto: RATE_LIMIT pedidos por hora por IP (40 por defecto) y
// RATE_LIMIT_DAY pedidos por día entre todos los anónimos (200 por defecto).
// Con el PIN (la app de mati): RATE_LIMIT_PIN por hora (400 por defecto).
// Si Redis no está configurado o falla, no bloquea.
const LIM_ANON = Number(process.env.RATE_LIMIT || 40);
const LIM_DAY = Number(process.env.RATE_LIMIT_DAY || 200);
const LIM_PIN = Number(process.env.RATE_LIMIT_PIN || 400);

async function hit(key, ttl) {
  const n = await redis(`incr/${key}`);
  if (n === 1) await redis(`expire/${key}/${ttl}`);
  return n;
}

async function overLimit(req) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const hour = Math.floor(Date.now() / 3600e3);
    if (pinOk(req)) return (await hit(`rl:pin:${hour}`, 3700)) > LIM_PIN ? 'Llegaste al límite de la hora, espera un rato' : null;
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'x').split(',')[0].trim();
    const id = createHash('sha256').update(ip).digest('hex').slice(0, 16);
    if ((await hit(`rl:ip:${id}:${hour}`, 3700)) > LIM_ANON) return 'Demasiados pedidos, intenta en un rato';
    const day = Math.floor(Date.now() / 864e5);
    if ((await hit(`rl:day:${day}`, 90000)) > LIM_DAY) return 'El coach llegó al límite de hoy';
    return null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-coach-pin');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;

  // Salud: GET /api/proxy?action=ping
  if (action === 'ping') return res.status(200).json({ ok: true, models: MODELS, chat: CHAT_MODELS });

  // Sincronización: un documento JSON con todos los datos de la app.
  if (action === 'sync-get' || action === 'sync-put') {
    if (!pinOk(req)) return res.status(401).json({ error: 'PIN incorrecto' });
    try {
      if (action === 'sync-get') return res.status(200).json(await store.get());
      if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
      const { data } = req.body || {};
      if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Faltan los datos' });
      const updated_at = new Date().toISOString();
      await store.put(data, updated_at);
      return res.status(200).json({ ok: true, updated_at });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });

  const limited = await overLimit(req);
  if (limited) return res.status(429).json({ error: limited });

  // Chat en vivo (streaming): devuelve el texto a medida que Gemini lo escribe.
  // Body: { message, system?, history? }. Usa razonamiento bajo para responder rápido.
  if (action === 'chat-stream') {
    let started = false;
    try {
      const { message, system, history } = req.body || {};
      if (!message || typeof message !== 'string') return res.status(400).json({ error: 'Falta el mensaje' });
      const body = {
        contents: [...(Array.isArray(history) ? history : []), { role: 'user', parts: [{ text: message }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
      };
      if (system) body.systemInstruction = { parts: [{ text: String(system) }] };
      const { response, model } = await callGemini(body, { stream: true, models: CHAT_MODELS });
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Model', model);
      res.status(200);
      started = true;
      const reader = response.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          try {
            const t = replyText(JSON.parse(line.slice(5)), true);
            if (t) res.write(t);
          } catch { /* fragmento incompleto */ }
        }
      }
      return res.end();
    } catch (error) {
      if (started) { res.write(`\n\n❌ ${error.message}`); return res.end(); }
      return res.status(500).json({ error: error.message });
    }
  }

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
      body.generationConfig = { thinkingConfig: { thinkingLevel: 'low' } };
      if (json) body.generationConfig.responseMimeType = 'application/json';
      const { data, model } = await callGemini(body, { models: CHAT_MODELS });
      return res.status(200).json({ reply: replyText(data) || 'Sin respuesta', model });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // Foto de comida. Body: el request de Gemini tal cual ({ contents: [...] }).
  if (action === 'analizar-foto') {
    try {
      const { data } = await callGemini({ ...req.body, generationConfig: { thinkingConfig: { thinkingLevel: 'low' }, ...(req.body?.generationConfig || {}) } });
      return res.status(200).json(data);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // Las acciones viejas de Supabase (comidas, agua, hábitos) se retiraron;
  // ahora todo va en sync-get / sync-put.
  return res.status(410).json({ error: 'Acción retirada o no reconocida' });
}
