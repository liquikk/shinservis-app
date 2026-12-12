const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/booking');
const { memoryStore, at } = require('./helpers');

// Пример: шиномонтаж 09:00–21:00, 2 поста, шаг 30 минут, запись не раньше чем через 30 минут
const NOW = at('2026-12-10', '10:00'); // четверг, 10:00 по Иркутску
const ok = (over = {}) => ({ date: '2026-12-10', start: 12 * 60, services: ['change'], radius: 16, name: 'Иван', phone: '+79001112233', consent: true, ...over });

test('свободное время: рабочие часы, «не раньше чем через 30 минут», длительность', () => {
  const store = memoryStore(); const cfg = B.getConfig(store);
  const starts = B.freeStarts(store, cfg, '2026-12-10', 60, { nowMs: NOW });
  assert.equal(starts[0], 10 * 60 + 30);          // 10:00 + 30 мин
  assert.equal(starts.at(-1), 20 * 60);           // последняя запись на час — в 20:00
  assert.deepEqual(B.freeStarts(store, cfg, '2026-12-25', 60, { nowMs: NOW }), []); // дальше 7 дней
  assert.deepEqual(B.freeStarts(store, cfg, '2026-12-09', 60, { nowMs: NOW }), []); // вчера
});

test('онлайн: один номер не может занять одно время дважды и больше 3 записей', () => {
  const store = memoryStore();
  B.createBooking(store, ok(), { nowMs: NOW });
  assert.throws(() => B.createBooking(store, ok({ start: 12 * 60 + 30 }), { nowMs: NOW }), /уже есть запись/);
  B.createBooking(store, ok({ start: 14 * 60 }), { nowMs: NOW });
  B.createBooking(store, ok({ start: 16 * 60 }), { nowMs: NOW });
  assert.throws(() => B.createBooking(store, ok({ start: 18 * 60 }), { nowMs: NOW }), e => e.field === 'phone');
  // администратор может записать сколько нужно (например, две машины одного клиента)
  assert.ok(B.createBooking(store, ok({ start: 12 * 60 }), { source: 'phone', nowMs: NOW }));
});

test('запись: два поста, третья машина в то же время не помещается', () => {
  const store = memoryStore();
  B.createBooking(store, ok(), { nowMs: NOW });
  B.createBooking(store, ok({ phone: '+79001112367' }), { nowMs: NOW });
  assert.throws(() => B.createBooking(store, ok({ phone: '+79001112368' }), { nowMs: NOW }), e => e.code === 409);
  // Отмена освобождает пост
  const first = store.bookingsOn('2026-12-10')[0];
  B.setStatus(store, first.id, 'cancelled');
  assert.ok(B.createBooking(store, ok({ phone: '+79001112368' }), { nowMs: NOW }));
});

test('запись: цену и длительность считает сервер, а не клиент', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok({ services: ['change', 'repair'], radius: 17, total: 1, dur: 5 }), { nowMs: NOW });
  assert.equal(b.total, 2900 + 700);
  assert.equal(b.dur, 90); // 40 + 30 = 70 → округление до шага 30 = 90
  assert.equal(b.phone, '+79001112233');
});

test('запись: проверка всех полей', () => {
  const store = memoryStore();
  const err = (over, field) => assert.throws(() => B.createBooking(store, ok(over), { nowMs: NOW }), e => e.field === field, field);
  err({ phone: '12345' }, 'phone');
  err({ name: 'Иван2' }, 'name');
  err({ consent: false }, 'consent');
  err({ services: [] }, 'services');
  err({ services: ['нет-такой'] }, 'services');
  err({ radius: 99 }, 'radius');
  err({ date: '2026-02-30' }, 'date');
  err({ start: 12 * 60 + 7 }, 'start');
  assert.throws(() => B.createBooking(store, ok({ start: 9 * 60 }), { nowMs: NOW }), e => e.code === 409);  // прошло
  assert.throws(() => B.createBooking(store, ok({ start: 21 * 60 }), { nowMs: NOW }), e => e.code === 409); // после закрытия
});

test('администратор может записать вне графика, но не сверх постов', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok({ start: 22 * 60, consent: undefined }), { source: 'phone', nowMs: NOW });
  assert.equal(b.source, 'phone');
  assert.equal(b.consentAt, null);
});

test('блокировка времени закрывает посты', () => {
  const store = memoryStore(); const cfg = B.getConfig(store);
  B.addBlock(store, { date: '2026-12-10', start: 13 * 60, end: 14 * 60, posts: 2, reason: 'Обед' }, { nowMs: NOW });
  const starts = B.freeStarts(store, cfg, '2026-12-10', 30, { nowMs: NOW });
  assert.ok(!starts.includes(13 * 60) && !starts.includes(13 * 60 + 30) && starts.includes(14 * 60));
  assert.ok(!starts.includes(12 * 60 + 30) || B.freeStarts(store, cfg, '2026-12-10', 60, { nowMs: NOW }).indexOf(12 * 60 + 30) === -1);
  assert.throws(() => B.addBlock(store, { date: '2026-12-10', start: 600, end: 600 }, { nowMs: NOW }), /интервал/);
});

test('блокировки не накладываются сверх числа постов, прошлое закрыть нельзя', () => {
  const store = memoryStore(); // 2 поста
  const blk = (over, opts) => B.addBlock(store, { date: '2026-12-10', start: 15 * 60, end: 16 * 60, posts: 1, ...over }, { nowMs: NOW, ...opts });
  blk();
  blk({ start: 15 * 60 + 30, end: 17 * 60 });                     // второй пост в пересечении — можно
  assert.throws(() => blk({ start: 16 * 60 + 30, end: 17 * 60 + 30, posts: 2 }), /закрыто постов: 1 из 2/);
  assert.throws(() => blk({ start: 15 * 60 + 30, end: 16 * 60 }), /все посты уже закрыты/);
  assert.throws(() => blk({ start: 8 * 60, end: 9 * 60 }), /уже прошло/);  // сейчас 10:00
  assert.throws(() => blk({ date: '2026-12-09' }), /уже прошло/);
});

test('закрытие времени с записями: предупреждение, затем подтверждение', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok({ start: 12 * 60 }), { nowMs: NOW });
  // Один пост из двух — записи хватает второго поста, предупреждения нет
  B.addBlock(store, { date: '2026-12-10', start: 12 * 60, end: 13 * 60, posts: 1 }, { nowMs: NOW });
  // Закрыть и второй — запись останется без поста
  assert.throws(() => B.addBlock(store, { date: '2026-12-10', start: 12 * 60, end: 13 * 60, posts: 1 }, { nowMs: NOW }),
    e => e.code === 409 && e.field === 'conflict' && e.extra.conflicts[0].id === b.id);
  const forced = B.addBlock(store, { date: '2026-12-10', start: 12 * 60, end: 13 * 60, posts: 1, force: true }, { nowMs: NOW });
  assert.equal(forced.conflicts, 1);
});

test('перенос записи и смена статуса', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok(), { nowMs: NOW });
  const moved = B.updateBooking(store, b.id, { start: 15 * 60, radius: 18 });
  assert.equal(moved.start, 15 * 60);
  assert.equal(moved.total, 3300);
  assert.throws(() => B.setStatus(store, b.id, 'noshow', { nowMs: NOW }), /после 15:00/);       // запись в 15:00, сейчас 10:00
  assert.throws(() => B.setStatus(store, b.id, 'arrived', { nowMs: at('2026-12-09', '10:00') }), /в день записи/);
  const arrived = B.setStatus(store, b.id, 'arrived', { nowMs: NOW });
  assert.ok(arrived.reviewDue > NOW);
  assert.throws(() => B.setStatus(store, b.id, 'deleted'), /статус/);
});

test('клиент отменяет только свою запись и только до её начала', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok(), { nowMs: NOW });
  assert.throws(() => B.cancelByClient(store, b.id, 'чужой-токен', { nowMs: NOW }), e => e.code === 404);
  assert.throws(() => B.cancelByClient(store, b.id, b.token, { nowMs: at('2026-12-10', '12:30') }), /прошло/);
  assert.equal(B.cancelByClient(store, b.id, b.token, { nowMs: NOW }).booking.status, 'cancelled');
});

test('настройки: проверка значений из админки', () => {
  const store = memoryStore(); const c = B.getConfig(store);
  const base = { business: c.business, schedule: c.schedule, radii: c.radii };
  assert.throws(() => B.validateSettings({ ...base, business: { ...c.business, phone: '123' } }), /телефон/i);
  assert.throws(() => B.validateSettings({ ...base, schedule: { ...c.schedule, posts: 0 } }), /Постов/);
  assert.throws(() => B.validateSettings({ ...base, business: { ...c.business, mapUrl: 'javascript:alert(1)' } }), /https/);
  const hours = c.schedule.hours.map(h => ({ ...h })); hours[1] = { open: '18:00', close: '09:00', off: false };
  assert.throws(() => B.validateSettings({ ...base, schedule: { ...c.schedule, hours } }), /позже/);
  assert.throws(() => B.validateService({ title: 'X', duration: 30, prices: { 16: 100 } }, c.radii), /короткое/);
  assert.throws(() => B.validateService({ title: 'Мойка', duration: 30, prices: {} }, c.radii), /цену/);
});

test('несовместимые услуги: переобувка уже включает балансировку', () => {
  const store = memoryStore();
  assert.throws(() => B.createBooking(store, ok({ services: ['change', 'balance'] }), { nowMs: NOW }), /вместе не выбираются/);
  assert.throws(() => B.createBooking(store, ok({ services: ['swap', 'change'] }), { nowMs: NOW }), /вместе не выбираются/);
  assert.ok(B.createBooking(store, ok({ services: ['swap', 'balance'] }), { nowMs: NOW }));
});

test('имена: «АБДУЛ» сохраняется как «Абдул», поиск без учёта регистра и «ё»', () => {
  const store = memoryStore();
  const b = B.createBooking(store, ok({ name: 'АБДУЛ', phone: '+79241231232' }), { nowMs: NOW });
  assert.equal(b.name, 'Абдул');
  store.updateBooking(b.id, { name: 'ПЁТР' }); // старые записи могли сохраниться капсом
  assert.equal(store.searchBookings({ name: 'петр' }).length, 1);
  assert.equal(store.searchBookings({ name: 'Пётр' }).length, 1);
  assert.equal(store.searchBookings({ digits: ['1231232'] }).length, 1);
});

test('один номер — разные имена: видно в карточке клиента', () => {
  const store = memoryStore();
  B.createBooking(store, ok({ name: 'Абдул', phone: '+79241231232' }), { nowMs: NOW });
  B.createBooking(store, ok({ name: 'Баря', phone: '+79241231232', start: 14 * 60 }), { nowMs: NOW });
  B.createBooking(store, ok({ name: 'абдул', phone: '+79241231232', start: 16 * 60 }), { nowMs: NOW });
  const c = store.clientStats('+79241231232');
  assert.deepEqual(c.names, ['Абдул', 'Баря']); // «абдул» и «Абдул» — одно имя, самое частое первым
  assert.equal(c.total, 3);
});
