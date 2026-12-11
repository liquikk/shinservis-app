// Время шиномонтажа. Сервер может стоять в другой стране (например, в Европе),
// поэтому «сегодня» и «сейчас» всегда считаем по часовому поясу бизнеса.

const pad = n => String(n).padStart(2, '0');

// { date: 'YYYY-MM-DD', min: минут от полуночи, dow: 0..6 } для момента epoch в поясе tz
function localParts(epoch, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
  });
  const p = Object.fromEntries(f.formatToParts(new Date(epoch)).map(x => [x.type, x.value]));
  const dows = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), dow: dows[p.weekday] };
}

// Смещение пояса относительно UTC в миллисекундах для момента epoch
function offset(epoch, tz) {
  const p = localParts(epoch, tz);
  const [y, m, d] = p.date.split('-').map(Number);
  const asUtc = Date.UTC(y, m - 1, d, 0, p.min);
  return asUtc - Math.floor(epoch / 60000) * 60000;
}

// Местные дата + минуты → момент времени (epoch, мс)
function toEpoch(date, min, tz) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, min);
  let t = guess - offset(guess, tz);
  t = guess - offset(t, tz); // второй проход — на случай перехода на летнее время
  return t;
}

function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.getUTCFullYear() + '-' + pad(dt.getUTCMonth() + 1) + '-' + pad(dt.getUTCDate());
}
function dowOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

module.exports = { localParts, toEpoch, addDays, dowOf };
