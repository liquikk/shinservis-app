// Отчёты для владельца: сколько заработали, кто приезжал, что заказывают, когда загружены посты.

const tz = require('./tz');

const daysBetween = (from, to) => {
  const [a, b] = [from, to].map(d => { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd); });
  return Math.round((b - a) / 864e5) + 1;
};

// Основные цифры за период
function summarize(store, list) {
  const live = list.filter(b => b.status !== 'cancelled');
  const arrived = list.filter(b => b.status === 'arrived');
  const noshow = list.filter(b => b.status === 'noshow');
  const revenue = arrived.reduce((a, b) => a + b.total, 0);
  // Неявки считаем только среди записей, время которых уже прошло (приехал или не приехал)
  const decided = arrived.length + noshow.length;
  const rated = list.filter(b => b.rating);
  return {
    bookings: live.length,
    arrived: arrived.length,
    noshow: noshow.length,
    cancelled: list.length - live.length,
    revenue,
    avgCheck: arrived.length ? Math.round(revenue / arrived.length) : 0,
    noshowRate: decided ? Math.round(noshow.length / decided * 100) : 0,
    avgRating: rated.length ? Math.round(rated.reduce((a, b) => a + b.rating, 0) / rated.length * 10) / 10 : null,
    ratings: rated.length
  };
}

function buildReport(store, from, to) {
  const list = store.bookingsBetween(from, to);
  const len = daysBetween(from, to);
  const prevTo = tz.addDays(from, -1), prevFrom = tz.addDays(from, -len);
  const totals = summarize(store, list);
  const previous = summarize(store, store.bookingsBetween(prevFrom, prevTo));

  // Новые и постоянные клиенты: новый — тот, чья первая запись попала в этот период
  const phones = [...new Set(list.filter(b => b.status !== 'cancelled' && b.phone).map(b => b.phone))];
  const first = store.firstVisits(phones);
  // Клиенты без записи, не оставившие телефон, — каждый считается новым
  const anonymous = list.filter(b => b.status !== 'cancelled' && !b.phone).length;
  const newClients = phones.filter(p => first[p] >= from).length + anonymous;

  // Услуги: сколько раз заказали и сколько принесли (только приехавшие)
  const services = {};
  for (const b of list) {
    if (b.status === 'cancelled') continue;
    for (const it of b.items) {
      const s = services[it.id] || (services[it.id] = { id: it.id, title: it.title, count: 0, revenue: 0 });
      s.count++;
      if (b.status === 'arrived') s.revenue += it.price;
    }
  }

  const sources = { online: 0, telegram: 0, phone: 0, walkin: 0 };
  const weekday = Array(7).fill(0), hours = Array(24).fill(0);
  const byDay = {};
  for (let i = 0; i < len; i++) { const d = tz.addDays(from, i); byDay[d] = { date: d, bookings: 0, revenue: 0 }; }
  for (const b of list) {
    if (b.status === 'cancelled') continue;
    sources[b.source] = (sources[b.source] || 0) + 1;
    weekday[tz.dowOf(b.date)]++;
    hours[Math.floor(b.start / 60)]++;
    byDay[b.date].bookings++;
    if (b.status === 'arrived') byDay[b.date].revenue += b.total;
  }

  // Отзывы с текстом — владельцу важно прочитать, на что жалуются
  const feedback = list.filter(b => b.feedback).slice(-10).reverse()
    .map(b => ({ date: b.date, name: b.name, rating: b.rating, text: b.feedback }));

  return {
    from, to, days: len, previous: { from: prevFrom, to: prevTo, ...previous },
    totals: { ...totals, clients: phones.length + anonymous, newClients, returningClients: phones.length + anonymous - newClients },
    services: Object.values(services).sort((a, b) => b.revenue - a.revenue || b.count - a.count),
    sources, weekday, hours, byDay: Object.values(byDay), feedback,
    hasSamples: list.some(b => b.sample)
  };
}

module.exports = { buildReport, summarize, daysBetween };
