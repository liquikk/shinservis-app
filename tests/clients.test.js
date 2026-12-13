const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/booking');
const { buildReport } = require('../src/report');
const { memoryStore, at } = require('./helpers');

const DAY = '2026-12-10', NOW = at(DAY, '10:00');
const book = (store, over) => B.createBooking(store, { date: DAY, start: 12 * 60, services: ['change'], radius: 16, name: 'Иван', phone: '+79001112233', ...over }, { source: 'phone', nowMs: NOW });

test('клиент: имя меняется во всех записях, заметка сохраняется', () => {
  const store = memoryStore();
  book(store, { name: 'Иван' }); book(store, { name: 'Ваня', start: 14 * 60 });
  assert.deepEqual(store.clientStats('+79001112233').names.length, 2);
  const c = B.editClient(store, '8 900 111-22-33', { name: 'иван петров', note: '  Секретки на дисках  ' });
  assert.deepEqual(c.names, ['Иван Петров']);
  assert.equal(c.note, 'Секретки на дисках');
  assert.ok(store.bookingsByPhone('+79001112233').every(b => b.name === 'Иван Петров'));
  // Пустая заметка — удаляется
  assert.equal(B.editClient(store, '+79001112233', { note: '' }).note, '');
  assert.throws(() => B.editClient(store, '+79001112233', { name: 'ааа' }), e => e.field === 'name');
  assert.throws(() => B.editClient(store, '+79004445566', { name: 'Пётр' }), e => e.code === 404);
});

test('клиент: новый номер переносит записи и заметку, совпавший номер объединяет клиентов', () => {
  const store = memoryStore();
  book(store, {}); B.editClient(store, '+79001112233', { note: 'Просит звонить заранее' });
  book(store, { phone: '+79005554433', name: 'Иван', start: 15 * 60 }); B.editClient(store, '+79005554433', { note: 'Свои гайки' });
  const c = B.editClient(store, '+79001112233', { phone: '+7 900 555-44-33' });
  assert.equal(c.phone, '+79005554433'); assert.equal(c.total, 2);
  assert.match(c.note, /Свои гайки/); assert.match(c.note, /звонить заранее/);
  assert.equal(store.clientStats('+79001112233').total, 0);
  assert.throws(() => B.editClient(store, '+79005554433', { phone: '123' }), e => e.field === 'newPhone');
});

test('клиент: удаление данных по просьбе — нельзя при будущих записях, суммы в отчётах остаются', () => {
  const store = memoryStore();
  const a = book(store, { date: '2026-12-09' }); // вчера
  B.setStatus(store, a.id, 'arrived', { nowMs: NOW });
  store.updateBooking(a.id, { feedback: 'Всё хорошо', tgChatId: 123 });
  const future = book(store, { start: 15 * 60 });
  assert.throws(() => B.deleteClient(store, '+79001112233', { nowMs: NOW }), e => e.code === 409);
  B.setStatus(store, future.id, 'cancelled', { nowMs: NOW });
  assert.equal(B.deleteClient(store, '+79001112233', { nowMs: NOW }).removed, 2);
  const left = store.getBooking(a.id);
  assert.equal(left.name, 'Клиент удалён'); assert.equal(left.phone, '');
  assert.equal(left.feedback, null); assert.equal(left.tgChatId, null);
  assert.equal(store.clientStats('+79001112233').total, 0);
  assert.equal(buildReport(store, '2026-12-09', '2026-12-09').totals.revenue, 2500);
});
