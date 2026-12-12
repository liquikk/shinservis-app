const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createApp } = require('../src/app');
const { tmpDir, silent } = require('./helpers');

let app, base, cookie = '';
const req = async (method, url, body, headers = {}) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
};

test.before(async () => {
  app = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, '../config/seed.example.json'), ADMIN_KEY: 'test-pass-1', BOT_TOKEN: '', PUBLIC_URL: '' } });
  base = 'http://127.0.0.1:' + await app.start(0, '127.0.0.1');
});
test.after(() => app.stop());

async function firstSlot(services = 'change') {
  const c = (await req('GET', '/api/config')).data;
  for (const d of c.days.filter(x => x.open)) {
    const s = (await req('GET', `/api/slots?date=${d.date}&services=${services}&radius=16`)).data;
    if (s.starts.length) return { date: d.date, start: s.starts[0], next: s.starts[1] };
  }
}

test('публичные настройки без секретов', async () => {
  const r = await req('GET', '/api/config');
  assert.equal(r.status, 200);
  assert.equal(r.data.business.name, 'Шинный двор');
  assert.equal(r.data.days.length, 7);
  assert.ok(!JSON.stringify(r.data).includes('salt'));
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors/);
});

test('онлайн-запись: проверки, занятое время, «мои записи», отмена', async () => {
  const s = await firstSlot();
  const body = { date: s.date, start: s.start, services: ['change'], radius: 16, name: 'Иван', phone: '8 900 111-22-33', consent: true };
  assert.equal((await req('POST', '/api/bookings', { ...body, phone: '12345678' })).data.field, 'phone');
  assert.equal((await req('POST', '/api/bookings', { ...body, consent: false })).data.field, 'consent');
  assert.equal((await req('POST', '/api/bookings', { ...body, website: 'spam' })).status, 400); // ловушка для ботов
  const r = await req('POST', '/api/bookings', body);
  assert.equal(r.status, 201);
  assert.equal(r.data.total, 2500);
  assert.ok(r.data.token && r.data.tgCode);
  assert.equal(r.data.phone, undefined); // телефон обратно не отдаём
  // Второй пост — ещё одна запись, третья не помещается
  assert.equal((await req('POST', '/api/bookings', { ...body, phone: '+79001112367' })).status, 201);
  assert.equal((await req('POST', '/api/bookings', { ...body, phone: '+79001112368' })).status, 409);
  const my = await req('POST', '/api/my', { list: [{ id: r.data.id, token: r.data.token }, { id: r.data.id, token: 'x' }] });
  assert.equal(my.data[0].id, r.data.id); assert.equal(my.data[1], null);
  assert.equal((await req('DELETE', `/api/bookings/${r.data.id}?token=wrong`)).status, 404);
  assert.equal((await req('DELETE', `/api/bookings/${r.data.id}?token=${r.data.token}`)).data.status, 'cancelled');
});

test('ограничение частоты записей с одного адреса', async () => {
  let last;
  for (let i = 0; i < 10; i++) last = await req('POST', '/api/bookings', { date: '2026-01-01', start: 0, services: ['change'], radius: 16, name: 'Тест', phone: '+79001112233', consent: true });
  assert.equal(last.status, 429);
});

test('админка закрыта без входа, вход с паролем, лимит попыток', async () => {
  assert.equal((await req('GET', '/api/admin/me')).status, 401);
  assert.equal((await req('GET', '/api/admin/day?date=2026-12-10')).status, 401);
  assert.equal((await req('POST', '/api/admin/login', { password: 'wrong' })).status, 401);
  // Не-JSON запрос отклоняется (защита от отправки формы с чужого сайта)
  assert.equal((await fetch(base + '/api/admin/login', { method: 'POST', body: 'password=test-pass-1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
  const r = await req('POST', '/api/admin/login', { password: 'test-pass-1' });
  assert.equal(r.status, 200);
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
  assert.doesNotMatch(set, /Secure/); // вход по http (localhost, локальная сеть) — иначе браузер не сохранит cookie
  cookie = set.split(';')[0];
  assert.equal((await req('GET', '/api/admin/me')).status, 200);
});

test('админка: запись по телефону, перенос, статусы, поиск, блокировка, CSV', async () => {
  const s = await firstSlot('repair');
  const add = await req('POST', '/api/admin/bookings', { date: s.date, start: s.start, services: ['repair'], radius: 15, name: 'Ольга', phone: '+7 (914) 000-11-22' });
  assert.equal(add.status, 201); assert.equal(add.data.source, 'phone'); assert.equal(add.data.token, undefined);
  const id = add.data.id;
  const moved = await req('PATCH', '/api/admin/bookings/' + id, { start: s.next });
  assert.equal(moved.data.start, s.next);
  assert.equal((await req('PATCH', '/api/admin/bookings/' + id, { phone: '123' })).data.field, 'phone');
  // Отметить «приехал» можно только в день записи — переносим запись на сегодня, на уже прошедшее время
  const today = (await req('GET', '/api/config')).data.today;
  assert.equal((await req('PATCH', '/api/admin/bookings/' + id, { date: today, start: 0 })).status, 200);
  assert.equal((await req('POST', `/api/admin/bookings/${id}/status`, { status: 'arrived' })).data.status, 'arrived');
  const day = await req('GET', '/api/admin/day?date=' + today);
  const b = day.data.bookings.find(x => x.id === id);
  assert.equal(b.client.arrived, 1);
  assert.equal((await req('GET', '/api/admin/search?q=000-11')).data[0].id, id);
  assert.equal((await req('GET', '/api/admin/search?q=89140001122')).data[0].id, id);
  const future = (await req('GET', '/api/config')).data.days.at(-1).date;
  const blk = await req('POST', '/api/admin/blocks', { date: future, start: 20 * 60, end: 21 * 60, posts: 1, reason: 'Тест' });
  assert.equal(blk.status, 201);
  assert.equal((await req('DELETE', '/api/admin/blocks/' + blk.data.id)).status, 200);
  const csv = await req('GET', `/api/admin/export.csv?from=${today < s.date ? today : s.date}&to=${today < s.date ? s.date : today}`);
  assert.match(csv.data, /Ольга/);
  const week = await req('GET', '/api/admin/week?from=' + s.date);
  assert.equal(week.data.days.length, 7);
});

test('админка: настройки, услуги, пароль', async () => {
  const st = (await req('GET', '/api/admin/settings')).data;
  const bad = await req('PUT', '/api/admin/settings', { business: { ...st.business, phone: '555' }, schedule: st.schedule, radii: st.radii });
  assert.equal(bad.status, 400);
  const good = await req('PUT', '/api/admin/settings', { business: { ...st.business, name: 'Шинный двор Плюс' }, schedule: st.schedule, radii: st.radii });
  assert.equal(good.status, 200);
  assert.equal((await req('GET', '/api/config')).data.business.name, 'Шинный двор Плюс');
  const svc = await req('POST', '/api/admin/services', { title: 'Подкачка колёс', duration: 10, prices: { 16: 100 } });
  assert.equal(svc.status, 201);
  assert.ok((await req('GET', '/api/config')).data.services.some(x => x.title === 'Подкачка колёс'));
  assert.equal((await req('POST', '/api/admin/password', { current: 'wrong', next: 'newpass123' })).status, 400);
  assert.equal((await req('POST', '/api/admin/password', { current: 'test-pass-1', next: 'short' })).status, 400);
  assert.equal((await req('POST', '/api/admin/password', { current: 'test-pass-1', next: 'newpass123' })).status, 200);
  assert.equal((await req('GET', '/api/admin/me')).status, 401); // все сессии сброшены
});

test('статика и защита от выхода за папку public', async () => {
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/admin')).status, 200);
  assert.equal((await fetch(base + '/privacy')).status, 200);
  assert.equal((await fetch(base + '/%2e%2e/server.js')).status, 404);
  assert.equal((await fetch(base + '/..%2fsrc%2fapp.js')).status, 404);
  assert.equal((await req('GET', '/api/nope')).status, 404);
});

test('демо: настройки только для просмотра, пароль не меняется', async () => {
  const demo = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), DEMO: '1', BOT_TOKEN: '' } });
  const url = 'http://127.0.0.1:' + await demo.start(0, '127.0.0.1');
  try {
    const login = await fetch(url + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'demo1234' }) });
    const c = login.headers.get('set-cookie').split(';')[0];
    const h = { 'Content-Type': 'application/json', Cookie: c };
    const st = await (await fetch(url + '/api/admin/settings', { headers: h })).json();
    assert.ok(st.demo);
    assert.equal((await fetch(url + '/api/admin/settings', { method: 'PUT', headers: h, body: JSON.stringify(st) })).status, 403);
    assert.equal((await fetch(url + '/api/admin/services', { method: 'POST', headers: h, body: JSON.stringify({ title: 'Тест', duration: 10, prices: { 16: 1 } }) })).status, 403);
    assert.equal((await fetch(url + '/api/admin/password', { method: 'POST', headers: h, body: JSON.stringify({ current: 'demo1234', next: 'newpass123' }) })).status, 403);
    const today = (await (await fetch(url + '/api/config')).json()).today;
    const day = await (await fetch(url + '/api/admin/week?from=' + today, { headers: h })).json();
    assert.ok(day.days.some(d => d.bookings.length > 0), 'в демо есть записи');
  } finally { await demo.stop(); }
});

test('демо и рабочий режим хранят данные в разных базах', async () => {
  const fs = require('node:fs');
  const dir = tmpDir();
  const demo = createApp({ log: silent, jobs: false, env: { DATA_DIR: dir, DEMO: '1', BOT_TOKEN: '' } });
  await demo.start(0, '127.0.0.1'); await demo.stop();
  const real = createApp({ log: silent, jobs: false, env: { DATA_DIR: dir, BOT_TOKEN: '', ADMIN_KEY: 'real-pass-1', SEED_FILE: path.join(__dirname, 'fixtures/seed-24h.json') } });
  await real.start(0, '127.0.0.1');
  try {
    assert.ok(fs.existsSync(path.join(dir, 'demo.db')) && fs.existsSync(path.join(dir, 'shinomontazh.db')));
    assert.equal(real.isDemo, false);
    assert.equal(real.store.getSetting('business').name, 'Шинный двор 24');
    assert.equal(real.store.bookingsBetween('2000-01-01', '2100-01-01').length, 0); // демо-записей нет
    assert.ok(real.auth.check('real-pass-1') && !real.auth.check('demo1234'));
  } finally { await real.stop(); }
});

test('админка: поиск «8 924…» находит номер +7 924…, услуги «нельзя вместе» взаимны', async () => {
  const app2 = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, '../config/seed.example.json'), ADMIN_KEY: 'test-pass-1', BOT_TOKEN: '' } });
  const url = 'http://127.0.0.1:' + await app2.start(0, '127.0.0.1');
  try {
    const login = await fetch(url + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pass-1' }) });
    const h = { 'Content-Type': 'application/json', Cookie: login.headers.get('set-cookie').split(';')[0] };
    const B2 = require('../src/booking');
    B2.createBooking(app2.store, { date: '2026-01-10', start: 600, services: ['repair'], radius: 16, name: 'АБДУЛ', phone: '+79241231232' }, { source: 'phone' });
    for (const q of ['89241', '8 924 123', '+7 924', 'абдул', 'АбДуЛ']) {
      const r = await (await fetch(url + '/api/admin/search?q=' + encodeURIComponent(q), { headers: h })).json();
      assert.equal(r.length, 1, 'поиск: ' + q);
    }
    const card = await (await fetch(url + '/api/admin/client?phone=' + encodeURIComponent('8 924 123 12 32'), { headers: h })).json();
    assert.deepEqual(card.names, ['Абдул']);
    // Сняли запрет у переобувки — он пропал и у балансировки, и наоборот
    const st = await (await fetch(url + '/api/admin/settings', { headers: h })).json();
    const change = st.services.find(s => s.id === 'change');
    await fetch(url + '/api/admin/services/change', { method: 'PUT', headers: h, body: JSON.stringify({ ...change, excludes: ['swap', 'repair'] }) });
    const after = (await (await fetch(url + '/api/admin/settings', { headers: h })).json()).services;
    assert.deepEqual(after.find(s => s.id === 'repair').excludes, ['change']);
    assert.ok(!after.find(s => s.id === 'balance').excludes.includes('change'));
  } finally { await app2.stop(); }
});
