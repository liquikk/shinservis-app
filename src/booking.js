// Бизнес-логика записи: настройки, свободное время, создание и изменение записей.
// Здесь нет HTTP и Telegram — только правила, поэтому их легко тестировать.

const crypto = require('node:crypto');
const V = require('../public/js/validate.js');
const tz = require('./tz');

const STATUSES = ['new', 'arrived', 'noshow', 'cancelled'];
// Услуги, которые не заказывают вместе (если в начальных настройках не указано иное)
const DEFAULT_EXCLUDES = { change: ['swap', 'balance'], swap: ['change'] };
const isActive = b => b.status !== 'cancelled' && b.status !== 'noshow';

class BookingError extends Error {
  constructor(message, { field = null, code = 400, extra = {} } = {}) { super(message); this.field = field; this.code = code; this.extra = extra; }
}
const fail = (msg, field, code, extra) => { throw new BookingError(msg, { field, code, extra }); };

// ---------- Настройки ----------
function getConfig(store, { allServices = false } = {}) {
  return {
    business: store.getSetting('business'),
    schedule: store.getSetting('schedule'),
    radii: store.getSetting('radii'),
    services: store.listServices({ all: allServices })
  };
}

function seedIfEmpty(store, seed) {
  if (store.getSetting('business')) return false;
  const s = validateSettings(seed);
  store.tx(() => {
    store.setSetting('business', s.business);
    store.setSetting('schedule', s.schedule);
    store.setSetting('radii', s.radii);
    seed.services.forEach((svc, i) => store.saveService(validateService({ excludes: DEFAULT_EXCLUDES[svc.id] || [], ...svc, sort: i, active: true }, s.radii)));
  });
  return true;
}

function validUrl(v) {
  const s = V.cleanText(v, 300);
  if (!s) return '';
  try { const u = new URL(s); if (u.protocol === 'https:' || u.protocol === 'http:') return u.href; } catch {}
  fail('Ссылка должна начинаться с https://', 'url');
}

// Проверяем настройки целиком: всё, что придёт из админки, должно быть корректным
function validateSettings(input) {
  const b = input.business || {};
  const s = input.schedule || {};
  const name = V.cleanText(b.name, 60);
  if (name.length < 2) fail('Укажите название', 'name');
  const phone = V.parsePhone(b.phone);
  if (!phone.ok) fail('Телефон шиномонтажа: ' + phone.error.toLowerCase(), 'phone');
  const address = V.cleanText(b.address, 120);
  if (address.length < 5) fail('Укажите адрес', 'address');

  const business = {
    name, phone: phone.value, address,
    tagline: V.cleanText(b.tagline, 120),
    operator: V.cleanText(b.operator, 120),
    mapUrl: validUrl(b.mapUrl),
    reviewLinks: { yandex: validUrl(b.reviewLinks?.yandex), gis: validUrl(b.reviewLinks?.gis) }
  };

  let timezone = String(s.timezone || 'Asia/Irkutsk');
  try { new Intl.DateTimeFormat('ru', { timeZone: timezone }); } catch { fail('Неизвестный часовой пояс', 'timezone'); }
  const posts = Number(s.posts), slotStep = Number(s.slotStep), daysAhead = Number(s.daysAhead), minLeadMin = Number(s.minLeadMin);
  if (!V.isInt(posts, 1, 20)) fail('Постов: от 1 до 20', 'posts');
  if (![10, 15, 20, 30, 60].includes(slotStep)) fail('Шаг записи: 10, 15, 20, 30 или 60 минут', 'slotStep');
  if (!V.isInt(daysAhead, 1, 60)) fail('Запись вперёд: от 1 до 60 дней', 'daysAhead');
  if (!V.isInt(minLeadMin, 0, 24 * 60)) fail('Минимальное время до записи: от 0 до 1440 минут', 'minLeadMin');
  if (!Array.isArray(s.hours) || s.hours.length !== 7) fail('Нужен график на 7 дней', 'hours');
  const hours = s.hours.map((h, i) => {
    if (h.off) return { open: '00:00', close: '24:00', off: true };
    if (!V.isTime(h.open) || !V.isTime(h.close)) fail('Время в графике: ЧЧ:ММ', 'hours');
    const o = V.timeToMin(h.open), c = V.timeToMin(h.close);
    if (c <= o) fail('В графике время закрытия должно быть позже открытия (день ' + i + ')', 'hours');
    if (o % slotStep || c % slotStep) fail('Время в графике должно быть кратно шагу записи (' + slotStep + ' мин)', 'hours');
    return { open: h.open, close: h.close, off: false };
  });

  const radii = [...new Set((input.radii || []).map(Number))].filter(r => V.isInt(r, 10, 30)).sort((a, b) => a - b);
  if (!radii.length) fail('Добавьте хотя бы один радиус', 'radii');

  return { business, schedule: { timezone, posts, slotStep, daysAhead, minLeadMin, hours }, radii };
}

function validateService(input, radii) {
  const id = String(input.id || '').trim() || crypto.randomBytes(4).toString('hex');
  if (!/^[a-z0-9_-]{1,32}$/.test(id)) fail('Неверный код услуги', 'id');
  const title = V.cleanText(input.title, 60);
  if (title.length < 2) fail('Название услуги слишком короткое', 'title');
  const duration = Number(input.duration);
  if (!V.isInt(duration, 5, 480)) fail('Длительность: от 5 до 480 минут', 'duration');
  const prices = {};
  for (const r of radii) {
    const v = input.prices?.[r];
    if (v === '' || v == null) continue; // нет цены — услуга для этого радиуса недоступна
    const n = Number(v);
    if (!V.isInt(n, 0, 1000000)) fail(`Цена для R${r}: целое число рублей`, 'prices');
    prices[r] = n;
  }
  if (!Object.keys(prices).length) fail('Укажите цену хотя бы для одного радиуса', 'prices');
  const excludes = [...new Set((Array.isArray(input.excludes) ? input.excludes : []).map(String))]
    .filter(x => /^[a-z0-9_-]{1,32}$/.test(x) && x !== id).slice(0, 30);
  return { id, title, note: V.cleanText(input.note, 120), duration, prices, sort: Number(input.sort) || 0, active: input.active !== false, excludes };
}

// ---------- Время ----------
function nowLocal(cfg, nowMs = Date.now()) { return tz.localParts(nowMs, cfg.schedule.timezone); }

function hoursOf(cfg, date) {
  const h = cfg.schedule.hours[tz.dowOf(date)];
  return h.off ? null : { open: V.timeToMin(h.open), close: V.timeToMin(h.close) };
}

// Список дней, доступных для онлайн-записи
function bookableDays(cfg, nowMs = Date.now()) {
  const today = nowLocal(cfg, nowMs).date;
  return Array.from({ length: cfg.schedule.daysAhead }, (_, i) => {
    const date = tz.addDays(today, i);
    return { date, dow: tz.dowOf(date), open: !!hoursOf(cfg, date) };
  });
}

// Сколько постов свободно в минуту m
function freePostsAt(cfg, bookings, blocks, m, excludeId) {
  let used = 0;
  for (const b of bookings) if (b.id !== excludeId && isActive(b) && m >= b.start && m < b.start + b.dur) used++;
  for (const x of blocks) if (m >= x.start && m < x.end) used += x.posts;
  return cfg.schedule.posts - used;
}
function fits(cfg, bookings, blocks, start, dur, excludeId) {
  if (start < 0 || start + dur > 24 * 60) return false;
  for (let m = start; m < start + dur; m += cfg.schedule.slotStep) {
    if (freePostsAt(cfg, bookings, blocks, m, excludeId) <= 0) return false;
  }
  return true;
}

// Свободные начала записи на день.
// online: только рабочие часы, не раньше чем через minLeadMin, не дальше daysAhead.
function freeStarts(store, cfg, date, dur, { online = true, excludeId = null, nowMs = Date.now() } = {}) {
  if (!V.isDate(date)) return [];
  const step = cfg.schedule.slotStep;
  const bookings = store.bookingsOn(date);
  const blocks = store.blocksOn(date);
  let from = 0, to = 24 * 60;
  if (online) {
    if (!bookableDays(cfg, nowMs).some(d => d.date === date && d.open)) return [];
    const h = hoursOf(cfg, date);
    from = h.open; to = h.close;
    const now = nowLocal(cfg, nowMs);
    if (date === now.date) from = Math.max(from, Math.ceil((now.min + cfg.schedule.minLeadMin) / step) * step);
  }
  const out = [];
  for (let m = from; m + dur <= to; m += step) if (fits(cfg, bookings, blocks, m, dur, excludeId)) out.push(m);
  return out;
}

// ---------- Состав записи ----------
function buildItems(cfg, serviceIds, radius) {
  if (!Array.isArray(serviceIds) || !serviceIds.length) fail('Выберите хотя бы одну услугу', 'services');
  if (!cfg.radii.includes(radius)) fail('Выберите радиус из списка', 'radius');
  const ids = [...new Set(serviceIds.map(String))];
  if (ids.length > 10) fail('Слишком много услуг', 'services');
  const chosen = ids.map(id => cfg.services.find(x => x.id === id));
  // Несовместимые услуги: достаточно, чтобы запрет был указан у одной из двух
  for (const a of chosen) for (const b of chosen) {
    if (a && b && a !== b && (a.excludes || []).includes(b.id))
      fail(`«${a.title}» и «${b.title}» вместе не выбираются — оставьте одну из них`, 'services');
  }
  const items = ids.map(id => {
    const s = cfg.services.find(x => x.id === id);
    if (!s) fail('Услуга не найдена — обновите страницу', 'services');
    const price = s.prices[radius];
    if (price == null) fail(`«${s.title}» для R${radius} не делаем — позвоните нам`, 'services');
    return { id: s.id, title: s.title, price, duration: s.duration };
  });
  const step = cfg.schedule.slotStep;
  const dur = Math.ceil(items.reduce((a, x) => a + x.duration, 0) / step) * step;
  return { items: items.map(({ duration, ...x }) => x), dur, total: items.reduce((a, x) => a + x.price, 0) };
}

// ---------- Создание ----------
function createBooking(store, input, { source = 'online', tgChatId = null, nowMs = Date.now() } = {}) {
  const cfg = getConfig(store);
  const online = source !== 'phone';
  const name = V.parseName(input.name);
  if (!name.ok) fail(name.error, 'name');
  const phone = V.parsePhone(input.phone);
  if (!phone.ok) fail(phone.error, 'phone');
  if (online && input.consent !== true) fail('Нужно согласие на обработку персональных данных', 'consent');
  if (!V.isDate(input.date)) fail('Неверная дата', 'date');
  const start = Number(input.start);
  if (!Number.isInteger(start) || start % cfg.schedule.slotStep) fail('Неверное время', 'start');
  const { items, dur, total } = buildItems(cfg, input.services, Number(input.radius));

  return store.tx(() => {
    if (online) {
      // Защита от дублей и спама: одна машина — одна запись на время, не больше 3 будущих записей на номер
      const today = nowLocal(cfg, nowMs).date;
      const mine = store.bookingsByPhone(phone.value).filter(b => b.status === 'new' && b.date >= today);
      if (mine.some(b => b.date === input.date && start < b.start + b.dur && b.start < start + dur))
        fail('На этот номер уже есть запись в это время', 'start', 409);
      if (mine.length >= 3) fail('На этот номер уже 3 записи. Чтобы записать ещё, позвоните нам', 'phone');
    }
    const free = freeStarts(store, cfg, input.date, dur, { online, nowMs });
    if (!free.includes(start)) fail('Это время уже заняли или оно недоступно — выберите другое', 'start', 409);
    return store.insertBooking({
      id: crypto.randomUUID(), token: crypto.randomBytes(16).toString('hex'), tgCode: crypto.randomBytes(8).toString('hex'),
      date: input.date, start, dur, items, radius: Number(input.radius), total,
      name: name.value, phone: phone.value, source, tgChatId,
      consentAt: online ? new Date(nowMs).toISOString() : null
    });
  });
}

// ---------- Живая очередь ----------
// Клиент приехал без записи: ищем ближайшие окна сегодня, начиная с текущего слота
// (время округляем до шага сетки: в 14:07 при шаге 30 мин — окно 14:00, в 14:20 — 14:30).
function walkInStarts(store, cfg, dur, nowMs = Date.now()) {
  const now = nowLocal(cfg, nowMs);
  const h = hoursOf(cfg, now.date);
  if (!h) return { date: now.date, nowMin: now.min, starts: [], reason: 'Сегодня выходной по графику — запишите клиента на другой день' };
  const step = cfg.schedule.slotStep;
  const from = Math.max(h.open, Math.round(now.min / step) * step);
  const starts = freeStarts(store, cfg, now.date, dur, { online: false, nowMs }).filter(m => m >= from && m + dur <= h.close);
  const reason = starts.length ? null : now.min >= h.close ? 'Рабочий день уже закончился' : 'До конца рабочего дня свободного окна нет';
  return { date: now.date, nowMin: now.min, starts, reason };
}

// Имя и телефон у клиента без записи — по желанию
function optionalName(v) {
  if (!String(v ?? '').trim()) return WALKIN_NAME;
  const n = V.parseName(v); if (!n.ok) fail(n.error, 'name'); return n.value;
}
function optionalPhone(v) {
  if (!String(v ?? '').trim()) return '';
  const p = V.parsePhone(v); if (!p.ok) fail(p.error, 'phone'); return p.value;
}
const WALKIN_NAME = 'Без записи';

function createWalkIn(store, input, { nowMs = Date.now() } = {}) {
  const cfg = getConfig(store, { allServices: true });
  const name = optionalName(input.name), phone = optionalPhone(input.phone);
  const { items, dur, total } = buildItems(cfg, input.services, Number(input.radius));
  return store.tx(() => {
    const w = walkInStarts(store, cfg, dur, nowMs);
    if (!w.starts.length) fail(w.reason, 'start', 409);
    const start = input.start == null ? w.starts[0] : Number(input.start);
    if (!w.starts.includes(start)) fail('Это окно уже заняли — выберите другое', 'start', 409);
    const b = store.insertBooking({
      id: crypto.randomUUID(), token: crypto.randomBytes(16).toString('hex'), tgCode: crypto.randomBytes(8).toString('hex'),
      date: w.date, start, dur, items, radius: Number(input.radius), total,
      name, phone, source: 'walkin', tgChatId: null, consentAt: null
    });
    // Окно уже началось — клиент на месте, сразу отмечаем «приехал»
    return start <= w.nowMin ? store.updateBooking(b.id, { status: 'arrived' }) : b;
  });
}

// ---------- Клиенты ----------
// Клиент = номер телефона. Изменения применяются ко всем его записям.
const DELETED_NAME = 'Клиент удалён';
function editClient(store, phoneIn, input) {
  const p = V.parsePhone(phoneIn); if (!p.ok) fail(p.error, 'phone');
  const phone = p.value;
  if (!store.clientStats(phone).total) fail('Клиент не найден', null, 404);
  const name = input.name == null || !String(input.name).trim() ? null : V.parseName(input.name);
  if (name && !name.ok) fail(name.error, 'name');
  const next = input.phone == null || !String(input.phone).trim() ? null : V.parsePhone(input.phone);
  if (next && !next.ok) fail(next.error, 'newPhone');
  const note = input.note == null ? null : V.cleanText(input.note, 300);
  return store.tx(() => {
    if (name) store.renameClient(phone, name.value);
    if (note != null) store.setClientNote(phone, note);
    const target = next ? next.value : phone;
    if (target !== phone) store.changeClientPhone(phone, target);
    return { phone: target, ...store.clientStats(target) };
  });
}
function deleteClient(store, phoneIn, { nowMs = Date.now() } = {}) {
  const p = V.parsePhone(phoneIn); if (!p.ok) fail(p.error, 'phone');
  const today = nowLocal(getConfig(store), nowMs).date;
  const upcoming = store.bookingsByPhone(p.value).filter(b => b.status === 'new' && b.date >= today);
  if (upcoming.length) fail(`У клиента есть будущие записи (${upcoming.length}) — сначала отмените их`, null, 409);
  const n = store.tx(() => store.anonymizeClient(p.value, DELETED_NAME));
  if (!n) fail('Клиент не найден', null, 404);
  return { removed: n };
}

// ---------- Изменения ----------
function updateBooking(store, id, input) {
  const b = store.getBooking(id);
  if (!b) fail('Запись не найдена', null, 404);
  if (b.status === 'cancelled') fail('Запись отменена — сначала верните её', null, 409);
  const cfg = getConfig(store, { allServices: true });
  let name, phone;
  if (b.source === 'walkin') { name = { value: optionalName(input.name ?? b.name) }; phone = { value: optionalPhone(input.phone ?? b.phone) }; }
  else {
    name = V.parseName(input.name ?? b.name); if (!name.ok) fail(name.error, 'name');
    phone = V.parsePhone(input.phone ?? b.phone); if (!phone.ok) fail(phone.error, 'phone');
  }
  const date = input.date ?? b.date; if (!V.isDate(date)) fail('Неверная дата', 'date');
  const start = Number(input.start ?? b.start);
  const radius = Number(input.radius ?? b.radius);
  const serviceIds = input.services ?? b.items.map(x => x.id);
  // Если состав и радиус не меняли — сохраняем старые цены
  const same = radius === b.radius && JSON.stringify(serviceIds) === JSON.stringify(b.items.map(x => x.id));
  const built = same ? { items: b.items, dur: b.dur, total: b.total } : buildItems(cfg, serviceIds, radius);
  return store.tx(() => {
    if (!freeStarts(store, cfg, date, built.dur, { online: false, excludeId: id }).includes(start))
      fail('В это время нет свободного поста', 'start', 409);
    const moved = date !== b.date || start !== b.start;
    return store.updateBooking(id, { date, start, radius, name: name.value, phone: phone.value, ...built,
      ...(moved ? { reminded: false, confirmed: false } : {}) });
  });
}

function setStatus(store, id, status, { by = 'admin', nowMs = Date.now() } = {}) {
  if (!STATUSES.includes(status)) fail('Неверный статус', 'status');
  const b = store.getBooking(id);
  if (!b) fail('Запись не найдена', null, 404);
  if (b.status === status) return b;
  // «Приехал» и «Не приехал» — только в день записи (или задним числом), «Не приехал» — не раньше её начала
  if (status === 'arrived' || status === 'noshow') {
    const now = nowLocal(getConfig(store), nowMs);
    if (b.date > now.date) fail('Отметить «' + (status === 'arrived' ? 'приехал' : 'не приехал') + '» можно только в день записи', 'status', 409);
    if (status === 'noshow' && b.date === now.date && b.start > now.min) fail('«Не приехал» можно отметить после ' + V.minToTime(b.start), 'status', 409);
  }
  return store.tx(() => {
    // Вернуть отменённую или «не приехал» можно, только если время ещё свободно
    if (!isActive(b) && (status === 'new' || status === 'arrived')) {
      const cfg = getConfig(store);
      const bookings = store.bookingsOn(b.date), blocks = store.blocksOn(b.date);
      if (!fits(cfg, bookings, blocks, b.start, b.dur, b.id)) fail('Это время уже занято другой записью', 'status', 409);
    }
    const fields = { status, cancelledBy: status === 'cancelled' ? by : null };
    if (status === 'arrived' && b.reviewDue == null) {
      // Отзыв попросим через час после окончания услуги (по времени шиномонтажа)
      const cfg = getConfig(store);
      fields.reviewDue = Math.max(nowMs, tz.toEpoch(b.date, b.start + b.dur, cfg.schedule.timezone)) + 60 * 60000;
    }
    return store.updateBooking(id, fields);
  });
}

function cancelByClient(store, id, token, { by = 'client', nowMs = Date.now() } = {}) {
  const b = store.getBooking(id);
  if (!b || !safeEqual(token, b.token)) fail('Запись не найдена', null, 404);
  if (b.status === 'cancelled') return { booking: b, changed: false };
  if (b.status !== 'new') fail('Эту запись уже нельзя отменить', null, 409);
  const cfg = getConfig(store);
  if (tz.toEpoch(b.date, b.start, cfg.schedule.timezone) < nowMs) fail('Время записи уже прошло', null, 409);
  return { booking: store.updateBooking(id, { status: 'cancelled', cancelledBy: by }), changed: true };
}

// ---------- Блокировки ----------
function addBlock(store, input, { nowMs = Date.now() } = {}) {
  const cfg = getConfig(store);
  if (!V.isDate(input.date)) fail('Неверная дата', 'date');
  const start = Number(input.start), end = Number(input.end), total = cfg.schedule.posts;
  const posts = Number(input.posts ?? total);
  const step = cfg.schedule.slotStep;
  if (!V.isInt(start, 0, 1440) || !V.isInt(end, 0, 1440) || end <= start || start % step || end % step) fail('Неверный интервал', 'start');
  if (!V.isInt(posts, 1, total)) fail('Неверное число постов', 'posts');
  const now = nowLocal(cfg, nowMs);
  if (input.date < now.date || (input.date === now.date && end <= now.min)) fail('Это время уже прошло', 'start');

  const blocks = store.blocksOn(input.date);
  const bookings = store.bookingsOn(input.date).filter(isActive);
  const blockedAt = m => blocks.filter(x => m >= x.start && m < x.end).reduce((a, x) => a + x.posts, 0);
  // Нельзя закрыть больше постов, чем есть: проверяем каждую минуту интервала с шагом записи
  for (let m = start; m < end; m += step) {
    const already = blockedAt(m);
    if (already + posts > total) {
      fail(already >= total
        ? `В ${V.minToTime(m)} все посты уже закрыты — удалите или измените прежнюю блокировку`
        : `В ${V.minToTime(m)} уже закрыто постов: ${already} из ${total}. Можно закрыть ещё ${total - already}`, 'posts');
    }
  }
  // Записи, которым не хватит поста после закрытия, — предупреждаем, если администратор не подтвердил
  const conflicts = [];
  for (const b of bookings) {
    if (b.start >= end || b.start + b.dur <= start) continue;
    for (let m = Math.max(b.start, start); m < Math.min(b.start + b.dur, end); m += step) {
      const used = bookings.filter(x => m >= x.start && m < x.start + x.dur).length;
      if (used + blockedAt(m) + posts > total) { conflicts.push(b); break; }
    }
  }
  if (conflicts.length && input.force !== true) {
    fail(`В это время есть записи, которым не хватит поста: ${conflicts.map(b => V.minToTime(b.start) + ' ' + b.name).join(', ')}. Предупредите клиентов или перенесите записи.`,
      'conflict', 409, { conflicts: conflicts.map(b => ({ id: b.id, start: b.start, name: b.name, phone: b.phone })) });
  }
  const block = store.addBlock({ date: input.date, start, end, posts, reason: V.cleanText(input.reason, 80) });
  return { ...block, conflicts: conflicts.length };
}

// ---------- Представления ----------
// Что видит клиент о своей записи: без токена и чужих данных
const clientView = b => ({ id: b.id, date: b.date, start: b.start, dur: b.dur, items: b.items, radius: b.radius,
  total: b.total, status: b.status, confirmed: b.confirmed, telegram: !!b.tgChatId });

const adminView = (b, store) => {
  const { token, tgCode, ...rest } = b;
  return { ...rest, telegram: !!b.tgChatId, client: store && b.phone ? store.clientStats(b.phone) : undefined };
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = {
  BookingError, STATUSES, isActive, getConfig, seedIfEmpty, validateSettings, validateService,
  bookableDays, freeStarts, fits, hoursOf, nowLocal, buildItems,
  createBooking, createWalkIn, walkInStarts, editClient, deleteClient, updateBooking, setStatus, cancelByClient, addBlock, clientView, adminView, safeEqual
};
