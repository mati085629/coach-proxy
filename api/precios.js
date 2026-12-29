import { appUser } from './proxy.js';

// Compara la lista de mercado entre supermercados con el catálogo público de sus tiendas en línea (plataforma VTEX).
//
// POST /api/precios  (con la sesión de la app)
//   { items: [{ id, n, q, u }], tiendas: ['d1', 'olimpica', 'jumbo'] }
//   q y u (g, ml, und...) son opcionales: lo agregado a mano no los trae, pero se leen del nombre ("arroz 5 kg").
//
// Reglas que hay que mantener:
// - Éxito y Carulla no van: su robots.txt pide no usar /api/ y Éxito muestra una verificación contra robots.
// - Olímpica pide no usar direcciones con & ni %: por eso se busca solo con palabras-en-la-ruta y sin paginar.
// - Si una tienda responde con un bloqueo, se deja quieta un rato y se dice que no respondió. No se busca cómo pasarla.
export const TIENDAS = {
  d1: { nombre: 'D1', host: 'www.d1.com.co' },
  olimpica: { nombre: 'Olímpica', host: 'www.olimpica.com' },
  jumbo: { nombre: 'Jumbo', host: 'www.jumbocolombia.com' },
  mercaldas: { nombre: 'Mercaldas', host: 'www.mercaldas.com' }, // Caldas
  colsubsidio: { nombre: 'Colsubsidio', host: 'www.mercadocolsubsidio.com' }, // Bogotá y Soacha
  megatiendas: { nombre: 'Megatiendas', host: 'www.megatiendas.co' }, // Costa Caribe
};
export const config = { maxDuration: 60 };

const MAX_ITEMS = 80;
const CACHE_MS = 6 * 3600e3;
const PAUSA_MS = 15 * 60e3;

export const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9.,%/ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const VACIAS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'en', 'con', 'para', 'y', 'o', 'a', 'un', 'una', 'x', 'kg', 'g', 'gr', 'ml', 'lt', 'l', 'und', 'libra', 'libras', 'kilo', 'kilos', 'litro', 'litros', 'unidades']);
// huevos → huevo, limones → limon, frijoles → frijol
const raiz = (w) => (w.length > 5 && /[lnrd]es$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const palabras = (s) => norm(s).split(/[^a-z0-9]+/).filter((w) => w && !VACIAS.has(w) && !/^\d+$/.test(w)).map(raiz);

const FRUVER = /frutas|verduras/;
const CARNE = /pollo|pescado|carne y pollo/;

// Cómo buscar lo que piden las recetas. Todo sobre el nombre sin tildes y en minúscula.
//   si: el nombre del producto debe cumplirlo; no: lo descarta; cat: categoría de la tienda;
//   g: gramos aproximados de una unidad; f: pasa la cantidad cocida a cruda.
const R = [
  [/^aceite de oliva/, { b: 'aceite-oliva', si: /^aceite.*oliva/, no: /corporal/ }],
  [/^aceite/, { b: 'aceite', si: /^aceite/, no: /oliva|coco|aguacate|bio oil|angels|spray|trilpe|corporal/ }],
  [/^aguacate/, { b: 'aguacate', si: /^aguacate/, cat: FRUVER, g: 200 }],
  [/^ajo/, { b: 'ajo', si: /^ajo( |$)/, no: /granulado|procesado|negro|picado|granaroma/, cat: FRUVER, g: 40, dientes: 5 }],
  [/^arepa/, { b: 'arepa', si: /^arepa/, no: /queso|yuca|chocolo|choclo|rellena|huevo|dulce/, g: 90 }],
  [/^arroz cocido/, { b: 'arroz', o: 'arroz-blanco', si: /^arroz/, no: /achocolatado|integral|leche|papel/, f: 0.36 }],
  [/^arroz/, { b: 'arroz', o: 'arroz-blanco', si: /^arroz/, no: /achocolatado|leche/ }],
  [/^arveja/, { b: 'arveja', si: /^arveja/, no: /zanahoria|vaina/ }],
  [/^atun/, { b: 'atun-agua', si: /^(duopack )?atun.*agua/, no: /rallado/, pieza: 1 }],
  [/^avena en hojuelas/, { b: 'avena-hojuelas', si: /^avena.*hojuela/ }],
  [/^banano/, { b: 'banano', si: /^banano/, no: /bocadillo/, cat: FRUVER, g: 150 }],
  [/^bocadillo/, { b: 'bocadillo', si: /^bocadillo/ }],
  [/^cafe/, { b: 'cafe-molido', si: /^cafe/, no: /instant|bebida/, f: 0.06, comoGramos: 1 }],
  [/^caldo de pollo/, { b: 'caldo-gallina', si: /^caldo/, no: /desmenuz/, g: 11 }],
  [/^carne de res \(lomo/, { b: 'punta-anca', si: /punta|lomo/, no: /cerdo|atun|fazenda/, cat: CARNE }],
  [/^carne de res para desmechar/, { b: 'falda-res', si: /falda|sobrebarriga/, no: /cerdo/, cat: CARNE }],
  [/^carne molida/, { b: 'carne-molida', si: /carne molida/, no: /cerdo|cordero|pollo|ternera|adobada|mascot|practicerdo|fusion|la fazenda/, cat: CARNE }],
  [/^cebolla larga/, { b: 'cebolla-larga', si: /^cebolla.*larga/, cat: FRUVER }],
  [/^cebolla/, { b: 'cebolla-cabezona', si: /cebolla.*cabezona/, cat: FRUVER, g: 150 }],
  [/^crema de leche/, { b: 'crema-leche', si: /^crema (de )?leche/, comoGramos: 1 }],
  [/^filete de tilapia/, { b: 'filete-tilapia', si: /filetes? (de )?tilapia/, no: /apanad/ }],
  [/^fresas?/, { b: 'fresa', si: /^fresa/, cat: FRUVER }],
  [/^frijol cocido/, { b: 'frijol', si: /^frijol/, no: /refrito|verde|zenu|antioqueno|fresco/, f: 0.4 }],
  [/^frijol/, { b: 'frijol', si: /^frijol/, no: /refrito|verde|zenu|antioqueno|fresco/ }],
  [/^granola/, { b: 'granola', si: /^granola/, no: /keto|amande/ }],
  [/^huevo/, { b: 'huevo', si: /^huevo/, no: /codorniz|sorpresa|chocolate/, cat: /huevos|desayuno|despensa/ }],
  [/^jamon/, { b: 'jamon', si: /^jamon/, no: /serrano|res koller/ }],
  [/^leche$|^leche entera/, { b: 'leche-entera', si: /^leche/, no: /polvo|chocolate|deslactosada|condensada/, comoMl: 1 }],
  [/^lechuga/, { b: 'lechuga', si: /^lechuga/, cat: FRUVER, g: 250 }],
  [/^lenteja/, { b: 'lenteja', si: /^lenteja/, no: /zanahoria/ }],
  [/^limon/, { b: 'limon', si: /^limon/, no: /amarillo|mandarin/, cat: FRUVER, g: 60 }],
  [/^mantequilla de mani/, { b: 'mantequilla-mani', o: 'crema-mani', si: /^(mantequilla|crema) (de )?mani/ }],
  [/^mantequilla/, { b: 'mantequilla', si: /^mantequilla/, no: /mani|ghee/ }],
  [/^mani sin sal/, { b: 'mani', si: /^mani/, no: /dulce|crocante|chocolate|miel|limon|confitado|pasas/ }],
  [/^miel/, { b: 'miel-abejas', o: 'miel', si: /^miel/, no: /mostaza|picante/ }],
  [/^muslos? de pollo/, { b: 'muslo-pollo', si: /muslos? /, no: /apanado|perro|contra|entre|filete/, cat: CARNE }],
  [/^pan de hamburguesa/, { b: 'pan-hamburguesa', si: /^pan .*hamburguesa/, g: 65 }],
  [/^pan integral/, { b: 'pan-tajado-integral', si: /^pan tajado.*(integral|multi)/, g: 28 }],
  [/^papa criolla/, { b: 'papa-criolla', si: /^papa criolla/, cat: FRUVER }],
  [/^papa (pastusa|sabanera)/, { b: 'papa-pastusa', si: /^papa/, no: /criolla/, cat: FRUVER }],
  [/^pasta$/, { b: 'pasta', o: 'spaghetti', si: /^(pasta|spag|penne|concha|fusilli)/, no: /tomate|lasag|ajo|pimenton|lenteja|dental/, cat: /pasta|despensa/ }],
  [/^pechuga de pollo/, { b: 'pechuga-pollo', si: /pechuga/, no: /salchicha|jamon|apanad|chuleta|hueso/, cat: CARNE }],
  [/^pimenton/, { b: 'pimenton', si: /^pimenton/, cat: FRUVER, g: 180 }],
  [/^platano/, { b: 'platano', si: /^platano/, no: /vitad/, cat: FRUVER, g: 280 }],
  [/^queso campesino/, { b: 'queso-campesino', si: /^queso.*campesino/ }],
  [/^queso mozzarella/, { b: 'queso-mozzarella', si: /^queso.*mozz?arella/, no: /bufala/ }],
  [/^queso parmesano/, { b: 'queso-parmesano', si: /^queso.*parmesano/ }],
  [/^salsa de soya/, { b: 'salsa-soya', si: /^salsa.*so[yj]a/, comoGramos: 1 }],
  [/^salsa de tomate/, { b: 'salsa-tomate', si: /^salsa.*tomate/, comoGramos: 1 }],
  [/^tomate$/, { b: 'tomate-chonto', o: 'tomate', si: /^tomate/, no: /arbol|cherry|uvalina|zebra|amarillo|tamarillo|pelado|seco|metro/, cat: FRUVER, g: 120 }],
  [/^tortillas/, { b: 'tortilla', si: /^tortilla/, no: /queso|almend|maiz/, g: 32 }],
  [/^uvas pasas/, { b: 'uvas-pasas', si: /^uvas? pasas?/ }],
  [/^yogur griego/, { b: 'yogur-griego', si: /^yogurt? griego.*natural/, no: /bebible/, comoGramos: 1 }],
  [/^yogur natural/, { b: 'yogur-natural', si: /^yogurt?.*natural/, no: /griego|bebible/, comoGramos: 1 }],
  [/^zanahoria/, { b: 'zanahoria', si: /^zanahoria/, no: /baby|mini|palitos/, cat: FRUVER, g: 100 }],
  [/^mandarina/, { b: 'mandarina', si: /^mandarina/, cat: FRUVER, g: 120 }],
  [/^mazorca/, { b: 'mazorca', si: /^mazorca/, cat: FRUVER, g: 250 }],
  [/^papel higienico/, { b: 'papel-higienico', si: /^papel higienico/, no: /humedo|porta/ }],
];
// Se usan por pizcas o no son de supermercado: compararlos no cambia nada.
const NO_COMPARAR = /^(canela|oregano|comino|guascas|sal$|pimienta|agua$|proteina en polvo)/;

const num = (s) => parseFloat(String(s).replace(',', '.'));
// Tamaño que dice el nombre: { g } o { ml } o { und }, contando paquetes ("150g x4").
export function tamano(nombre) {
  const s = norm(nombre).replace(/(\d)\.(\d{3})(?!\d)/g, '$1$2');
  const out = {};
  const masa = /(\d+(?:[.,]\d+)?)\s*(kg|kilos?|kls?|k|gramos|grs?|g|libras?|lb)(?![a-z])/.exec(s);
  const vol = /(\d+(?:[.,]\d+)?)\s*(ml|cc|litros?|lts?|l)(?![a-z])/.exec(s);
  const und = /(\d+)\s*(unidades|unidad|unds?|uds?|un|u|rollos?|cubos|ux)(?![a-z])/.exec(s);
  if (masa) out.g = num(masa[1]) * (/^k/.test(masa[2]) ? 1000 : /^l/.test(masa[2]) ? 500 : 1);
  if (vol && !masa) out.ml = num(vol[1]) * (/^l/.test(vol[2]) ? 1000 : 1);
  if (und) out.und = +und[1];
  else if (/\b(unidad|und|rollo)\b/.test(s)) out.und = 1;
  if (!out.und && !masa && !vol) { const n = /\b(?:x|aax|ax)\s?(\d{1,3})\b/.exec(s); if (n) out.und = +n[1]; }
  // "150g x4": el peso es de cada uno. "240 g x8 unds" de Olímpica es el peso total, y se deja así.
  const mult = /\d\s*(?:g|gr|ml|lt)\s+x\s?(\d{1,2})$/.exec(s);
  if (mult) { out.und = +mult[1]; if (out.g) out.g *= out.und; if (out.ml) out.ml *= out.und; }
  const porUnidad = /(\d+(?:[.,]\d+)?)\s*ml\s+x\s?(\d{1,2})\s*und/.exec(s);
  if (porUnidad) out.ml = num(porUnidad[1]) * +porUnidad[2];
  return out;
}

const DE_RECETA = /^(papa (pastusa|sabanera)|carne molida magra|muslos? de pollo sin piel|platano (maduro|verde)|avena en hojuelas|mani sin sal|pan integral|salsa de soya|caldo de pollo|tortillas de trigo)$/;

export function regla(nombre) {
  const n = norm(nombre);
  if (NO_COMPARAR.test(n)) return null;
  // Las recetas escriben "Carne de res (lomo o punta)": norm quita el paréntesis.
  const con = String(nombre).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const limpio = n.replace(/^\d+(?:[.,]\d+)?\s*(kg|kilos?|g|gr|ml|l|lt|litros?|libras?|und|unidades)?\s+(de )?/, '').replace(/\s+x?\s?\d+(?:[.,]\d+)?\s*(kg|kilos?|g|grs?|ml|l|lts?|litros?|libras?|und|unidades|rollos)?$/, '');
  for (const [re, r] of R) {
    const m = re.exec(con) || re.exec(limpio);
    // "arroz diana" o "leche deslactosada" piden algo más que la regla: se busca y se exige también eso.
    // Lo que viene de las recetas ya está descrito por la regla, así que solo cuenta lo que no sea una palabra suya.
    if (m) {
      const extra = con.includes('(') || r.f || DE_RECETA.test(limpio) ? [] : palabras(limpio).filter((w) => !r.b.split('-').map(raiz).includes(w) && !r.si.test(w));
      return extra.length ? { ...r, b: [r.b, ...extra].join('-'), o: r.b, extra } : { ...r, extra };
    }
  }
  const p = palabras(limpio);
  if (!p.length) return null;
  return { b: p.slice(0, 3).join('-'), libre: p, extra: [] };
}

export function necesita(item, r) {
  let q = +item.q || 0, u = item.u;
  if (!q) {
    const t = tamano(item.n);
    if (t.g) { q = t.g; u = 'g'; } else if (t.ml) { q = t.ml; u = 'ml'; } else if (t.und) { q = t.und; u = 'und'; } else return null;
  }
  if (r.f) q *= r.f;
  if (r.pieza) return { k: 'und', q: Math.ceil(q) };
  if (u === 'dientes') return { k: 'g', q: q * (r.dientes || 5) };
  if (u === 'cubo' || u === 'tajadas' || u === 'lata') u = 'und';
  if (u === 'ml' && r.comoGramos) u = 'g';
  if (u === 'g' && r.comoMl) u = 'ml';
  return u === 'g' || u === 'ml' || u === 'und' ? { k: u, q } : null;
}

// Un producto de la tienda, listo para comparar: cuánto trae y cuánto vale. null si no se puede saber.
export function producto(p, tienda, r) {
  const it = p.items && p.items[0], of = it && it.sellers && it.sellers[0] && it.sellers[0].commertialOffer;
  if (!of || !(of.Price > 0) || !(of.AvailableQuantity > 0)) return null;
  const n = norm(p.productName), cat = norm((p.categories || []).join(' '));
  if (r.libre) {
    const w = palabras(p.productName);
    if (w[0] !== r.libre[0] || !r.libre.every((x) => w.includes(x))) return null;
  } else {
    if (!r.si.test(n) || (r.no && r.no.test(n)) || (r.cat && !r.cat.test(cat))) return null;
    if (r.extra && r.extra.length) { const w = palabras(p.productName); if (!r.extra.every((x) => w.includes(x))) return null; }
  }
  const t = tamano(p.productName);
  let precio = of.Price, suelto = false, aprox = false;
  if (it.measurementUnit === 'kg') {
    // En VTEX el precio de lo que se pesa es por kilo; unitMultiplier es el tamaño de la porción.
    suelto = true; t.g = 1000; delete t.und; delete t.ml;
  } else if (it.measurementUnit === 'lb') {
    // Megatiendas vende lo que se pesa por libra (500 g).
    suelto = true; aprox = true; t.g = 1000; precio *= 2; delete t.und; delete t.ml;
  } else if (!t.g && !t.ml && !t.und) {
    // Olímpica vende frutas, verduras y carnes por kilo sin decirlo en el nombre. En las otras no se adivina.
    if (tienda !== 'olimpica' || !(FRUVER.test(cat) || CARNE.test(cat))) return null;
    suelto = true; aprox = true; t.g = 1000;
  } else if (/\bx (kg|kilo)\b|\bkg$/.test(n) && !t.g) { suelto = true; t.g = 1000; delete t.und; }
  if (r.pieza) { t.und = t.und || (/duopack/.test(n) ? 2 : 1); if (t.g && t.und > 6) return null; }
  if (r.comoGramos && t.ml && !t.g) t.g = t.ml;
  if (r.comoMl && t.g && !t.ml) t.ml = t.g;
  if (r.g) {
    if (!t.g && t.und) { t.g = t.und * r.g; aprox = true; }
    else if (!t.und && t.g) { t.und = t.g / r.g; aprox = true; }
  }
  return { n: p.productName, precio: Math.round(precio), g: t.g, ml: t.ml, und: t.und, suelto, aprox, url: /^https:\/\//.test(p.link || '') ? p.link : null };
}

const mediana = (l) => { const s = [...l].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// candidatos: { tienda: [producto...] } → { tienda: la compra más barata que cubre lo que se necesita }
export function elegir(candidatos, falta) {
  const todos = Object.values(candidatos).flat();
  if (!todos.length) return {};
  let k = falta && falta.k, q = falta && falta.q;
  if (!falta) {
    // Sin cantidad, se compara lo mismo en todas: el tamaño más común entre las opciones.
    const v = ['g', 'ml', 'und'].map((x) => [x, Object.values(candidatos).filter((l) => l.some((c) => c[x])).length, todos.filter((c) => c[x]).length]).sort((a, b) => b[1] - a[1] || b[2] - a[2]);
    k = v[0][0]; q = mediana(todos.filter((c) => c[k]).map((c) => c[k]));
  }
  const sirven = todos.filter((c) => c[k]);
  if (!sirven.length) return {};
  // Precios sueltos absurdos (60 huevos a $4.890, zanahoria a $85.000 el kilo) son errores de la tienda.
  const med = mediana(sirven.map((c) => c.precio / c[k]));
  const out = {};
  for (const [t, lista] of Object.entries(candidatos)) {
    let mejor = null;
    for (const c of lista) {
      if (!c[k]) continue;
      const x = c.precio / c[k];
      if (sirven.length >= 4 && (x < med * 0.35 || x > med * 6)) continue;
      const veces = c.suelto ? q / c[k] : Math.max(1, Math.ceil(q / c[k] - 0.12));
      const costo = Math.round(c.precio * veces);
      if (!mejor || costo < mejor.costo || (costo === mejor.costo && x < mejor.x)) mejor = { costo, x, veces, c };
    }
    if (mejor) out[t] = { costo: mejor.costo, producto: mejor.c.n, precio: mejor.c.precio, cant: mejor.c.suelto ? null : mejor.veces, porKilo: mejor.c.suelto, aprox: mejor.c.aprox, url: mejor.c.url };
  }
  return { por: out, base: { k, q: Math.round(q) } };
}

export function resumen(items, tiendas) {
  const total = Object.fromEntries(tiendas.map((t) => [t, { total: 0, hay: 0 }]));
  // El total justo es solo de lo que se encontró en todas; si no, ganaría la tienda a la que le faltan cosas.
  if (!tiendas.length) return { total, comunes: 0, repartido: 0, orden: [] };
  const comunes = items.filter((i) => tiendas.every((t) => i.por[t]));
  let repartido = 0;
  for (const i of items) {
    for (const t of tiendas) if (i.por[t]) total[t].hay++;
  }
  for (const i of comunes) {
    for (const t of tiendas) total[t].total += i.por[t].costo;
    repartido += Math.min(...tiendas.map((t) => i.por[t].costo));
  }
  const orden = comunes.length ? [...tiendas].sort((a, b) => total[a].total - total[b].total) : [];
  return { total, comunes: comunes.length, repartido, orden };
}

const cache = new Map(), pausa = new Map();
async function buscar(tienda, slug) {
  const key = `${tienda}/${slug}`, c = cache.get(key);
  if (c && c.exp > Date.now()) return c.v;
  if ((pausa.get(tienda) || 0) > Date.now()) throw new Error('en pausa');
  const r = await fetch(`https://${TIENDAS[tienda].host}/api/catalog_system/pub/products/search/${slug}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'ComparadorDeMercado/1.0' }, signal: AbortSignal.timeout(9000),
  });
  if (r.status === 403 || r.status === 429 || r.status === 503) { pausa.set(tienda, Date.now() + PAUSA_MS); throw new Error(`HTTP ${r.status}`); }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const v = await r.json();
  if (!Array.isArray(v)) throw new Error('respuesta rara');
  if (cache.size > 1500) cache.clear();
  cache.set(key, { v, exp: Date.now() + CACHE_MS });
  return v;
}

// "Arroz" y "Arroz cocido", o la cebolla en gramos y en unidades, son una sola compra: se suman antes de contar paquetes.
function juntar(items) {
  const filas = [], ya = new Map();
  for (const i of items) {
    const r = regla(i.n), falta = r && necesita(i, r), key = r && `${r.b}|${r.extra.join()}`, f = r && ya.get(key);
    if (f && falta && f.falta) {
      let a = f.falta, b = falta;
      if (a.k !== b.k && r.g) { if (a.k === 'und') a = { k: 'g', q: a.q * r.g }; if (b.k === 'und') b = { k: 'g', q: b.q * r.g }; }
      if (a.k === b.k) { f.falta = { k: a.k, q: a.q + b.q }; f.ids.push(i.id); if (i.n.length < f.n.length) f.n = i.n; continue; }
    }
    const nueva = { id: i.id, ids: [i.id], n: i.n, r, falta, cand: {} };
    filas.push(nueva); if (r && falta && !f) ya.set(key, nueva);
  }
  return filas;
}

export async function comparar(items, tiendas, buscarEn = buscar) {
  const filas = juntar(items);
  const estado = {};
  await Promise.all(tiendas.map(async (t) => {
    let fallos = 0, bien = 0;
    const cola = filas.filter((f) => f.r);
    // De a 3 a la vez por tienda, para no cargarla.
    await Promise.all([0, 1, 2].map(async () => {
      for (let f; (f = cola.shift());) {
        if (fallos >= 4 && !bien) return;
        try {
          let l = (await buscarEn(t, f.r.b)).map((p) => producto(p, t, f.r)).filter(Boolean);
          if (!l.length && f.r.o) l = (await buscarEn(t, f.r.o)).map((p) => producto(p, t, f.r)).filter(Boolean);
          f.cand[t] = l; bien++;
        } catch (e) { fallos++; if (/403|429|503|pausa/.test(e.message)) { fallos = 99; cola.length = 0; } }
      }
    }));
    estado[t] = { nombre: TIENDAS[t].nombre, ok: bien > 0 && fallos < 99 };
  }));
  const vivas = tiendas.filter((t) => estado[t].ok);
  const out = filas.map((f) => {
    const c = Object.fromEntries(vivas.filter((t) => f.cand[t]).map((t) => [t, f.cand[t]]));
    const e = f.r ? elegir(c, f.falta) : {};
    return { id: f.id, ids: f.ids, n: f.n, por: e.por || {}, base: e.base || (f.falta && { k: f.falta.k, q: Math.round(f.falta.q) }) || null, omitido: !f.r };
  });
  return { tiendas: estado, items: out, ...resumen(out, vivas), fecha: new Date().toISOString() };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
  if (!(await appUser(req))) return res.status(401).json({ error: 'Entra con tu cuenta para comparar precios' });
  const b = req.body || {};
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, MAX_ITEMS)
    .map((i) => ({ id: String((i && i.id) || '').slice(0, 120), n: String((i && i.n) || '').slice(0, 80), q: +(i && i.q) || null, u: i && typeof i.u === 'string' ? i.u : null }))
    .filter((i) => i.n);
  const pedidas = Array.isArray(b.tiendas) ? b.tiendas : Object.keys(TIENDAS);
  const tiendas = [...new Set(pedidas)].filter((t) => Object.hasOwn(TIENDAS, t));
  if (!items.length) return res.status(400).json({ error: 'Falta la lista' });
  // Sin tiendas también responde: junta la lista y sus cantidades, para los precios que se anotan a mano.
  try { return res.status(200).json(await comparar(items, tiendas)); }
  catch (e) { console.error('precios', e); return res.status(502).json({ error: 'No pude consultar los precios, intenta en un rato' }); }
}
