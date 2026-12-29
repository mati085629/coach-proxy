import { timingSafeEqual, createHash } from 'node:crypto';
import * as webpush from 'web-push';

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

// ── Cuenta de la app (Supabase Auth del proyecto mati-coach) ──
// La app manda "Authorization: Bearer <token de sesión>". Lo verificamos con Supabase y nos da el id del usuario.
// La URL y la clave publicable son públicas (las usa la app); se pueden cambiar con APP_SUPABASE_URL / APP_SUPABASE_KEY.
const APP_SB_URL = process.env.APP_SUPABASE_URL || 'https://vuittdesxmbcixshdppx.supabase.co';
const APP_SB_KEY = process.env.APP_SUPABASE_KEY || 'sb_publishable_ptWwBI4k8XcDTKxetw9G1w_xjmBJO_v';
const userCache = new Map();
export async function appUser(req) {
  const h = String(req.headers.authorization || '');
  if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(h)) return null;
  const tok = h.slice(7);
  const c = userCache.get(tok);
  if (c && c.exp > Date.now()) return c.user;
  try {
    const r = await fetch(`${APP_SB_URL}/auth/v1/user`, { headers: { apikey: APP_SB_KEY, Authorization: h } });
    if (!r.ok) return null;
    const u = await r.json();
    if (!u || !/^[0-9a-f-]{36}$/.test(u.id)) return null;
    const user = { id: u.id };
    if (userCache.size > 200) userCache.clear();
    userCache.set(tok, { user, exp: Date.now() + 5 * 60e3 });
    return user;
  } catch { return null; }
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

// ── Respaldos automáticos (solo con Redis) ──
// Antes de cada guardado copia lo que había: uno por hora (se guarda 3 días) y uno por día (se guarda 45 días).
async function backup() {
  if (!REDIS_URL || !REDIS_TOKEN) return;
  const iso = new Date().toISOString();
  const h = `${REDIS_KEY}:bk:h:${iso.slice(0, 13)}`, d = `${REDIS_KEY}:bk:d:${iso.slice(0, 10)}`;
  const [eh, ed] = await Promise.all([redis(`exists/${h}`), redis(`exists/${d}`)]);
  if (eh && ed) return;
  const cur = await redis(`get/${REDIS_KEY}`);
  if (!cur) return;
  if (!eh) await redis(`set/${h}?EX=${3 * 86400}`, cur);
  if (!ed) await redis(`set/${d}?EX=${45 * 86400}`, cur);
}
export function counts(data) {
  const d = data || {};
  const len = (x) => (Array.isArray(x) ? x.length : 0);
  return {
    entrenos: len(d.workouts), rutinas: len(d.routines), conversaciones: len(d.chats),
    mensajes: (d.chats || []).reduce((a, c) => a + len(c && c.msgs), 0),
    diasComida: Object.keys(d.meals || {}).length, habitos: len(d.habits), recetas: len(d.recipes),
  };
}
async function listBackups() {
  if (!REDIS_URL || !REDIS_TOKEN) return [];
  const keys = (await redis(`keys/${REDIS_KEY}:bk:*`)) || [];
  keys.sort().reverse();
  const out = [];
  for (const k of keys.slice(0, 40)) {
    const v = await redis(`get/${k}`);
    if (!v) continue;
    const j = JSON.parse(v);
    out.push({ k: k.slice(REDIS_KEY.length + 1), updated_at: j.updated_at, bytes: v.length, ...counts(j.data) });
  }
  return out;
}

// ── Notificaciones push (llegan con la app cerrada) ──
// Las llaves VAPID se crean solas la primera vez y se guardan en Redis.
// Las suscripciones (una por celular) se guardan en push:subs, protegidas con el PIN.
async function vapid() {
  let v = await redis('get/push:vapid');
  if (v) return JSON.parse(v);
  const k = webpush.generateVAPIDKeys();
  await redis('set/push:vapid', JSON.stringify(k));
  v = await redis('get/push:vapid'); // por si otro pedido la creó al mismo tiempo
  return JSON.parse(v);
}
// Sin cuenta (sistema viejo con PIN): push:subs. Con cuenta: push:subs:u:<id>, y la lista de cuentas en push:users.
const subsKey = (uid) => (uid ? `push:subs:u:${uid}` : 'push:subs');
async function getSubs(uid) { const v = await redis(`get/${subsKey(uid)}`); return v ? JSON.parse(v) : []; }
async function setSubs(list, uid) { return redis(`set/${subsKey(uid)}`, JSON.stringify(list)); }
async function getUsers() { const v = await redis('get/push:users'); return v ? JSON.parse(v) : []; }
async function addUser(uid) { const l = await getUsers(); if (!l.includes(uid)) { l.push(uid); await redis('set/push:users', JSON.stringify(l.slice(-50))); } }

export async function sendPush(payload, subs, uid) {
  const k = await vapid();
  webpush.setVapidDetails('https://mati-coach.vercel.app', k.publicKey, k.privateKey);
  subs = subs || (await getSubs(uid));
  const keep = [];
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 6 * 3600 }); sent++; keep.push(s); }
    catch (e) { if (e.statusCode !== 404 && e.statusCode !== 410) keep.push(s); }
  }
  if (keep.length !== subs.length) await setSubs(keep, uid);
  return { sent, total: subs.length };
}

// Fecha y hora en Colombia.
function bogota(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { key: `${p.year}-${p.month}-${p.day}`, wd: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday), hour: +p.hour };
}

// ── Avisos del día ──
// El cron corre varias veces al día (vercel.json). Según la hora de Colombia elige el "turno"
// y arma un aviso con los datos sincronizados. Si no hace falta avisar, no manda nada.
// Tipos (se pueden apagar desde la app: settings.pushOff): manana, agua, comida, entreno, habitos, resumen.
const SLOTS = { 7: 'manana', 10: 'agua1', 13: 'almuerzo', 15: 'agua2', 17: 'entreno', 19: 'resumen', 20: 'cena', 21: 'noche' };
const SLOT_TYPE = { manana: 'manana', agua1: 'agua', agua2: 'agua', almuerzo: 'comida', cena: 'comida', entreno: 'entreno', resumen: 'resumen', noche: 'habitos' };
const pick = (arr, seed) => arr[Math.abs(seed) % arr.length];
const r1 = (n) => Math.round(n * 10) / 10;

export function dayStats(data, now = new Date()) {
  const t = bogota(now);
  const keyOf = (ms) => bogota(new Date(ms)).key;
  const ws = Array.isArray(data.workouts) ? data.workouts : [];
  const days = new Set(ws.map((w) => keyOf(w.start)));
  const weekKeys = [];
  for (let i = 0; i <= t.wd; i++) weekKeys.push(bogota(new Date(now.getTime() - i * 864e5)).key);
  const done = weekKeys.filter((k) => days.has(k)).length;
  const target = (data.profile && +data.profile.dias) || 4;
  const need = target - done;
  const left = 7 - t.wd; // días que quedan contando hoy
  const rs = Array.isArray(data.routines) ? data.routines : [];
  let last = null;
  for (let i = ws.length - 1; i >= 0; i--) if (ws[i].routineId) { last = ws[i].routineId; break; }
  const next = rs.length ? rs[(rs.findIndex((r) => r.id === last) + 1) % rs.length] : null;
  const lastStart = ws.reduce((m, w) => Math.max(m, w.start || 0), 0);
  const idle = lastStart ? Math.floor((now.getTime() - lastStart) / 864e5) : null;
  const g = data._goals || {};
  const water = ((data.water || {})[t.key] || 0) / 1000;
  const meals = (data.meals || {})[t.key] || [];
  const prot = meals.reduce((a, m) => a + (+m.prot || 0), 0);
  const kcal = meals.reduce((a, m) => a + (+m.cal || 0), 0);
  const hs = Array.isArray(data.habits) ? data.habits : [];
  const log = (data.habitLog || {})[t.key] || [];
  const pend = hs.filter((h) => log.indexOf(h.id) < 0);
  const weekWs = ws.filter((w) => weekKeys.includes(keyOf(w.start)));
  let vol = 0, sets = 0;
  weekWs.forEach((w) => (w.exercises || []).forEach((e) => (e.sets || []).forEach((st) => { if (st.kind !== 'C') { sets++; vol += (+st.a || 0) * (+st.b || 0); } })));
  return {
    t, trainedToday: days.has(t.key), done, target, need, left, next, idle,
    wGoal: +g.agua || 3, pGoal: +g.prot || 0, kGoal: +g.cal || +g.kcal || 0,
    water, prot, kcal, meals: meals.length, habits: hs.length, pend, vol: Math.round(vol), sets,
  };
}

export function buildReminder(data, slot, now = new Date()) {
  if (!data || !slot) return null;
  const off = (data.settings && Array.isArray(data.settings.pushOff)) ? data.settings.pushOff : [];
  // Metas guiadas: la primera meta activa en la que hoy no ha avanzado (la app manda { title, step, min, last }).
  const paso = off.includes('meta') ? null : (Array.isArray(data.plans) ? data.plans : []).find((p) => p && p.step && p.last !== bogota(now).key);
  if (slot === 'noche' && paso) {
    const n = off.includes('habitos') ? 0 : dayStats(data, now).pend.length;
    return { title: '🎯 Tu paso de hoy sigue ahí', body: `${paso.step} (${paso.min} min). Si está difícil, el coach te lo hace más pequeño.${n ? ` También te ${n === 1 ? 'falta 1 hábito' : `faltan ${n} hábitos`}.` : ''}`, url: '/', tag: slot };
  }
  if (slot === 'manana' && paso && off.includes('manana')) return { title: '🎯 Tu paso de hoy', body: `${paso.step} (${paso.min} min)`, url: '/', tag: slot };
  if (off.includes(SLOT_TYPE[slot])) return null;
  const s = dayStats(data, now);
  const seed = now.getUTCDate() + now.getUTCMonth() * 31;
  const trainDay = !s.trainedToday && s.need > 0 && s.need >= s.left - 1;
  const msg = (title, body) => ({ title, body, url: '/', tag: slot });

  if (slot === 'manana') {
    const hi = pick(['☀️ Buenos días, máquina', '☀️ Arrancamos', '☀️ Nuevo día, nueva versión', '☀️ A darle hoy'], seed);
    const plan = trainDay ? `Hoy toca ${s.next ? s.next.name : 'entrenar'}` : s.need <= 0 ? 'Semana de entrenos cumplida 🔥' : `Llevas ${s.done}/${s.target} entrenos esta semana${s.next ? `, el próximo es ${s.next.name}` : ''}`;
    const metas = [s.pGoal ? `${s.pGoal} g de proteína` : '', `${s.wGoal} L de agua`, s.habits ? `${s.habits} hábitos` : ''].filter(Boolean).join(', ');
    const lunes = s.t.wd === 0 ? ' ⚖️ Es lunes: pésate en ayunas y anótalo.' : '';
    return msg(hi, `${paso ? `🎯 Tu paso: ${paso.step} (${paso.min} min). ` : ''}${plan}. Meta de hoy: ${metas}.${lunes}`);
  }
  if (slot === 'agua1' && s.water < s.wGoal * 0.25) return msg('💧 Arranca con el agua', `Llevas ${r1(s.water)} L de ${s.wGoal} L. Tómate un vaso ya.`);
  if (slot === 'agua2' && s.water < s.wGoal * 0.5) return msg('💧 Vas corto de agua', `Llevas ${r1(s.water)} L y ya es media tarde. Te faltan ${r1(s.wGoal - s.water)} L.`);
  if (slot === 'almuerzo') {
    if (!s.meals) return msg('🍽️ ¿Ya almorzaste?', 'Regístralo con una foto y el coach te saca los macros.');
    if (s.pGoal && s.prot < s.pGoal * 0.35) return msg('🍗 Mete proteína al almuerzo', `Llevas ${Math.round(s.prot)} g de ${s.pGoal} g.`);
  }
  if (slot === 'entreno') {
    if (trainDay) return msg(pick(['💪 Hoy toca entrenar', '🏋️ Hora del gym', '💪 No lo dejes para mañana'], seed), `Llevas ${s.done}/${s.target} esta semana${s.next ? `. Te toca ${s.next.name}` : ''}.`);
    if (!s.trainedToday && s.idle !== null && s.idle >= 3) return msg('⏰ Llevas días sin entrenar', `Van ${s.idle} días desde tu último entreno. Aunque sea uno corto hoy.`);
  }
  if (slot === 'resumen' && s.t.wd === 6) {
    const ok = s.done >= s.target;
    return msg(ok ? '🏆 Semana cumplida' : '📊 Tu semana', `${s.done}/${s.target} entrenos, ${s.sets} series y ${s.vol.toLocaleString('es-CO')} kg de volumen. ${ok ? 'Así se hace.' : 'La próxima la cerramos completa.'}`);
  }
  if (slot === 'cena' && s.pGoal && s.prot < s.pGoal * 0.8 && s.meals) return msg('🍗 Te falta proteína', `Llevas ${Math.round(s.prot)} g de ${s.pGoal} g. Te faltan ${Math.round(s.pGoal - s.prot)} g para la cena.`);
  if (slot === 'noche' && s.habits) {
    if (s.pend.length) return msg('✅ Cierra el día', `${s.pend.length === 1 ? 'Te falta 1 hábito' : `Te faltan ${s.pend.length} hábitos`}: ${s.pend.slice(0, 3).map((h) => h.name).join(', ')}.`);
    return msg('🔥 Día completo', pick(['Cumpliste todos tus hábitos hoy. A descansar.', 'Todos los hábitos listos. Así se construye el físico.', 'Hábitos al 100%. Mañana igual.'], seed));
  }
  return null;
}

// ── Despedida de Upstash: los datos ya viven en Supabase ──
// La llama la app de la persona con su sesión. Borra la copia vieja solo si todo lo que tiene está en la cuenta de quien llama
// (o en sus respaldos, si lo borró después). A cualquier otra cuenta no le dice ni le borra nada.
function idsDe(d) {
  const ids = new Set();
  d = d || {};
  for (const t of ['workouts', 'routines', 'habits', 'recipes', 'customEx', 'chats', 'plans', 'mindful']) for (const x of d[t] || []) if (x && x.id) ids.add(`${t}|${x.id}`);
  for (const t of ['weights', 'measures']) for (const x of d[t] || []) if (x && x.date) ids.add(`${t}|${x.date}`);
  for (const [f, l] of Object.entries(d.meals || {})) for (const m of l || []) if (m) ids.add(`meals|${f}|${m.id}`);
  for (const [f, v] of Object.entries(d.water || {})) if (v) ids.add(`water|${f}`);
  for (const [f, l] of Object.entries(d.habitLog || {})) for (const h of l || []) ids.add(`habitLog|${f}|${h}`);
  return ids;
}
export function faltantes(vieja, cuentas) {
  const hay = new Set(cuentas.flatMap((d) => [...idsDe(d)]));
  const todos = [...idsDe(vieja)];
  const propia = todos.some((i) => /^(workouts|chats|routines)\|/.test(i) && hay.has(i));
  return { propia, faltan: todos.filter((i) => !hay.has(i)).length };
}
async function borraClaves(patron) {
  const ks = (await redis(`keys/${patron}`)) || [];
  for (const k of ks) await redis(`del/${encodeURIComponent(k)}`);
  return ks.length;
}
async function despedida(uid, auth) {
  const leer = async (ruta) => {
    const r = await fetch(`${APP_SB_URL}/rest/v1/${ruta}`, { headers: { apikey: APP_SB_KEY, Authorization: auth } });
    if (!r.ok) throw new Error('No se pudo leer la cuenta');
    return r.json();
  };
  const v = await redis(`get/${REDIS_KEY}`);
  if (v) {
    const vieja = JSON.parse(v).data;
    const cuentas = (await leer(`coach_user_data?user_id=eq.${uid}&select=data`)).map((x) => x.data);
    let r = faltantes(vieja, cuentas);
    if (r.faltan) {
      for (let i = 0; i < 60 && r.faltan; i += 10) {
        const l = await leer(`coach_backups?user_id=eq.${uid}&select=data&order=created_at.asc&limit=10&offset=${i}`);
        cuentas.push(...l.map((x) => x.data));
        r = faltantes(vieja, cuentas);
        if (l.length < 10) break;
      }
    }
    if (!r.propia) return { estado: 'nada' };
    if (r.faltan) return { estado: `faltan ${r.faltan}` };
    await borraClaves(`${REDIS_KEY}*`);
  }
  // Los avisos viejos se borran cuando ya no queda ningún aparato suscrito aquí.
  let quedan = (await getSubs()).length;
  for (const u of await getUsers()) quedan += (await getSubs(u)).length;
  if (quedan) return { estado: 'copia borrada, falta pasar avisos' };
  await borraClaves('push:*');
  return { estado: 'todo borrado' };
}

// Lo llama el cron de Vercel varias veces al día (api/cron.js).
export async function runPushCron(slotArg) {
  if (!REDIS_URL || !REDIS_TOKEN) return { skipped: 'sin redis' };
  const t = bogota();
  const slot = slotArg || SLOTS[t.hour];
  if (!slot) return { skipped: `sin aviso a las ${t.hour}h` };
  if (!slotArg) {
    const first = await redis(`set/push:cron:${t.key}:${slot}/1/NX/EX/90000`);
    if (first !== 'OK') return { skipped: 'ya se envió', slot };
  }
  const out = { slot, sent: [] };
  // Cuentas: cada una con su resumen (push:state:u:<id>) que la app manda al sincronizar.
  for (const uid of await getUsers()) {
    try {
      const subs = await getSubs(uid);
      if (!subs.length) continue;
      const st = await redis(`get/push:state:u:${uid}`);
      const msg = buildReminder(st ? JSON.parse(st) : null, slot);
      if (msg) out.sent.push({ msg, ...(await sendPush(msg, subs, uid)) });
    } catch (e) { out.sent.push({ error: e.message }); }
  }
  // Sistema viejo (PIN): mientras queden celulares suscritos ahí.
  const subs = await getSubs();
  if (subs.length) {
    const { data } = await store.get();
    const msg = buildReminder(data, slot);
    if (msg) out.sent.push({ msg, ...(await sendPush(msg, subs)) });
  }
  if (!out.sent.length) out.skipped = 'no hace falta';
  return out;
}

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
    const u = await appUser(req);
    if (u) return (await hit(`rl:u:${u.id}:${hour}`, 3700)) > LIM_PIN ? 'Llegaste al límite de la hora, espera un rato' : null;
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-coach-pin, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;

  // Salud: GET /api/proxy?action=ping
  if (action === 'ping') return res.status(200).json({ ok: true, models: MODELS, chat: CHAT_MODELS });

  // Sincronización: un documento JSON con todos los datos de la app.
  if (action === 'sync-get' || action === 'sync-head' || action === 'sync-put' || action === 'sync-backups' || action === 'sync-backup') {
    if (!pinOk(req)) return res.status(401).json({ error: 'PIN incorrecto' });
    try {
      if (action === 'sync-get') return res.status(200).json(await store.get());
      if (action === 'sync-head') { const v = await store.get(); return res.status(200).json({ updated_at: v.updated_at || null }); }
      if (action === 'sync-backups') return res.status(200).json({ backups: await listBackups() });
      if (action === 'sync-backup') {
        const k = String(req.query.k || '');
        if (!/^bk:[hd]:[0-9T-]+$/.test(k)) return res.status(400).json({ error: 'Respaldo inválido' });
        const v = await redis(`get/${REDIS_KEY}:${k}`);
        return v ? res.status(200).json(JSON.parse(v)) : res.status(404).json({ error: 'Ese respaldo ya no existe' });
      }
      if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
      const { data } = req.body || {};
      if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Faltan los datos' });
      const updated_at = new Date().toISOString();
      await backup().catch(() => {});
      await store.put(data, updated_at);
      return res.status(200).json({ ok: true, updated_at });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  if (action === 'despedida') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
    const user = await appUser(req);
    if (!user) return res.status(401).json({ error: 'Entra con tu cuenta' });
    if (!REDIS_URL || !REDIS_TOKEN) return res.status(200).json({ estado: 'nada' });
    try { return res.status(200).json(await despedida(user.id, req.headers.authorization)); }
    catch { return res.status(500).json({ error: 'No se pudo revisar la copia vieja' }); }
  }

  // Push: llave pública (sin PIN), y suscribir / probar (con PIN).
  if (action === 'push-key' || action === 'push-sub' || action === 'push-unsub' || action === 'push-test' || action === 'push-state') {
    if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: 'Falta la base de datos (Redis)' });
    try {
      if (action === 'push-key') return res.status(200).json({ key: (await vapid()).publicKey });
      const user = pinOk(req) ? null : await appUser(req);
      if (!user && !pinOk(req)) return res.status(401).json({ error: 'Entra con tu cuenta' });
      const uid = user ? user.id : '';
      if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
      if (action === 'push-state') {
        const st = (req.body || {}).state;
        if (!uid || !st || typeof st !== 'object') return res.status(400).json({ error: 'Faltan datos' });
        const txt = JSON.stringify(st);
        if (txt.length > 200e3) return res.status(413).json({ error: 'Muy grande' });
        await redis(`set/push:state:u:${uid}`, txt);
        return res.status(200).json({ ok: true });
      }
      const sub = (req.body || {}).subscription;
      const subs = await getSubs(uid);
      if (action === 'push-test') return res.status(200).json(await sendPush({ title: '🔔 Avisos listos', body: 'Te van a llegar avisos en la mañana, con el agua, las comidas, el entreno y en la noche.', url: '/' }, sub && sub.endpoint ? subs.filter((s) => s.endpoint === sub.endpoint) : subs, uid));
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys) return res.status(400).json({ error: 'Suscripción inválida' });
      const rest = subs.filter((s) => s.endpoint !== sub.endpoint);
      if (action === 'push-sub') rest.push({ endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } });
      await setSubs(rest.slice(-10), uid);
      if (uid && action === 'push-sub') {
        await addUser(uid);
        // si este celular estaba en la lista vieja (PIN), lo saco para que no le llegue doble
        const old = await getSubs();
        if (old.some((s) => s.endpoint === sub.endpoint)) await setSubs(old.filter((s) => s.endpoint !== sub.endpoint));
      }
      return res.status(200).json({ ok: true, devices: rest.length });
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
