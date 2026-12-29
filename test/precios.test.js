import test from 'node:test';
import assert from 'node:assert/strict';
import { tamano, regla, necesita, comparar } from '../api/precios.js';

// Nombres, precios y categorías reales, tomados de las tres tiendas el 29-dic-2026.
const P = (n, precio, cat, u = 'un', m = 1) => ({ productName: n, link: 'https://x/p', categories: ['/' + cat + '/'], items: [{ measurementUnit: u, unitMultiplier: m, sellers: [{ commertialOffer: { Price: precio, AvailableQuantity: precio ? 100 : 0 } }] }] });
const FV = 'Supermercado/Frutas y verduras', D = 'Supermercado/Despensa', C = 'Supermercado/Pollo, Carne y Pescado';
const DATOS = {
  d1: {
    arroz: [P('Kit #3 Donación - Alimentos', 14800, 'Donaciones/Kits'), P('Arroz Diana 500 G', 2100, 'Despensa'), P('Arroz Económico Albar 450 Grs', 1450, 'Despensa'), P('Arroz Achocolatado Fiocco 320 Grs', 6490, 'Despensa'), P('Arroz Económico Albar 2000 Grs', 5950, 'Despensa')],
    huevo: [P('Huevo Tipo Aa 30 Und', 16490, 'Lacteos y huevos/Huevos'), P('Huevo Sorpresa Ozmo 20 Grs', 4990, 'Despensa/Dulcería'), P('Huevo Tipo B 30 Und', 14490, 'Lacteos y huevos/Huevos'), P('Huevo Tipo Aa Sol Naciente 12 Und', 7990, 'Lacteos y huevos/Huevos')],
    'pechuga-pollo': [P('Filetes de Pechuga Brasset 600 Gr', 16800, 'Pollo carne y pescado/Pollo'), P('Trozos de Pechuga Brasset 500 G', 9490, 'Pollo carne y pescado/Pollo')],
    banano: [P('Banano Unidad', 550, 'Frutas y verduras/Frutas')],
    'papel-higienico': [P('Papel Higiénico 3 H 12 Un Rendy 33 Mts', 14800, 'Cuidado personal'), P('Papel Higiénico 3 H 1 Un Rendy 33 Mts', 1490, 'Cuidado personal')],
  },
  olimpica: {
    arroz: [P('Arroz Diana 500 G', 2150, D), P('Arroz Mi Arroz 3 Kg', 8900, D), P('Arroz Mi Arroz 454 G', 0, D)],
    huevo: [P('Huevo Agropol de Codorniz X30 Unds', 6468, 'Supermercado/Desayuno'), P('HUEVO X 30 UNDS TIPO A', 16490, D)],
    'pechuga-pollo': [P('Pechuga de Pollo Mercapollo', 16800, C)],
    banano: [P('Banano Maduro', 3750, FV), P('Ron La Hechicera Banano 700 Ml', 355900, 'Supermercado/Licores')],
    'papel-higienico': [P('Papel Higiénico Familia Acolchamax Extra Grande X12 Rollos', 24050, 'Supermercado/Aseo')],
  },
  jumbo: {
    arroz: [P('Arroz Diana Blanco 500g', 2390, 'Supermercado/Despensa'), P('Arroz Diana blanco x5kg', 21990, 'Supermercado/Despensa')],
    huevo: [P('Huevo Cuisine & Co AA Blanco 60 Un', 4890, 'Supermercado/Lácteos, Huevos Y Refrigerados/Huevos'), P('Huevo Máxima Blanco A x30un.', 13490, 'Supermercado/Lácteos, Huevos Y Refrigerados/Huevos')],
    'pechuga-pollo': [P('Pechuga de Pollo x600g', 25980, 'Supermercado/Carne Y Pollo/Pollos', 'kg', 0.6), P('Salchicha Pietran pechuga pollo x5und x225g', 15590, 'Supermercado/Lácteos')],
    banano: [P('Banano Urabá x 500 gr', 3638, 'Supermercado/Frutas Y Verduras/Frutas', 'kg', 0.5)],
    'papel-higienico': [P('Papel higiénico Familia Acolchamax megarollo x12 rollos', 26000, 'Supermercado/Aseo')],
  },
};
const falso = async (t, s) => DATOS[t][s] || [];
const T = ['d1', 'olimpica', 'jumbo'];

test('lee el tamaño del nombre', () => {
  for (const [n, e] of [['Arroz Diana blanco x5kg', { g: 5000 }], ['Aceite Vegetal Imatá 3.000 Ml', { ml: 3000 }], ['Papa Olimpica Pastusa 1,5 Kg', { g: 1500 }], ['HUEVO X 30 UNDS TIPO A', { und: 30 }], ['Huevo Máxima Blanco A x30un.', { und: 30 }], ['Huevo AAX30 Libres de Jaula', { und: 30 }], ['Leche Alquería Entera 900 Ml X6 Unds', { ml: 5400, und: 6 }], ['Yogur griego alpina fresa 150g x4', { g: 600, und: 4 }], ['Arepa Blanca 5 Und Masmaí 500 G', { g: 500, und: 5 }], ['Leche Entera Alpina x4lt', { ml: 4000 }], ['Banano Maduro', {}], ['Arroz Sonora x 3 K', { g: 3000 }], ['Leche Entera en Bolsa Apina x 1.100Ml', { ml: 1100 }]]) assert.deepEqual(tamano(n), e, n);
});

test('cocido pasa a crudo y lo escrito a mano trae su cantidad', () => {
  assert.deepEqual(necesita({ q: 1000, u: 'g' }, regla('Arroz cocido')), { k: 'g', q: 360 });
  assert.deepEqual(necesita({ n: 'arroz diana 5 kg' }, regla('arroz diana 5 kg')), { k: 'g', q: 5000 });
  assert.deepEqual(regla('arroz diana 5 kg').extra, ['diana']);
  assert.equal(regla('Canela'), null);
});

test('compara, evita productos que no son y errores de precio', async () => {
  const r = await comparar([{ id: 'a', n: 'Arroz', q: 2000, u: 'g' }, { id: 'h', n: 'Huevos', q: 28, u: 'und' }, { id: 'p', n: 'Pechuga de pollo', q: 1000, u: 'g' }, { id: 'b', n: 'Banano', q: 7, u: 'und' }, { id: 'c', n: 'Canela', q: 2, u: 'pizca' }], T, falso);
  const [a, h, p, b, c] = r.items;
  assert.equal(a.por.d1.costo, 5950); assert.equal(a.por.olimpica.costo, 8600); assert.equal(a.por.jumbo.costo, 9560);
  assert.equal(h.por.d1.producto, 'Huevo Tipo B 30 Und'); assert.equal(h.por.olimpica.costo, 16490); assert.equal(h.por.jumbo.costo, 13490);
  assert.equal(p.por.d1.costo, 18980); assert.equal(p.por.olimpica.costo, 16800); assert.equal(p.por.olimpica.aprox, true); assert.equal(p.por.jumbo.costo, 25980);
  assert.equal(b.por.d1.costo, 3850); assert.equal(b.por.olimpica.costo, 3938);
  assert.equal(c.omitido, true);
  assert.equal(r.comunes, 4); assert.equal(r.orden[0], 'd1');
  assert.equal(r.repartido, 5950 + 13490 + 16800 + 3820);
});

test('sin cantidad compara el mismo tamaño', async () => {
  const r = await comparar([{ id: 'x', n: 'papel higiénico' }, { id: 'y', n: 'arroz diana' }], T, falso);
  assert.deepEqual(r.items[0].base, { k: 'und', q: 12 });
  assert.equal(r.items[0].por.d1.costo, 14800);
  assert.match(r.items[1].por.d1.producto, /Diana/);
});

test('una tienda bloqueada no cuenta y el total solo suma lo que está en todas', async () => {
  let n = 0;
  const r = await comparar([{ id: 'a', n: 'Arroz', q: 500, u: 'g' }, { id: 'z', n: 'cosa rara', q: 1, u: 'und' }], T, async (t, s) => { if (t === 'jumbo') { n++; throw new Error('HTTP 403'); } return falso(t, s); });
  assert.equal(r.tiendas.jumbo.ok, false); assert.ok(n <= 3);
  assert.equal(r.comunes, 1); assert.deepEqual(r.orden, ['olimpica', 'd1'].sort((x, y) => r.total[x].total - r.total[y].total));
});

test('suma lo que es una sola compra y busca la marca', async () => {
  const r = await comparar([{ id: 'a', n: 'Arroz cocido', q: 1000, u: 'g' }, { id: 'b', n: 'Arroz', q: 1600, u: 'g' }], T, falso);
  assert.equal(r.items.length, 1); assert.deepEqual(r.items[0].ids, ['a', 'b']); assert.deepEqual(r.items[0].base, { k: 'g', q: 1960 });
  assert.equal(r.items[0].por.d1.costo, 5950);
  assert.equal(regla('arroz diana 5 kg').b, 'arroz-diana');
  assert.deepEqual(regla('Plátano maduro').extra, []);
});

test('sin tiendas devuelve la lista junta con sus cantidades', async () => {
  const r = await comparar([{ id: 'a', n: 'Arroz', q: 500, u: 'g' }, { id: 'b', n: 'escoba' }], [], falso);
  assert.deepEqual(r.items.map((i) => i.base), [{ k: 'g', q: 500 }, null]); assert.deepEqual(r.orden, []);
});
