// Telegram-бот: уведомления администратору и напоминания клиентам.
// Работает через long polling — публичный адрес и HTTPS не нужны, бот живёт прямо на вашем компьютере.

const fs = require('node:fs');
const path = require('node:path');

const API = (process.env.TG_API || 'https://api.telegram.org') + '/bot';
const REMIND_BEFORE = 120; // за сколько минут напоминать клиенту

const pad = n => String(n).padStart(2, '0');
const hm = m => pad(Math.floor(m / 60)) + ':' + pad(m % 60);
const MON = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const niceDate = date => { const [, mo, d] = date.split('-').map(Number); return d + ' ' + MON[mo - 1]; };
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const startTime = b => { const d = new Date(b.date + 'T00:00:00'); d.setMinutes(b.start); return d; };
const active = b => b.status !== 'noshow' && b.status !== 'cancelled';

function createBot({ token, adminKey, getConfig, getBookings, saveBookings, dataDir }) {
  const stateFile = path.join(dataDir, 'telegram.json');
  let state = { admins: [], offset: 0 };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
  const saveState = () => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); };

  let username = null;
  let stopped = false;

  async function call(method, params = {}) {
    const r = await fetch(API + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(40000)
    });
    const data = await r.json();
    if (!data.ok) throw new Error(method + ': ' + data.description);
    return data.result;
  }
  const say = (chat_id, text, extra = {}) =>
    call('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
      .catch(e => console.error('Telegram:', e.message));

  const services = b => b.services.map(id => getConfig().services.find(s => s.id === id)?.title || id).join(', ');
  const card = b =>
    `<b>${niceDate(b.date)}, ${hm(b.start)}–${hm(b.start + b.dur)}</b>\n` +
    `${esc(services(b))} · R${b.radius} · ${b.total.toLocaleString('ru-RU')} ₽`;

  // ---------- Уведомления администраторам ----------
  function toAdmins(text) { for (const id of state.admins) say(id, text); }

  function notifyNew(b) {
    toAdmins(`🆕 Новая запись ${b.source === 'phone' ? '(по телефону)' : 'онлайн'}\n\n${card(b)}\n${esc(b.name)}, ${esc(b.phone)}`);
  }
  function notifyCancel(b, by) {
    toAdmins(`❌ Клиент отменил запись${by === 'bot' ? ' в Telegram' : ' на сайте'}\n\n${card(b)}\n${esc(b.name)}, ${esc(b.phone)}`);
  }

  // ---------- Входящие сообщения ----------
  async function onMessage(msg) {
    const chat = msg.chat.id;
    const text = (msg.text || '').trim();
    const C = getConfig();

    // /start <код> — клиент пришёл по кнопке со страницы записи
    const start = text.match(/^\/start\s+(\w+)$/);
    if (start) {
      const b = getBookings().find(x => x.tgCode === start[1]);
      if (!b || !active(b)) return say(chat, 'Запись не найдена или уже отменена. Записаться заново можно на сайте.');
      b.tgChatId = chat;
      saveBookings();
      return say(chat,
        `Вы записаны в ${esc(C.name)} ✅\n\n${card(b)}\n📍 ${esc(C.address)}\n\n` +
        `Напомню за ${REMIND_BEFORE / 60} часа до визита.`,
        { reply_markup: { inline_keyboard: [[{ text: 'Отменить запись', callback_data: 'cancel:' + b.id }]] } });
    }
    if (text === '/start') {
      return say(chat, `Здравствуйте! Это бот ${esc(C.name)}.\nЗаписаться можно на сайте, а я пришлю напоминание.\n☎️ ${esc(C.phone)}`);
    }

    // /admin <пароль> — подключить этот чат к уведомлениям
    const admin = text.match(/^\/admin\s+(.+)$/);
    if (admin) {
      if (admin[1] !== adminKey) return say(chat, 'Неверный пароль.');
      if (!state.admins.includes(chat)) { state.admins.push(chat); saveState(); }
      return say(chat, 'Готово! Сюда будут приходить новые записи и отмены.\n/today — записи на сегодня\n/stop — отключить уведомления');
    }
    if (text === '/stop' && state.admins.includes(chat)) {
      state.admins = state.admins.filter(id => id !== chat); saveState();
      return say(chat, 'Уведомления отключены.');
    }
    if (text === '/today' || text === '/tomorrow') {
      if (!state.admins.includes(chat)) return say(chat, 'Эта команда только для администратора.');
      const d = new Date(); if (text === '/tomorrow') d.setDate(d.getDate() + 1);
      const list = getBookings().filter(b => b.date === ymd(d) && active(b)).sort((a, b) => a.start - b.start);
      if (!list.length) return say(chat, `На ${niceDate(ymd(d))} записей нет.`);
      const sum = list.reduce((a, b) => a + b.total, 0);
      return say(chat, `📋 ${niceDate(ymd(d))}: ${list.length} зап., ${sum.toLocaleString('ru-RU')} ₽\n\n` +
        list.map(b => `<b>${hm(b.start)}</b> ${esc(b.name)}, ${esc(b.phone)}\n${esc(services(b))} · R${b.radius}${b.status === 'arrived' ? ' ✅' : ''}`).join('\n\n'));
    }
    return say(chat, `Я присылаю напоминания о записи в ${esc(C.name)}.\n☎️ ${esc(C.phone)}`);
  }

  // Нажатия на кнопки под сообщениями
  async function onCallback(q) {
    const [action, id] = (q.data || '').split(':');
    const b = getBookings().find(x => x.id === id);
    const answer = text => call('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
    // Отменить можно только свою запись — сверяем чат
    if (!b || b.tgChatId !== q.message.chat.id) return answer('Запись не найдена');

    if (action === 'cancel') {
      if (!active(b)) return answer('Запись уже отменена');
      if (startTime(b) < new Date()) return answer('Время записи уже прошло');
      b.status = 'cancelled';
      saveBookings();
      notifyCancel(b, 'bot');
      await call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      await say(q.message.chat.id, `Запись на ${niceDate(b.date)}, ${hm(b.start)} отменена. Будем рады видеть вас в другой раз!`);
      return answer('Отменено');
    }
    if (action === 'ok') {
      await call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return answer('Ждём вас!');
    }
  }

  // ---------- Напоминания ----------
  function remind() {
    const now = Date.now();
    const C = getConfig();
    let changed = false;
    for (const b of getBookings()) {
      if (!b.tgChatId || b.reminded || !active(b)) continue;
      const left = (startTime(b) - now) / 60000;
      if (left <= 0 || left > REMIND_BEFORE) continue;
      b.reminded = true; changed = true;
      say(b.tgChatId,
        `⏰ Напоминаем: ${b.date === ymd(new Date()) ? 'сегодня' : 'завтра'} в <b>${hm(b.start)}</b> вас ждут в ${esc(C.name)}\n\n${card(b)}\n📍 ${esc(C.address)}\n☎️ ${esc(C.phone)}`,
        { reply_markup: { inline_keyboard: [[{ text: 'Приеду 👍', callback_data: 'ok:' + b.id }, { text: 'Отменить', callback_data: 'cancel:' + b.id }]] } });
    }
    if (changed) saveBookings();
  }

  // ---------- Получение сообщений (long polling) ----------
  async function poll() {
    while (!stopped) {
      try {
        if (!username) { username = (await call('getMe')).username; console.log(`Telegram-бот на связи: @${username}`); }
        const updates = await call('getUpdates', { offset: state.offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          state.offset = u.update_id + 1;
          try {
            if (u.message) await onMessage(u.message);
            if (u.callback_query) await onCallback(u.callback_query);
          } catch (e) { console.error('Ошибка обработки сообщения:', e.message); }
        }
        if (updates.length) saveState();
      } catch (e) {
        console.error('Нет связи с Telegram (' + e.message + '). Повтор через 10 секунд. Включён ли VPN?');
        await new Promise(r => setTimeout(r, 10000));
      }
    }
  }

  async function start() {
    try {
      const me = await call('getMe');
      username = me.username;
      await call('setMyCommands', { commands: [{ command: 'start', description: 'О боте' }] }).catch(() => {});
      console.log(`  Telegram-бот: @${username}` + (state.admins.length ? ` (администраторов: ${state.admins.length})` : `  — напишите ему: /admin ${adminKey}`));
    } catch (e) {
      console.error('  Telegram-бот не запустился: ' + e.message + '\n  Проверьте BOT_TOKEN в .env и VPN.');
    }
    poll();
    setInterval(remind, 60000);
    remind();
  }

  return { start, notifyNew, notifyCancel, getUsername: () => username, stop: () => { stopped = true; } };
}

module.exports = { createBot };
