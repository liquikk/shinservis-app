// Правдоподобные записи для показа: демо-режим для портфолио и «тестовые записи» в рабочей версии.

const B = require('./booking');
const tz = require('./tz');

const PASSWORD = 'demo1234';
const NAMES = ['Алексей', 'Мария', 'Дмитрий', 'Ольга', 'Сергей', 'Анна', 'Игорь', 'Екатерина', 'Павел', 'Наталья',
  'Андрей', 'Татьяна', 'Виктор', 'Юлия', 'Роман', 'Светлана', 'Евгений', 'Ирина', 'Максим', 'Елена'];
const FEEDBACK = ['Долго ждал, хотя был записан', 'Не предупредили, что балансировка платная отдельно', 'Грязно в зале ожидания'];

// Генератор случайных чисел с зерном — одинаковые данные при одинаковом зерне
function rng(seed) { let x = seed >>> 0 || 1; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Записи с from до to дней от сегодня (from может быть отрицательным — прошлое).
// В прошлом — приехал / не приехал / отменена, с оценками; в будущем — ожидаются.
function generate(store, { from = -1, to = 6, sample = false, density = 0.32 } = {}) {
  const c = B.getConfig(store);
  const now = B.nowLocal(c);
  const rand = rng(Number(now.date.replace(/-/g, '')) + from * 7);
  const pick = a => a[Math.floor(rand() * a.length)];
  const step = c.schedule.slotStep;
  // Переобувка — самая частая услуга, сварка дисков — редкая
  const WEIGHTS = { change: 45, balance: 15, repair: 15, swap: 10, storage: 8, weld: 5 };
  const pool = c.services.flatMap(s => Array(WEIGHTS[s.id] || 8).fill(s.id));
  const pickService = () => pick(pool);
  // Постоянные клиенты: небольшой пул телефонов, чтобы в истории были повторные визиты
  const clients = Array.from({ length: 60 }, (_, i) => ({ name: NAMES[i % NAMES.length],
    // Заведомо вымышленные номера вида +7 (900) 000-12-34 — чтобы не попасть в чей-то настоящий
    phone: '+7900000' + String(1000 + Math.floor(rand() * 9000)) }));
  let created = 0;
  for (let d = from; d <= to; d++) {
    const date = tz.addDays(now.date, d);
    const h = B.hoursOf(c, date); if (!h) continue;
    // По выходным и в начале недели загрузка выше — как в жизни
    const dow = tz.dowOf(date);
    const k = density * (dow === 6 || dow === 0 ? 1.35 : dow === 1 ? 1.15 : 1);
    // У круглосуточного шиномонтажа ночью почти никого нет
    for (let m = h.open; m < h.close; m += step) {
      const hour = m / 60;
      const nightFactor = hour < 7 || hour >= 22 ? 0.15 : 1;
      if (rand() > k * nightFactor) continue;
      const services = [pickService()];
      if (rand() < 0.2) services.push(pickService());
      // Примерно каждый четвёртый — новый клиент, остальные из постоянных
      const client = rand() < 0.25 ? { name: pick(NAMES), phone: '+7900000' + String(1000 + Math.floor(rand() * 9000)) } : pick(clients);
      try {
        // Через «запись по телефону»: она не ограничена временем, поэтому можно создавать историю
        const b = B.createBooking(store, { date, start: m, services, radius: pick([14, 15, 16, 16, 17, 17, 18, 19]),
          name: client.name, phone: client.phone }, { source: 'phone' });
        const fields = { source: pick(['online', 'online', 'telegram', 'phone']), sample };
        const past = d < 0 || (d === 0 && m + b.dur <= now.min);
        if (past) {
          const r = rand();
          fields.status = r < 0.82 ? 'arrived' : r < 0.9 ? 'noshow' : 'cancelled';
          // Часть приехавших — без записи (живая очередь), некоторые не оставили телефон
          if (fields.status === 'arrived' && rand() < 0.15) {
            fields.source = 'walkin';
            if (rand() < 0.5) { fields.name = 'Без записи'; fields.phone = ''; }
          }
          if (fields.status === 'cancelled') fields.cancelledBy = 'client';
          if (fields.status === 'arrived' && rand() < 0.55) {
            const q = rand();
            fields.rating = q < 0.78 ? 5 : q < 0.96 ? 4 : 2;
            fields.reviewState = 'done';
            if (fields.rating <= 3) fields.feedback = pick(FEEDBACK);
          }
        } else if (rand() < 0.35) fields.confirmed = true;
        store.updateBooking(b.id, fields);
        created++;
      } catch { /* время занято — пропускаем */ }
    }
  }
  return created;
}

// Демо-режим: неделя записей, если их ещё нет
function fill(store) {
  const c = B.getConfig(store);
  const today = B.nowLocal(c).date;
  if (store.bookingsBetween(tz.addDays(today, -1), tz.addDays(today, 6)).length) return;
  generate(store, { from: -70, to: 6 });
  try { B.addBlock(store, { date: tz.addDays(today, 1), start: 13 * 60, end: 14 * 60, posts: 1, reason: 'Обслуживание подъёмника', force: true }); } catch { /* нет места — без блокировки */ }
}

function reset(store, seed) {
  store.wipeData();
  B.seedIfEmpty(store, seed);
  fill(store);
}

// Рабочая версия: тестовые записи для показа, помечены и удаляются отдельно от настоящих
function addSamples(store) { return generate(store, { from: -70, to: 6, sample: true }); }

module.exports = { PASSWORD, fill, reset, generate, addSamples };
