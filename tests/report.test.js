const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const B = require('../src/booking');
const { buildReport } = require('../src/report');
const { createApp } = require('../src/app');
const demo = require('../src/demo');
const { memoryStore, tmpDir, silent } = require('./helpers');

// Записи «по телефону» — их можно ставить в прошлое
const add = (store, date, start, services, radius, phone, fields = {}) => {
  const b = B.createBooking(store, { date, start, services, radius, name: 'Клиент', phone }, { source: 'phone' });
  return store.updateBooking(b.id, fields);
};

test('отчёт: выручка только с приехавших, неявки, отмены, новые и постоянные клиенты', () => {
  const store = memoryStore();
  // Прошлый период (1–3 декабря): один визит постоянного клиента
  add(store, '2026-12-01', 600, ['change'], 16, '+79000001111', { status: 'arrived' });
  // Текущий период 4–6 декабря
  add(store, '2026-12-04', 600, ['change'], 16, '+79000001111', { status: 'arrived', rating: 5 });          // 2500, постоянный
  add(store, '2026-12-04', 660, ['repair', 'balance'], 15, '+79000002222', { status: 'arrived', rating: 3, feedback: 'Долго' }); // 600 + 1200
  add(store, '2026-12-05', 600, ['change'], 17, '+79000003333', { status: 'noshow' });
  add(store, '2026-12-06', 600, ['change'], 17, '+79000004444', { status: 'cancelled' });
  add(store, '2026-12-06', 660, ['swap'], 16, '+79000005555', { status: 'new' });

  const r = buildReport(store, '2026-12-04', '2026-12-06');
  assert.equal(r.totals.revenue, 2500 + 600 + 1200);
  assert.equal(r.totals.bookings, 4);       // без отменённой
  assert.equal(r.totals.arrived, 2);
  assert.equal(r.totals.noshow, 1);
  assert.equal(r.totals.cancelled, 1);
  assert.equal(r.totals.noshowRate, 33);    // 1 из 3 решённых (2 приехали + 1 нет)
  assert.equal(r.totals.avgCheck, 2150);
  assert.equal(r.totals.avgRating, 4);
  assert.equal(r.totals.clients, 4);
  assert.equal(r.totals.newClients, 3);     // 1111 был раньше — постоянный
  assert.equal(r.previous.from, '2026-12-01');
  assert.equal(r.previous.revenue, 2500);
  assert.equal(r.services[0].title, 'Сезонная переобувка');
  assert.equal(r.byDay.length, 3);
  assert.equal(r.byDay[0].revenue, 4300);
  assert.equal(r.feedback[0].text, 'Долго');
  assert.equal(r.weekday.reduce((a, b) => a + b, 0), 4);
});

test('тестовые записи: добавляются с пометкой и удаляются, не трогая настоящие', async () => {
  const app = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, '../config/seed.example.json'), ADMIN_KEY: 'test-pass-1', BOT_TOKEN: '' } });
  const url = 'http://127.0.0.1:' + await app.start(0, '127.0.0.1');
  try {
    const real = add(app.store, '2026-01-15', 600, ['change'], 16, '+79140001122', { status: 'arrived' });
    const login = await fetch(url + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pass-1' }) });
    const h = { 'Content-Type': 'application/json', Cookie: login.headers.get('set-cookie').split(';')[0] };
    const added = await (await fetch(url + '/api/admin/samples', { method: 'POST', headers: h, body: '{}' })).json();
    assert.ok(added.added > 100, 'примерно два месяца записей');
    assert.equal((await fetch(url + '/api/admin/samples', { method: 'POST', headers: h, body: '{}' })).status, 409, 'второй раз не добавляются');
    const st = await (await fetch(url + '/api/admin/settings', { headers: h })).json();
    assert.equal(st.samples, added.added);
    const today = (await (await fetch(url + '/api/config')).json()).today;
    const rep = await (await fetch(url + `/api/admin/report?from=2026-01-01&to=${today}`, { headers: h })).json();
    assert.ok(rep.hasSamples && rep.totals.revenue > 0);
    assert.equal((await fetch(url + '/api/admin/report?from=2020-01-01&to=2026-12-31', { headers: h })).status, 400, 'не больше года');
    const del = await (await fetch(url + '/api/admin/samples', { method: 'DELETE', headers: h })).json();
    assert.equal(del.removed, added.added);
    assert.ok(app.store.getBooking(real.id), 'настоящая запись осталась');
    assert.equal(app.store.countSamples(), 0);
  } finally { await app.stop(); }
});

test('демо-режим: история за два месяца без ошибок', () => {
  const store = memoryStore();
  const n = demo.generate(store, { from: -70, to: 6 });
  assert.ok(n > 200);
  const sources = new Set(store.bookingsBetween('2000-01-01', '2100-01-01').map(b => b.source));
  assert.ok(sources.has('online') && sources.has('telegram') && sources.has('phone'), 'есть все источники');
});
