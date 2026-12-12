// Приложение: собирает базу, бизнес-логику, бота и HTTP-маршруты.
// createApp() ничего не запускает сам — так его удобно поднимать в тестах.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const V = require('../public/js/validate.js');
const { openDb, createStore } = require('./db');
const B = require('./booking');
const tz = require('./tz');
const { createAuth, rateLimiter } = require('./auth');
const { createBot, verifyInitData } = require('./telegram');
const { HttpError, sendJson, readJson, parseCookies, serveStatic, notFound } = require('./http');
const demo = require('./demo');
const { buildReport, daysBetween } = require('./report');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const listPhotos = () => {
  try { return fs.readdirSync(path.join(PUBLIC, 'img')).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort().slice(0, 8).map(f => '/img/' + encodeURIComponent(f)); }
  catch { return []; }
};

function createApp(opts = {}) {
  const env = { ...process.env, ...opts.env };
  const log = opts.log || console;
  const isDemo = env.DEMO === '1';
  const dataDir = env.DATA_DIR || path.join(ROOT, 'data');
  // У демо своя база: демо-данные никогда не попадут в рабочую
  const db = openDb(opts.dbFile || path.join(dataDir, isDemo ? 'demo.db' : 'shinomontazh.db'));
  const store = createStore(db);

  // Начальные настройки: свой файл (config/seed.local.json) или вымышленный шиномонтаж
  const seedFile = [env.SEED_FILE, isDemo ? null : path.join(ROOT, 'config/seed.local.json'), path.join(ROOT, 'config/seed.example.json')]
    .filter(Boolean).find(f => fs.existsSync(f));
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  if (B.seedIfEmpty(store, seed)) log.info('База создана, настройки взяты из ' + path.relative(ROOT, seedFile));
  // База, созданная прошлой версией в демо-режиме, — подскажем, как начать заново
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/seed.example.json'), 'utf8'));
  if (!isDemo && !env.SEED_FILE && seedFile.endsWith('seed.local.json') && store.getSetting('business').name === example.business.name)
    log.warn('В базе данные демо-шиномонтажа «' + example.business.name + '». Остановите сервер, удалите папку data и запустите снова — подхватятся ваши настройки из config/seed.local.json');

  const auth = createAuth(store, { initialPassword: isDemo ? demo.PASSWORD : env.ADMIN_KEY });
  if (auth.generatedPassword) log.warn(`Пароль администратора: ${auth.generatedPassword} — смените его в настройках`);
  if (isDemo) demo.fill(store);

  const bot = env.BOT_TOKEN ? createBot({ token: env.BOT_TOKEN, store, auth, apiBase: env.TG_API, publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '', webhook: env.TG_WEBHOOK === '1', log }) : null;

  const bookingLimit = rateLimiter(10, 10 * 60000);  // попыток записи с одного IP за 10 минут
  const cancelLimit = rateLimiter(20, 10 * 60000);
  const loginLimit = rateLimiter(5, 15 * 60000);
  const ipOf = req => env.TRUST_PROXY === '1'
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress
    : req.socket.remoteAddress;

  // Cookie с пометкой Secure — только если запрос пришёл по HTTPS (напрямую, через туннель или прокси хостинга).
  // Иначе браузер не сохранит её при входе по http://localhost или по адресу в локальной сети.
  const isHttps = req => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  function setSession(req, res) {
    const s = auth.createSession();
    res.setHeader('Set-Cookie', `sid=${s.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${s.maxAge}${isHttps(req) ? '; Secure' : ''}`);
  }

  // ---------- Маршрутизация ----------
  const routes = [];
  const on = (method, pattern, handler, { admin = false } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([\\w-]+)'; }) + '$');
    routes.push({ method, re, keys, handler, admin });
  };
  const limit = (limiter, key) => { const r = limiter.hit(key); if (!r.ok) throw new HttpError(429, `Слишком много запросов, попробуйте через ${Math.ceil(r.retryAfter / 60)} мин.`); };
  const listParam = v => String(v || '').split(',').filter(Boolean).slice(0, 10);

  // ----- Публичная часть -----
  on('GET', '/api/config', () => {
    const c = B.getConfig(store);
    return {
      business: { ...c.business, phonePretty: V.formatPhone(c.business.phone) },
      schedule: { slotStep: c.schedule.slotStep, daysAhead: c.schedule.daysAhead, posts: c.schedule.posts, hours: c.schedule.hours },
      radii: c.radii,
      services: c.services.map(({ id, title, note, duration, prices, excludes }) => ({ id, title, note, duration, prices, excludes })),
      days: B.bookableDays(c),
      today: B.nowLocal(c).date,
      // Фото из public/img — только те, что реально лежат в папке
      photos: listPhotos(),
      telegram: bot && bot.username ? { username: bot.username } : null,
      demo: isDemo
    };
  });

  on('GET', '/api/slots', ({ query }) => {
    const c = B.getConfig(store);
    const radius = Number(query.get('radius')) || c.radii[0];
    const { dur } = B.buildItems(c, listParam(query.get('services')), radius);
    return { dur, starts: B.freeStarts(store, c, query.get('date'), dur, { online: true }) };
  });

  on('POST', '/api/bookings', async ({ req, body }) => {
    if (body.website) throw new HttpError(400, 'Ошибка отправки'); // скрытое поле-ловушка для ботов-спамеров
    limit(bookingLimit, ipOf(req));
    const tgUser = body.initData ? verifyInitData(body.initData, env.BOT_TOKEN) : null;
    const b = B.createBooking(store, body, { source: tgUser ? 'telegram' : 'online', tgChatId: tgUser ? tgUser.id : null });
    log.info(`Новая запись ${b.date} ${V.minToTime(b.start)} (${b.source})`);
    if (bot) { bot.notifyNew(b); if (tgUser) bot.confirmToClient(b); }
    return [201, { ...B.clientView(b), token: b.token, tgCode: b.tgChatId ? null : b.tgCode }];
  });

  // «Мои записи»: браузер хранит только id и секретный ключ каждой записи
  on('POST', '/api/my', ({ body }) => {
    const list = Array.isArray(body.list) ? body.list.slice(0, 20) : [];
    return list.map(x => store.getBooking(String(x.id || '')))
      .map((b, i) => b && B.safeEqual(list[i].token, b.token) ? B.clientView(b) : null);
  });

  on('DELETE', '/api/bookings/:id', ({ req, params, query }) => {
    limit(cancelLimit, ipOf(req));
    const { booking, changed } = B.cancelByClient(store, params.id, query.get('token'));
    if (changed && bot) bot.notifyCancel(booking);
    return B.clientView(booking);
  });

  // ----- Вход администратора -----
  on('POST', '/api/admin/login', ({ req, res, body }) => {
    const ip = ipOf(req);
    limit(loginLimit, 'login:' + ip);
    if (!auth.check(body.password)) throw new HttpError(401, 'Неверный пароль');
    loginLimit.reset('login:' + ip);
    setSession(req, res);
    return { ok: true };
  });
  // Вход в админку из Telegram: подпись initData проверяется токеном бота,
  // пускаем только тех, кто подключён командой /admin пароль
  on('POST', '/api/admin/tg-login', ({ req, res, body }) => {
    limit(loginLimit, 'tg:' + ipOf(req));
    if (!bot) throw new HttpError(404, 'Бот не подключён');
    const user = verifyInitData(body.initData, env.BOT_TOKEN, 3600);
    if (!user) throw new HttpError(401, 'Не удалось подтвердить вход через Telegram — откройте админку заново из бота');
    if (!store.tgAdmins().includes(user.id)) throw new HttpError(403, 'Этот Telegram не подключён как администратор. Напишите боту: /admin пароль');
    setSession(req, res);
    return { ok: true };
  });
  on('POST', '/api/admin/logout', ({ req, res }) => {
    auth.destroy(parseCookies(req).sid);
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return { ok: true };
  });
  on('GET', '/api/admin/me', () => ({ ok: true, demo: isDemo }), { admin: true });

  // ----- Расписание -----
  const dayData = (c, date, bookings, blocks) => ({
    date, dow: tz.dowOf(date), hours: B.hoursOf(c, date),
    bookings: bookings.filter(b => b.date === date).map(b => B.adminView(b, store)),
    blocks: blocks.filter(x => x.date === date)
  });
  const needDate = d => { if (!V.isDate(d)) throw new HttpError(400, 'Неверная дата'); return d; };

  on('GET', '/api/admin/day', ({ query }) => {
    const c = B.getConfig(store); const date = needDate(query.get('date'));
    const now = B.nowLocal(c);
    return { ...dayData(c, date, store.bookingsOn(date), store.blocksOn(date)), posts: c.schedule.posts, slotStep: c.schedule.slotStep, today: now.date, nowMin: now.min };
  }, { admin: true });

  on('GET', '/api/admin/week', ({ query }) => {
    const c = B.getConfig(store); const from = needDate(query.get('from')); const to = tz.addDays(from, 6);
    const bookings = store.bookingsBetween(from, to), blocks = store.blocksBetween(from, to);
    return { posts: c.schedule.posts, today: B.nowLocal(c).date, days: Array.from({ length: 7 }, (_, i) => dayData(c, tz.addDays(from, i), bookings, blocks)) };
  }, { admin: true });

  on('GET', '/api/admin/slots', ({ query }) => {
    const c = B.getConfig(store, { allServices: true });
    const { dur } = B.buildItems(c, listParam(query.get('services')), Number(query.get('radius')));
    const date = needDate(query.get('date'));
    const now = B.nowLocal(c);
    return { dur, hours: B.hoursOf(c, date), today: now.date, nowMin: now.min, starts: B.freeStarts(store, c, date, dur, { online: false, excludeId: query.get('exclude') }) };
  }, { admin: true });

  on('POST', '/api/admin/bookings', ({ body }) => {
    const b = B.createBooking(store, body, { source: 'phone' });
    return [201, B.adminView(b, store)];
  }, { admin: true });

  on('PATCH', '/api/admin/bookings/:id', ({ params, body }) => {
    const before = store.getBooking(params.id);
    const b = B.updateBooking(store, params.id, body);
    if (bot && before && (before.date !== b.date || before.start !== b.start)) bot.notifyMoved(b);
    return B.adminView(b, store);
  }, { admin: true });

  on('POST', '/api/admin/bookings/:id/status', ({ params, body }) => B.adminView(B.setStatus(store, params.id, body.status), store), { admin: true });

  on('GET', '/api/admin/search', ({ query }) => {
    const qtext = V.cleanText(query.get('q'), 40);
    if (qtext.length < 3) return [];
    const digits = qtext.replace(/\D/g, '');
    const letters = qtext.replace(/[^A-Za-zА-Яа-яЁё \-]/g, '').trim();
    // По телефону: «8 924 123», «+7 924 123» и «924 123» должны находить один и тот же номер
    const needles = [];
    if (digits.length >= 3) {
      needles.push(digits.length >= 11 ? digits.slice(-10) : digits);
      if (digits.length >= 4 && digits.length < 11 && /^[78]/.test(digits)) needles.push(digits.slice(1));
    }
    return store.searchBookings({ name: letters.length >= 2 ? letters : null, digits: needles }).map(b => B.adminView(b, store));
  }, { admin: true });

  // Карточка клиента по номеру: под какими именами записывался, сколько раз приезжал
  on('GET', '/api/admin/client', ({ query }) => {
    const p = V.parsePhone(query.get('phone'));
    if (!p.ok) throw new HttpError(400, p.error);
    return { phone: p.value, ...store.clientStats(p.value), last: store.bookingsByPhone(p.value).slice(0, 5).map(b => B.adminView(b)) };
  }, { admin: true });

  on('POST', '/api/admin/blocks', ({ body }) => [201, B.addBlock(store, body)], { admin: true });
  on('DELETE', '/api/admin/blocks/:id', ({ params }) => {
    if (!store.deleteBlock(Number(params.id))) throw new HttpError(404, 'Блокировка не найдена');
    return { ok: true };
  }, { admin: true });

  // ----- Отчёты -----
  on('GET', '/api/admin/report', ({ query }) => {
    const from = needDate(query.get('from')), to = needDate(query.get('to'));
    if (to < from) throw new HttpError(400, 'Дата «по» раньше даты «с»');
    if (daysBetween(from, to) > 366) throw new HttpError(400, 'Период — не больше года');
    return buildReport(store, from, to);
  }, { admin: true });

  // ----- Тестовые записи для показа -----
  on('POST', '/api/admin/samples', () => {
    if (isDemo) throw new HttpError(403, 'В демо-версии тестовые записи уже есть');
    if (store.countSamples()) throw new HttpError(409, 'Тестовые записи уже добавлены');
    const added = demo.addSamples(store);
    log.info(`Добавлены тестовые записи: ${added}`);
    return { added };
  }, { admin: true });
  on('DELETE', '/api/admin/samples', () => {
    const removed = store.deleteSamples();
    log.info(`Удалены тестовые записи: ${removed}`);
    return { removed };
  }, { admin: true });

  // ----- Настройки -----
  on('GET', '/api/admin/settings', () => {
    const c = B.getConfig(store, { allServices: true });
    return { ...c, telegram: bot ? { username: bot.username, online: bot.online, admins: store.tgAdmins().length, queued: store.outboxSize() } : null, demo: isDemo, samples: store.countSamples() };
  }, { admin: true });
  const demoReadOnly = () => { if (isDemo) throw new HttpError(403, 'В демо-версии настройки только для просмотра'); };
  on('PUT', '/api/admin/settings', ({ body }) => {
    demoReadOnly();
    const s = B.validateSettings(body);
    store.tx(() => { store.setSetting('business', s.business); store.setSetting('schedule', s.schedule); store.setSetting('radii', s.radii); });
    if (bot) bot.updateProfile();
    return s;
  }, { admin: true });
  // Запрет «нельзя вместе» всегда взаимный: отметили у одной услуги — он появится и у второй
  function saveServiceSymmetric(s) {
    store.tx(() => {
      const all = store.listServices({ all: true });
      s.excludes = s.excludes.filter(id => all.some(o => o.id === id));
      store.saveService(s);
      for (const o of all) {
        if (o.id === s.id) continue;
        const has = o.excludes.includes(s.id), should = s.excludes.includes(o.id);
        if (has !== should) store.saveService({ ...o, excludes: should ? o.excludes.concat(s.id) : o.excludes.filter(x => x !== s.id) });
      }
    });
    return s;
  }
  on('PUT', '/api/admin/services/:id', ({ params, body }) => {
    demoReadOnly();
    return saveServiceSymmetric(B.validateService({ ...body, id: params.id }, store.getSetting('radii')));
  }, { admin: true });
  on('POST', '/api/admin/services', ({ body }) => {
    demoReadOnly();
    return [201, saveServiceSymmetric(B.validateService({ ...body, id: null, sort: store.listServices({ all: true }).length }, store.getSetting('radii')))];
  }, { admin: true });
  on('DELETE', '/api/admin/services/:id', ({ params }) => {
    demoReadOnly();
    store.tx(() => {
      store.deleteService(params.id);
      for (const o of store.listServices({ all: true })) if (o.excludes.includes(params.id)) store.saveService({ ...o, excludes: o.excludes.filter(x => x !== params.id) });
    });
    return { ok: true };
  }, { admin: true });

  on('POST', '/api/admin/password', ({ body }) => {
    if (isDemo) throw new HttpError(403, 'В демо-версии пароль не меняется');
    if (!auth.check(body.current)) throw new HttpError(400, 'Текущий пароль неверный', { field: 'current' });
    const err = auth.setPassword(body.next);
    if (err) throw new HttpError(400, err, { field: 'next' });
    return { ok: true };
  }, { admin: true });

  // Выгрузка записей в CSV (открывается в Excel)
  on('GET', '/api/admin/export.csv', ({ query, res }) => {
    const from = needDate(query.get('from')), to = needDate(query.get('to'));
    const STATUS = { new: 'ожидается', arrived: 'приехал', noshow: 'не приехал', cancelled: 'отменена' };
    const SOURCE = { online: 'сайт', telegram: 'Telegram', phone: 'по телефону' };
    const cell = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const rows = [['Дата', 'Время', 'Клиент', 'Телефон', 'Услуги', 'Радиус', 'Сумма', 'Статус', 'Источник', 'Оценка']]
      .concat(store.bookingsBetween(from, to).map(b => [b.date, V.minToTime(b.start), b.name, V.formatPhone(b.phone),
        b.items.map(x => x.title).join(', '), 'R' + b.radius, b.total, STATUS[b.status], SOURCE[b.source] || b.source, b.rating ?? '']));
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="zapisi_${from}_${to}.csv"` });
    res.end('﻿' + rows.map(r => r.map(cell).join(';')).join('\r\n'));
    return null;
  }, { admin: true });

  // Манифест для установки на телефон — с названием из настроек
  on('GET', '/manifest.webmanifest', ({ res }) => {
    const c = B.getConfig(store).business;
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({
      name: c.name + ' — запись', short_name: c.name, start_url: '/', display: 'standalone', lang: 'ru',
      background_color: '#16181c', theme_color: '#16181c',
      icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
    }));
    return null;
  });

  // Вебхук Telegram (включается TG_WEBHOOK=1)
  on('POST', '/tg/webhook', async ({ req, body }) => {
    if (!bot || !(await bot.handleWebhook(req.headers['x-telegram-bot-api-secret-token'], body))) throw new HttpError(403, 'Нет доступа');
    return { ok: true };
  });

  on('GET', '/healthz', () => ({ ok: true, telegram: bot ? bot.online : null }));

  // ---------- Обработчик запросов ----------
  const PAGES = { '/': '/index.html', '/admin': '/admin.html', '/privacy': '/privacy.html' };

  async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const route = routes.find(r => r.method === req.method && r.re.test(url.pathname));
    try {
      if (!route) {
        if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'Нет такого адреса');
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
        return serveStatic(res, PUBLIC, PAGES[url.pathname] || url.pathname);
      }
      if (route.admin && !auth.isValid(parseCookies(req).sid)) throw new HttpError(401, 'Нужно войти');
      const m = url.pathname.match(route.re);
      const params = Object.fromEntries(route.keys.map((k, i) => [k, m[i + 1]]));
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      let out = await route.handler({ req, res, params, query: url.searchParams, body });
      if (out === null) return; // ответ уже отправлен
      const [code, data] = Array.isArray(out) && typeof out[0] === 'number' ? out : [200, out];
      sendJson(res, code, data);
    } catch (e) {
      if (e instanceof B.BookingError) return sendJson(res, e.code, { error: e.message, field: e.field, ...e.extra });
      if (e instanceof HttpError) return sendJson(res, e.code, { error: e.message, ...e.extra });
      log.error('Ошибка сервера:', e);
      sendJson(res, 500, { error: 'Ошибка сервера, попробуйте ещё раз' });
    }
  }

  // ---------- Фоновые задачи ----------
  const timers = [];
  function daily() {
    const c = B.getConfig(store);
    const today = B.nowLocal(c).date;
    if (store.kvGet('daily_done') === today) return;
    store.kvSet('daily_done', today);
    if (isDemo) { demo.reset(store, seed); log.info('Демо: данные обновлены'); return; }
    // Резервная копия раз в сутки, храним 14 последних
    const dir = path.join(dataDir, 'backups');
    try {
      store.backupTo(path.join(dir, `shinomontazh-${today}.db`));
      const old = fs.readdirSync(dir).filter(f => f.endsWith('.db')).sort().slice(0, -14);
      old.forEach(f => fs.unlinkSync(path.join(dir, f)));
      log.info('Резервная копия базы: backups/shinomontazh-' + today + '.db');
    } catch (e) { log.error('Резервная копия не удалась:', e.message); }
  }

  const server = http.createServer(handler);
  return {
    server, store, bot, auth, isDemo,
    // Некоторые хостинги (alwaysdata) передают адрес для прослушивания в переменной IP
    async start(port = Number(env.PORT) || 3000, host = env.IP || env.HOST || '0.0.0.0') {
      await new Promise(r => server.listen(port, host, r));
      if (bot) await bot.start();
      if (opts.jobs !== false) { daily(); timers.push(setInterval(daily, 10 * 60000)); }
      return server.address().port;
    },
    async stop() {
      timers.forEach(clearInterval);
      if (bot) await bot.stop();
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      db.close();
    }
  };
}

module.exports = { createApp };
