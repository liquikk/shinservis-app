const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/booking');
const { buildReport } = require('../src/report');
const { memoryStore, at } = require('./helpers');

// Шиномонтаж 09:00–21:00, 2 поста, шаг 30 минут. 2026-12-10 — четверг.
const DAY = '2026-12-10';
const svc = { services: ['change'], radius: 16 }; // переобувка R16 — 60 минут

test('живая очередь: ближайшее окно с текущего слота, время округляется до шага', () => {
  const store = memoryStore(); const cfg = B.getConfig(store);
  assert.equal(B.walkInStarts(store, cfg, 60, at(DAY, '10:07')).starts[0], 10 * 60);      // 10:07 → окно 10:00
  assert.equal(B.walkInStarts(store, cfg, 60, at(DAY, '10:20')).starts[0], 10 * 60 + 30); // 10:20 → 10:30
  assert.equal(B.walkInStarts(store, cfg, 60, at(DAY, '07:40')).starts[0], 9 * 60);       // до открытия — с 09:00
  // Окно должно закончиться до закрытия
  assert.equal(B.walkInStarts(store, cfg, 60, at(DAY, '20:10')).starts[0], 20 * 60); // 20:00–21:00 ещё влезает
  const late = B.walkInStarts(store, cfg, 60, at(DAY, '20:20'));
  assert.deepEqual(late.starts, []); assert.match(late.reason, /свободного окна нет/);
  assert.match(B.walkInStarts(store, cfg, 60, at(DAY, '21:10')).reason, /закончился/);
});

test('живая очередь: клиент без имени и телефона сразу отмечен «приехал», посты заполняются по очереди', () => {
  const store = memoryStore(); const now = at(DAY, '10:07');
  const a = B.createWalkIn(store, svc, { nowMs: now });
  assert.equal(a.start, 10 * 60); assert.equal(a.status, 'arrived'); assert.equal(a.source, 'walkin');
  assert.equal(a.name, 'Без записи'); assert.equal(a.phone, '');
  assert.equal(B.adminView(a, store).client, undefined); // без телефона — карточки клиента нет
  const b = B.createWalkIn(store, { ...svc, name: 'пётр', phone: '8 900 555-44-33' }, { nowMs: now });
  assert.equal(b.start, 10 * 60); assert.equal(b.name, 'Пётр'); assert.equal(b.phone, '+79005554433');
  // Оба поста заняты до 11:00 — следующее окно в 11:00, клиент ждёт: статус «ожидается»
  const c = B.createWalkIn(store, svc, { nowMs: now });
  assert.equal(c.start, 11 * 60); assert.equal(c.status, 'new');
  // Выбранное окно заняли, пока администратор думал
  assert.throws(() => B.createWalkIn(store, { ...svc, start: 10 * 60 }, { nowMs: now }), e => e.code === 409);
  // Неверный телефон, если его всё-таки ввели
  assert.throws(() => B.createWalkIn(store, { ...svc, phone: '123' }, { nowMs: now }), e => e.field === 'phone');
});

test('живая очередь: запись без телефона можно изменить, в отчёте — отдельный источник', () => {
  const store = memoryStore(); const now = at(DAY, '10:07');
  const a = B.createWalkIn(store, svc, { nowMs: now });
  const moved = B.updateBooking(store, a.id, { start: 12 * 60 });
  assert.equal(moved.start, 12 * 60); assert.equal(moved.phone, '');
  const named = B.updateBooking(store, a.id, { name: 'Олег', phone: '' });
  assert.equal(named.name, 'Олег');
  // Обычной записи по-прежнему нужен телефон
  const phone = B.createBooking(store, { date: DAY, start: 15 * 60, ...svc, name: 'Иван', phone: '+79001112233' }, { source: 'phone', nowMs: now });
  assert.throws(() => B.updateBooking(store, phone.id, { phone: '' }), e => e.field === 'phone');
  const r = buildReport(store, DAY, DAY);
  assert.equal(r.sources.walkin, 1);
  assert.equal(r.totals.clients, 2); assert.equal(r.totals.newClients, 2);
});
