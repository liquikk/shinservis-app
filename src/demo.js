// Демо-режим для портфолио: вымышленный шиномонтаж, правдоподобные записи,
// каждую ночь данные возвращаются к исходным.

const B = require('./booking');
const tz = require('./tz');

const PASSWORD = 'demo1234';
const NAMES = ['Алексей', 'Мария', 'Дмитрий', 'Ольга', 'Сергей', 'Анна', 'Игорь', 'Екатерина', 'Павел', 'Наталья',
  'Андрей', 'Татьяна', 'Виктор', 'Юлия', 'Роман', 'Светлана', 'Евгений', 'Ирина', 'Максим', 'Елена'];

// Простой генератор случайных чисел с зерном — данные одинаковые в течение дня
function rng(seed) { let x = seed >>> 0 || 1; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296); }

function fill(store) {
  const c = B.getConfig(store);
  const today = B.nowLocal(c).date;
  if (store.bookingsBetween(tz.addDays(today, -1), tz.addDays(today, 6)).length) return;
  const rand = rng(Number(today.replace(/-/g, '')));
  const pick = a => a[Math.floor(rand() * a.length)];
  const step = c.schedule.slotStep;
  for (let d = -1; d < 7; d++) {
    const date = tz.addDays(today, d);
    const h = B.hoursOf(c, date); if (!h) continue;
    for (let m = h.open; m < h.close; m += step) {
      if (rand() > 0.32) continue;
      const services = [pick(c.services).id];
      if (rand() < 0.25) services.push(pick(c.services).id);
      // Заведомо вымышленные номера вида +7 (900) 000-12-34 — чтобы не попасть в чей-то настоящий
      const phone = '+7900000' + String(1000 + Math.floor(rand() * 9000));
      try {
        const b = B.createBooking(store, { date, start: m, services, radius: pick([14, 15, 16, 16, 17, 17, 18]), name: pick(NAMES), phone }, { source: pick(['online', 'online', 'telegram', 'phone']) });
        const now = B.nowLocal(c);
        const past = date < today || (date === today && m + b.dur <= now.min);
        if (past) {
          const st = rand() < 0.88 ? 'arrived' : 'noshow';
          store.updateBooking(b.id, { status: st, ...(st === 'arrived' && rand() < 0.6 ? { rating: rand() < 0.8 ? 5 : 4, reviewState: 'done' } : {}) });
        } else if (rand() < 0.35) store.updateBooking(b.id, { confirmed: true });
      } catch { /* время занято — пропускаем */ }
    }
  }
  store.addBlock({ date: tz.addDays(today, 1), start: 13 * 60, end: 14 * 60, posts: 1, reason: 'Обслуживание подъёмника' });
}

function reset(store, seed) {
  store.wipeData();
  B.seedIfEmpty(store, seed);
  fill(store);
}

module.exports = { PASSWORD, fill, reset };
