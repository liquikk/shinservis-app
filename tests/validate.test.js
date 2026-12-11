const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../public/js/validate.js');

test('телефон: принимает разные форматы и приводит к +7XXXXXXXXXX', () => {
  for (const v of ['+7 900 111-22-33', '8 (900) 111-22-33', '89001112233', '79001112233', '9001112233', '+7(900)1112233'])
    assert.equal(V.parsePhone(v).value, '+79001112233', v);
  assert.equal(V.parsePhone('8 (3952) 55-01-23').value, '+73952550123');
  assert.equal(V.formatPhone('+73952550123'), '+7 (3952) 55-01-23');
  assert.equal(V.formatPhone('+73955041234'), '+7 (39550) 4-12-34');
  assert.equal(V.parsePhone('+79001112233').pretty, '+7 (900) 111-22-33');
});

test('телефон: отклоняет случайные числа и мусор', () => {
  const bad = ['', '12345', '123456789012345', '+1 202 555 0123', '+44 20 7946 0958', '0123456789', '5551234567',
    '+7 900 000-00-00', '+7 999 999-99-99', '+7 900 123-45-67', 'abc', '89001112233a', '+7 900 544 43 6', '++79001112233', '7+9001112233',
    '1 900 111-22-33', '+7 900 111-22-336'];
  for (const v of bad) assert.equal(V.parsePhone(v).ok, false, 'должен быть отклонён: ' + v);
  assert.match(V.parsePhone('12345').error, /не хватает/);
  assert.match(V.parsePhone('890011122331').error, /лишние/);
  assert.match(V.parsePhone('+44 20 7946 0958').error, /российские/);
});

test('маска телефона при вводе', () => {
  assert.equal(V.maskPhone('8'), '+7');
  assert.equal(V.maskPhone('89'), '+7 (9');
  assert.equal(V.maskPhone('8900544'), '+7 (900) 544');
  assert.equal(V.maskPhone('89001112233'), '+7 (900) 111-22-33');
  assert.equal(V.maskPhone('8900111223399999'), '+7 (900) 111-22-33');
});

test('имя', () => {
  assert.equal(V.parseName('  Иван   Петров ').value, 'Иван Петров');
  assert.equal(V.parseName('Анна-Мария').ok, true);
  assert.equal(V.parseName("O'Neil").ok, true);
  for (const v of ['', 'А', 'Иван2', '12345', '<script>', 'x'.repeat(41), '---', '@@@']) assert.equal(V.parseName(v).ok, false, v);
});

test('дата и время', () => {
  assert.equal(V.isDate('2026-12-10'), true);
  for (const v of ['2026-02-30', '2026-13-01', '10.12.2026', '2026-1-1', '', '1900-01-01']) assert.equal(V.isDate(v), false, v);
  assert.equal(V.isTime('24:00'), true);
  assert.equal(V.isTime('24:30'), false);
  assert.equal(V.timeToMin('13:30'), 810);
  assert.equal(V.minToTime(810), '13:30');
});
