// Telegram-бот: уведомления администраторам, подтверждения, напоминания и отзывы клиентов.
// Сообщения не отправляются напрямую, а кладутся в очередь (таблица outbox):
// если Telegram недоступен, они уйдут, когда связь вернётся.

const crypto = require('node:crypto');
const V = require('../public/js/validate.js');
const B = require('./booking');
const { buildReport } = require('./report');
const tz = require('./tz');

const REMIND_BEFORE_MIN = 120;
const MON = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const niceDate = date => { const [, m, d] = date.split('-').map(Number); return d + ' ' + MON[m - 1]; };
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const rub = n => n.toLocaleString('ru-RU') + ' ₽';

// Проверка данных, которые Telegram передаёт в мини-приложение (initData).
// Подпись делается токеном бота — подделать пользователя без токена нельзя.
function verifyInitData(initData, botToken, maxAgeSec = 24 * 3600) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(check).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expected, 'hex'))) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;
  try { const user = JSON.parse(params.get('user')); return user && Number.isInteger(user.id) ? user : null; } catch { return null; }
}

// webhook: true — Telegram сам присылает сообщения на наш HTTPS-адрес (нужно для хостингов,
// где сервер «засыпает»: входящее сообщение его разбудит). Иначе — long polling.
function createBot({ token, store, auth, apiBase = 'https://api.telegram.org', publicUrl = '', webhook = false, log = console }) {
  const API = apiBase.replace(/\/$/, '') + '/bot' + token + '/';
  const cfg = () => B.getConfig(store);
  const webAppUrl = /^https:\/\//.test(publicUrl) ? publicUrl.replace(/\/$/, '') + '/' : null;
  // Секрет вебхука: Telegram присылает его в заголовке, чужие запросы отбрасываем
  const webhookSecret = crypto.createHash('sha256').update('webhook:' + token).digest('hex').slice(0, 48);
  const useWebhook = !!(webhook && webAppUrl);
  const adminLimiter = require('./auth').rateLimiter(5, 15 * 60000);
  let username = null, running = false, online = false;
  const timers = [];

  async function call(method, params = {}) {
    try {
      const r = await fetch(API + method, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params), signal: AbortSignal.timeout(method === 'getUpdates' ? 40000 : 15000)
      });
      const data = await r.json();
      online = true;
      return data;
    } catch (e) {
      online = false;
      return { ok: false, network: true, description: e.message };
    }
  }

  // ---------- Очередь ----------
  const send = (chatId, text, extra = {}) =>
    store.enqueue(chatId, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

  let flushing = null;
  function flush() {
    if (flushing) return flushing; // уже отправляем — ждём ту же отправку
    flushing = (async () => {
      store.dropOldMessages(Date.now() - 24 * 3600e3); // сутки не получилось — уже неактуально
      for (const m of store.dueMessages(Date.now())) {
        if (!running && !api._testing) break;
        const r = await call(m.method, m.payload);
        if (r.ok) { store.messageDone(m.id); continue; }
        if (r.network || r.error_code >= 500) { store.messageRetry(m.id, Date.now() + Math.min(600e3, 10e3 * 2 ** m.attempts)); break; }
        if (r.error_code === 429) { store.messageRetry(m.id, Date.now() + (r.parameters?.retry_after || 5) * 1000); break; }
        // 400/403: чат удалён, бот заблокирован и т. п. — повторять бессмысленно
        log.warn(`Telegram: сообщение в чат ${m.chat_id} не доставлено: ${r.description}`);
        store.messageDone(m.id);
      }
    })().catch(e => log.error('Telegram: ошибка отправки', e)).finally(() => { flushing = null; });
    return flushing;
  }

  // ---------- Тексты ----------
  const card = b =>
    `<b>${niceDate(b.date)}, ${V.minToTime(b.start)}–${V.minToTime(b.start + b.dur)}</b>\n` +
    `${esc(b.items.map(x => x.title).join(', '))} · R${b.radius} · ${rub(b.total)}`;
  const who = b => `${esc(b.name)}, ${b.phone ? V.formatPhone(b.phone) : 'без телефона'}`;
  const toAdmins = (text, extra) => { for (const id of store.tgAdmins()) send(id, text, extra); };
  const SOURCE = { online: 'онлайн', telegram: 'через Telegram', phone: 'по телефону', walkin: 'без записи' };

  const api = {
    get username() { return username; },
    get online() { return online; },
    webAppUrl,

    notifyNew(b) {
      // С этого номера записывались под другими именами — стоит уточнить, кто приедет
      const other = store.namesByPhone(b.phone).filter(n => V.searchKey(n) !== V.searchKey(b.name));
      toAdmins(`🆕 Новая запись ${SOURCE[b.source] || ''}\n\n${card(b)}\n${who(b)}` +
        (other.length ? `\n⚠️ С этого номера раньше записывались как: ${esc(other.join(', '))}` : ''));
    },
    notifyCancel(b) {
      const by = b.cancelledBy === 'telegram' ? ' в Telegram' : b.cancelledBy === 'client' ? ' на сайте' : '';
      toAdmins(`❌ Клиент отменил запись${by}\n\n${card(b)}\n${who(b)}`);
    },
    // Подтверждение клиенту сразу после записи через мини-приложение
    confirmToClient(b) {
      const c = cfg().business;
      send(b.tgChatId, `Вы записаны в ${esc(c.name)} ✅\n\n${card(b)}\n📍 ${esc(c.address)}\n\nНапомню за ${REMIND_BEFORE_MIN / 60} часа до визита.`,
        { reply_markup: { inline_keyboard: [[{ text: 'Отменить запись', callback_data: 'cancel:' + b.id }]] } });
    },
    // Администратор перенёс запись — предупреждаем клиента
    notifyMoved(b) {
      if (!b.tgChatId || !B.isActive(b)) return;
      send(b.tgChatId, `🔁 Время вашей записи изменено\n\n${card(b)}\n\nЕсли не подходит, позвоните: ${V.formatPhone(cfg().business.phone)}`);
    },

    async start() {
      running = true;
      const me = await call('getMe');
      if (me.ok) username = me.result.username;
      else log.warn('Telegram: ' + (me.network ? 'нет связи (включён ли VPN?)' : me.description));
      await setupMenu();
      if (useWebhook) {
        const r = await call('setWebhook', { url: webAppUrl + 'tg/webhook', secret_token: webhookSecret, allowed_updates: ['message', 'callback_query'] });
        if (r.ok) log.info('Telegram: сообщения приходят через вебхук ' + webAppUrl + 'tg/webhook');
        else log.warn('Telegram: не удалось включить вебхук: ' + r.description);
      } else {
        // Если раньше был включён вебхук, getUpdates не работает — выключаем его
        await call('deleteWebhook', {});
        poll();
      }
      timers.push(setInterval(flush, 3000), setInterval(jobs, 60000));
      jobs();
      return me.ok;
    },
    async stop() { running = false; timers.forEach(clearInterval); if (flushing) await flushing; },
    // Для тестов
    // Входящее обновление от Telegram через вебхук
    async handleWebhook(secret, update) {
      const a = Buffer.from(String(secret || '')), b = Buffer.from(webhookSecret);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
      if (!username) { const me = await call('getMe'); if (me.ok) username = me.result.username; }
      handle(update).catch(e => log.error('Telegram: ошибка обработки', e));
      return true;
    },
    useWebhook,
    // Настройки изменили в админке — обновляем описание бота
    updateProfile: () => updateProfile().catch(e => log.warn('Telegram: описание не обновлено: ' + e.message)),
    _handle: update => handle(update), _jobs: () => jobs(), _flush: () => flush(), _testing: false
  };

  // ---------- Меню бота ----------
  const CLIENT_COMMANDS = [
    { command: 'start', description: 'Записаться' },
    { command: 'my', description: 'Мои записи' },
    { command: 'contacts', description: 'Адрес и телефон' }
  ];
  // У администратора — только свои команды, без клиентских
  const ADMIN_COMMANDS = [
    { command: 'panel', description: 'Открыть админку' },
    { command: 'today', description: 'Записи на сегодня' },
    { command: 'tomorrow', description: 'Записи на завтра' },
    { command: 'report', description: 'Итоги недели' },
    { command: 'stop', description: 'Отключить уведомления' }
  ];
  // Кнопки внизу экрана вместо клавиатуры
  const BTN = { book: '📅 Записаться', my: '🗂 Мои записи', contacts: '📍 Адрес и телефон',
    panel: '🛠 Админка', today: '📋 Сегодня', tomorrow: '📋 Завтра', report: '📊 Отчёт', stop: '🔕 Отключить уведомления' };
  const clientKeyboard = () => ({ reply_markup: { resize_keyboard: true, is_persistent: true,
    keyboard: [[{ text: BTN.book }], [{ text: BTN.my }, { text: BTN.contacts }]] } });
  const adminKeyboard = () => ({ reply_markup: { resize_keyboard: true, is_persistent: true,
    keyboard: [[{ text: BTN.panel }], [{ text: BTN.today }, { text: BTN.tomorrow }], [{ text: BTN.report }, { text: BTN.stop }]] } });
  const keyboardFor = chat => store.tgAdmins().includes(chat) ? adminKeyboard() : clientKeyboard();
  // Кнопка мини-приложения работает только с HTTPS-адресом
  const bookButton = () => webAppUrl ? { reply_markup: { inline_keyboard: [[{ text: '📅 Записаться', web_app: { url: webAppUrl } }]] } } : {};
  const adminUrl = webAppUrl ? webAppUrl + 'admin' : null;
  const panelButton = () => ({ reply_markup: { inline_keyboard: [[{ text: '🛠 Открыть админку', web_app: { url: adminUrl } }]] } });
  // Кнопка меню слева от поля ввода: у клиентов — запись, у администратора — админка
  const adminMenuButton = chat => adminUrl
    ? call('setChatMenuButton', { chat_id: chat, menu_button: { type: 'web_app', text: 'Админка', web_app: { url: adminUrl } } })
    : call('setChatMenuButton', { chat_id: chat, menu_button: { type: 'commands' } });

  // Описание бота берётся из настроек шиномонтажа: его видят до нажатия «Старт» и в профиле бота.
  // Отправляем, только если текст изменился, — у Telegram на это есть ограничение частоты.
  async function updateProfile() {
    const c = cfg();
    const b = c.business;
    const allDay = c.schedule.hours.every(h => !h.off && h.open === '00:00' && h.close === '24:00');
    const description = (`🛞 ${b.name} — онлайн-запись на шиномонтаж.\n\n` +
      `Выберите услугу, радиус и свободное время — без звонков${allDay ? ', круглосуточно' : ''}. ` +
      'Пришлём подтверждение и напомним о визите за 2 часа, отменить запись можно кнопкой.\n\n' +
      `📍 ${b.address}\n☎️ ${V.formatPhone(b.phone)}`).slice(0, 512);
    const short = `${b.name}: запись на шиномонтаж онлайн. ${b.address}`.slice(0, 120);
    const sent = store.kvGet('tg_profile', {});
    if (sent.description !== description) {
      const r = await call('setMyDescription', { description });
      if (r.ok) sent.description = description;
    }
    if (sent.short !== short) {
      const r = await call('setMyShortDescription', { short_description: short });
      if (r.ok) sent.short = short;
    }
    store.kvSet('tg_profile', sent);
  }

  async function setupMenu() {
    await updateProfile();
    await call('setMyCommands', { commands: CLIENT_COMMANDS });
    if (webAppUrl) await call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Записаться', web_app: { url: webAppUrl } } });
    else await call('setChatMenuButton', { menu_button: { type: 'commands' } });
    for (const id of store.tgAdmins()) {
      await call('setMyCommands', { commands: ADMIN_COMMANDS, scope: { type: 'chat', chat_id: id } });
      await adminMenuButton(id);
    }
  }

  // ---------- Входящие ----------
  async function poll() {
    while (running) {
      const r = await call('getUpdates', { offset: store.kvGet('tg_offset', 0), timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!r.ok) {
        if (r.error_code === 401) { log.error('Telegram: неверный BOT_TOKEN — бот остановлен'); running = false; return; }
        await new Promise(res => setTimeout(res, 10000));
        continue;
      }
      if (!username) { const me = await call('getMe'); if (me.ok) { username = me.result.username; log.info('Telegram: связь есть, бот @' + username); await setupMenu(); } }
      for (const u of r.result) {
        store.kvSet('tg_offset', u.update_id + 1);
        try { await handle(u); } catch (e) { log.error('Telegram: ошибка обработки', e); }
      }
    }
  }

  async function handle(u) {
    if (u.message) return onMessage(u.message);
    if (u.callback_query) return onCallback(u.callback_query);
  }

  function contacts(chat) {
    const c = cfg().business;
    return send(chat, `<b>${esc(c.name)}</b>\n📍 ${esc(c.address)}\n☎️ ${V.formatPhone(c.phone)}` + (c.mapUrl ? `\n🗺 <a href="${esc(c.mapUrl)}">Открыть на карте</a>` : ''), keyboardFor(chat));
  }

  function bookInfo(chat) {
    if (webAppUrl) return send(chat, 'Выберите услугу и время — откроется запись прямо в Telegram:', bookButton());
    return send(chat, 'Онлайн-запись в Telegram скоро заработает. Пока записаться можно на сайте или по телефону ' + V.formatPhone(cfg().business.phone) + '.', keyboardFor(chat));
  }

  // Будущие записи этого чата, у каждой — кнопка отмены
  function myBookings(chat) {
    const today = B.nowLocal(cfg()).date;
    const list = store.bookingsByChat(chat, today).filter(b => b.status === 'new');
    if (!list.length) return send(chat, 'Активных записей нет.' + (webAppUrl ? ' Записаться можно по кнопке ниже.' : ''), webAppUrl ? bookButton() : keyboardFor(chat));
    send(chat, `🗂 Ваши записи: ${list.length}`, keyboardFor(chat));
    for (const b of list) send(chat, card(b) + (b.confirmed ? '\n👍 Вы подтвердили визит' : ''),
      { reply_markup: { inline_keyboard: [[{ text: 'Отменить запись', callback_data: 'cancel:' + b.id }]] } });
  }

  function daySchedule(chat, plusDays) {
    const conf = cfg();
    const date = tz.addDays(B.nowLocal(conf).date, plusDays);
    const list = store.bookingsOn(date).filter(B.isActive);
    if (!list.length) return send(chat, `На ${niceDate(date)} записей нет.`, adminKeyboard());
    const sum = list.reduce((a, b) => a + b.total, 0);
    return send(chat, `📋 ${niceDate(date)}: ${list.length} зап., ${rub(sum)}\n\n` + list.map(b =>
      `<b>${V.minToTime(b.start)}</b> ${who(b)}${b.status === 'arrived' ? ' ✅' : b.confirmed ? ' 👍' : ''}\n${esc(b.items.map(x => x.title).join(', '))} · R${b.radius}`).join('\n\n'), adminKeyboard());
  }

  // Итоги последних 7 дней в сравнении с предыдущими 7
  function weekReport(chat) {
    const today = B.nowLocal(cfg()).date;
    const r = buildReport(store, tz.addDays(today, -6), today);
    const t = r.totals, p = r.previous;
    const diff = (a, b) => !b ? '' : ` (${a >= b ? '+' : ''}${Math.round((a - b) / b * 100)}%)`;
    const top = r.services.slice(0, 3).map(s => `• ${esc(s.title)} — ${s.count} шт., ${rub(s.revenue)}`).join('\n');
    return send(chat,
      `📊 <b>Итоги за 7 дней</b> (${niceDate(r.from)} — ${niceDate(r.to)})\n\n` +
      `Выручка: <b>${rub(t.revenue)}</b>${diff(t.revenue, p.revenue)}\n` +
      `Записей: ${t.bookings}${diff(t.bookings, p.bookings)}, приехали ${t.arrived}\n` +
      `Средний чек: ${rub(t.avgCheck)}\n` +
      `Не приехали: ${t.noshow} (${t.noshowRate}%) · отменили: ${t.cancelled}\n` +
      `Клиентов: ${t.clients}, из них новых ${t.newClients}\n` +
      (t.avgRating ? `Оценка: ${t.avgRating}★ (${t.ratings})\n` : '') +
      (top ? `\n<b>Популярные услуги</b>\n${top}` : '') +
      (r.hasSamples ? '\n\n<i>В цифрах есть тестовые записи.</i>' : '') +
      (adminUrl ? '\n\nПодробнее — во вкладке «Отчёты» в админке.' : ''), adminKeyboard());
  }

  // Сообщения администратора: только его кнопки и команды
  function onAdminMessage(chat, text) {
    if (text === '/stop' || text === BTN.stop) {
      store.removeTgAdmin(chat);
      call('deleteMyCommands', { scope: { type: 'chat', chat_id: chat } });
      call('setChatMenuButton', { chat_id: chat }); // вернуть кнопку меню как у всех
      return send(chat, 'Уведомления отключены, вы больше не администратор в этом чате. Подключиться снова: /admin пароль', clientKeyboard());
    }
    if (text === '/today' || text === BTN.today) return daySchedule(chat, 0);
    if (text === '/tomorrow' || text === BTN.tomorrow) return daySchedule(chat, 1);
    if (text === '/report' || text === BTN.report) return weekReport(chat);
    if (text === '/panel' || text === BTN.panel) {
      if (adminUrl) return send(chat, 'Админка откроется прямо в Telegram:', panelButton());
      return send(chat, 'Чтобы админка открывалась из Telegram, серверу нужен HTTPS-адрес (PUBLIC_URL в .env). Пока откройте её в браузере на компьютере: /admin', adminKeyboard());
    }
    const start = text.match(/^\/start\s+([a-f0-9]{16})$/);
    if (start) return send(chat, 'Это ссылка для клиента. Вы подключены как администратор — чтобы проверить клиентскую часть, используйте другой аккаунт Telegram.', adminKeyboard());
    const conf = cfg();
    const today = store.bookingsOn(B.nowLocal(conf).date).filter(B.isActive).length;
    return send(chat, `🛠 ${esc(conf.business.name)} — меню администратора\nСегодня записей: ${today}`, adminKeyboard());
  }

  function onMessage(msg) {
    if (msg.chat.type !== 'private') return; // в группах не работаем
    const chat = msg.chat.id;
    const text = String(msg.text || '').trim();
    const c = cfg().business;

    // Клиент пришёл по кнопке «Напомнить в Telegram» со страницы записи
    const start = text.match(/^\/start\s+([a-f0-9]{16})$/);
    if (start) {
      const b = store.getBookingByTgCode(start[1]);
      if (!b || !B.isActive(b) || b.status !== 'new') return send(chat, 'Запись не найдена или уже неактуальна.', keyboardFor(chat));
      if (b.tgChatId && b.tgChatId !== chat) return send(chat, 'Эта запись уже привязана к другому Telegram.', keyboardFor(chat));
      const linked = store.updateBooking(b.id, { tgChatId: chat });
      send(chat, 'Готово, запись привязана к этому чату.', keyboardFor(chat));
      return api.confirmToClient(linked);
    }
    const isAdmin = store.tgAdmins().includes(chat);
    if (isAdmin && !text.startsWith('/admin')) return onAdminMessage(chat, text);

    if (text === '/start' || text === '/help') {
      send(chat, `Здравствуйте! Это бот ${esc(c.name)} 🛞\n\n` +
        'Здесь можно записаться, посмотреть и отменить свои записи. Перед визитом пришлю напоминание.' +
        `\n📍 ${esc(c.address)}\n☎️ ${V.formatPhone(c.phone)}`, keyboardFor(chat));
      if (webAppUrl) send(chat, 'Записаться можно прямо здесь:', bookButton());
      return;
    }
    if (text === '/my' || text === BTN.my) return myBookings(chat);
    if (text === '/contacts' || text === BTN.contacts) return contacts(chat);
    if (text === '/book' || text === BTN.book) return bookInfo(chat);

    // Подключение администратора: /admin пароль
    const adm = text.match(/^\/admin\s+(.+)$/);
    if (adm) {
      // Сообщение с паролем убираем из переписки сразу — и с верным, и с неверным
      if (msg.message_id) call('deleteMessage', { chat_id: chat, message_id: msg.message_id });
      if (!adminLimiter.hit('chat:' + chat).ok || auth.locked()) return send(chat, 'Слишком много попыток. Попробуйте через 15 минут.');
      if (!auth.check(adm[1])) return send(chat, 'Неверный пароль.');
      if (isAdmin) return send(chat, 'Этот чат уже подключён как администратор.', adminKeyboard());
      store.addTgAdmin(chat);
      call('setMyCommands', { commands: ADMIN_COMMANDS, scope: { type: 'chat', chat_id: chat } });
      adminMenuButton(chat);
      send(chat, 'Готово! Вы администратор. Сюда будут приходить новые записи, отмены и отзывы.\n\n' +
        (adminUrl ? 'Админка открывается кнопкой «Админка» — без пароля, Telegram подтверждает, что это вы.' : 'Кнопка админки в Telegram появится, когда у сервера будет HTTPS-адрес (PUBLIC_URL).'), adminKeyboard());
      if (adminUrl) send(chat, 'Открыть админку:', panelButton());
      return;
    }

    // Клиент пишет, что не понравилось, после низкой оценки
    const fb = text && !text.startsWith('/') ? store.awaitingFeedback(chat) : null;
    if (fb) {
      const feedback = V.cleanText(text, 1000);
      store.updateBooking(fb.id, { feedback, reviewState: 'done' });
      toAdmins(`💬 Отзыв клиента (${fb.rating}★)\n\n${card(fb)}\n${who(fb)}\n\n«${esc(feedback)}»`);
      return send(chat, 'Спасибо, передали руководителю. Постараемся исправиться!', keyboardFor(chat));
    }
    return send(chat, 'Выберите действие на кнопках внизу 👇', keyboardFor(chat));
  }

  async function onCallback(q) {
    const answer = text => call('answerCallbackQuery', { callback_query_id: q.id, text });
    const clearButtons = () => call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
    const [action, id, arg] = String(q.data || '').split(':');
    const b = id && store.getBooking(id);
    // Нажать кнопку можно только в своём чате
    if (!b || b.tgChatId !== q.message.chat.id) return answer('Запись не найдена');
    const chat = q.message.chat.id;

    if (action === 'cancel') {
      try {
        const { booking, changed } = B.cancelByClient(store, b.id, b.token, { by: 'telegram' });
        await clearButtons();
        if (changed) {
          api.notifyCancel(booking);
          send(chat, `Запись на ${niceDate(b.date)}, ${V.minToTime(b.start)} отменена. Будем рады видеть вас в другой раз!`, bookButton());
        }
        return answer(changed ? 'Запись отменена' : 'Запись уже отменена');
      } catch (e) { return answer(e.message); }
    }
    if (action === 'ok') {
      if (b.status === 'new') store.updateBooking(b.id, { confirmed: true });
      await clearButtons();
      return answer('Ждём вас!');
    }
    if (action === 'rate') {
      const n = Number(arg);
      if (!V.isInt(n, 1, 5) || b.reviewState !== 'asked') return answer('Спасибо!');
      await clearButtons();
      const links = cfg().business.reviewLinks || {};
      if (n >= 4) {
        store.updateBooking(b.id, { rating: n, reviewState: 'done' });
        const buttons = [links.yandex && { text: 'Отзыв на Яндекс Картах', url: links.yandex }, links.gis && { text: 'Отзыв в 2ГИС', url: links.gis }].filter(Boolean);
        send(chat, 'Спасибо за оценку! 🙌' + (buttons.length ? '\nЕсли не сложно, оставьте пару слов на картах — это очень помогает нам.' : ''),
          buttons.length ? { reply_markup: { inline_keyboard: buttons.map(x => [x]) } } : {});
        toAdmins(`⭐ Оценка ${n}/5\n${card(b)}\n${who(b)}`);
      } else {
        store.updateBooking(b.id, { rating: n, reviewState: 'awaiting_text' });
        send(chat, 'Жаль, что не всё понравилось. Напишите в ответ, что пошло не так, — сообщение получит руководитель.');
        toAdmins(`⚠️ Низкая оценка ${n}/5\n${card(b)}\n${who(b)}\nЖдём комментарий клиента.`);
      }
      return answer('Спасибо!');
    }
    return answer('');
  }

  // ---------- Задачи по расписанию ----------
  function jobs() {
    const conf = cfg();
    const now = B.nowLocal(conf);
    const nowMs = Date.now();
    // Напоминания за 2 часа
    for (const b of store.bookingsWithTelegram(now.date, tz.addDays(now.date, 1))) {
      if (b.reminded || b.status !== 'new') continue;
      const left = (tz.toEpoch(b.date, b.start, conf.schedule.timezone) - nowMs) / 60000;
      if (left <= 0 || left > REMIND_BEFORE_MIN) continue;
      store.updateBooking(b.id, { reminded: true });
      if (left < 20) continue; // записались только что — напоминать поздно
      send(b.tgChatId,
        `⏰ Напоминаем: ${b.date === now.date ? 'сегодня' : 'завтра'} в <b>${V.minToTime(b.start)}</b> вас ждут в ${esc(conf.business.name)}\n\n${card(b)}\n📍 ${esc(conf.business.address)}\n☎️ ${V.formatPhone(conf.business.phone)}`,
        { reply_markup: { inline_keyboard: [[{ text: 'Приеду 👍', callback_data: 'ok:' + b.id }, { text: 'Отменить', callback_data: 'cancel:' + b.id }]] } });
    }
    // Просьба оценить визит
    for (const b of store.reviewsDue(nowMs)) {
      store.updateBooking(b.id, { reviewState: b.tgChatId ? 'asked' : 'skipped' });
      if (!b.tgChatId) continue;
      send(b.tgChatId, `Спасибо, что выбрали ${esc(conf.business.name)}! Как всё прошло?`,
        { reply_markup: { inline_keyboard: [[1, 2, 3, 4, 5].map(n => ({ text: n + '★', callback_data: `rate:${b.id}:${n}` }))] } });
    }
    return flush();
  }

  return api;
}

module.exports = { createBot, verifyInitData };
