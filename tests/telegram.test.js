const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { createApp } = require('../src/app');
const { verifyInitData } = require('../src/telegram');
const B = require('../src/booking');
const tz = require('../src/tz');
const { tmpDir, silent } = require('./helpers');

const TOKEN = '123456:TEST-token';

function signInitData(user, token = TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const p = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAE', user: JSON.stringify(user) });
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

test('мини-приложение: подпись Telegram проверяется', () => {
  const user = { id: 777, first_name: 'Иван' };
  assert.equal(verifyInitData(signInitData(user), TOKEN).id, 777);
  assert.equal(verifyInitData(signInitData(user, 'другой:токен'), TOKEN), null);           // подделка
  assert.equal(verifyInitData(signInitData(user).replace('777', '778'), TOKEN), null);       // изменили пользователя
  assert.equal(verifyInitData(signInitData(user, TOKEN, 1000), TOKEN), null);                // устарело
  assert.equal(verifyInitData('', TOKEN), null);
});

// ---------- Имитация Telegram Bot API ----------
let sent = [], fail = 0;
const mock = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => {
    const method = req.url.split('/').pop(); const p = body ? JSON.parse(body) : {};
    res.setHeader('Content-Type', 'application/json');
    if (method === 'getUpdates') return setTimeout(() => res.end('{"ok":true,"result":[]}'), 50);
    if (method === 'getMe') return res.end('{"ok":true,"result":{"username":"test_bot"}}');
    if (fail > 0 && method === 'sendMessage') { fail--; res.statusCode = 502; return res.end('{"ok":false,"error_code":502,"description":"Bad Gateway"}'); }
    sent.push({ method, ...p });
    res.end('{"ok":true,"result":{"message_id":1}}');
  });
});

let app, base, bot;
const msg = (chat, text) => bot._handle({ message: { chat: { id: chat, type: 'private' }, text } });
const cb = (chat, data) => bot._handle({ callback_query: { id: 'q', data, message: { chat: { id: chat }, message_id: 5 } } });
const texts = chat => sent.filter(m => m.method === 'sendMessage' && m.chat_id === chat).map(m => m.text);
const flush = async () => { await bot._flush(); app.store.db.exec('UPDATE outbox SET next_try = 0'); await bot._flush(); };

test.before(async () => {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  app = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, 'fixtures/seed-24h.json'),
    ADMIN_KEY: 'test-pass-1', BOT_TOKEN: TOKEN, TG_API: 'http://127.0.0.1:' + mock.address().port, PUBLIC_URL: 'https://example.ru' } });
  base = 'http://127.0.0.1:' + await app.start(0, '127.0.0.1');
  bot = app.bot;
});
test.after(async () => { await app.stop(); mock.close(); });

// Запись примерно через час (шиномонтаж круглосуточный)
function soon(minutes = 60) {
  const cfg = B.getConfig(app.store);
  // Округляем вверх до получаса сам момент времени, а потом берём дату и время — так 23:45 + округление = завтра 00:00
  const at = Math.ceil((Date.now() + minutes * 60000) / 1800e3) * 1800e3;
  const t = tz.localParts(at, cfg.schedule.timezone);
  return { date: t.date, start: t.min };
}

test('подключение администратора по паролю', async () => {
  await msg(100, '/admin неверный'); await flush();
  assert.match(texts(100).at(-1), /Неверный пароль/);
  await msg(100, '/admin test-pass-1'); await flush();
  assert.ok(texts(100).some(x => /Готово! Вы администратор/.test(x)));
  assert.deepEqual(app.store.tgAdmins(), [100]);
  await msg(300, '/today'); await flush();
  assert.doesNotMatch(texts(300).join(), /📋/); // чужой не видит расписание
});

test('запись через мини-приложение: подтверждение клиенту и уведомление администратору', async () => {
  const s = soon(180);
  const r = await fetch(base + '/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...s, services: ['change'], radius: 16, name: 'Пётр', phone: '+79001112233', consent: true, initData: signInitData({ id: 555, first_name: 'Пётр' }) }) });
  const b = await r.json();
  assert.equal(r.status, 201);
  assert.equal(b.telegram, true); assert.equal(b.tgCode, null);
  await flush();
  assert.match(texts(555).at(-1), /Вы записаны/);
  assert.match(texts(100).at(-1), /Новая запись через Telegram/);
  // Тот же номер, другое имя — администратор видит предупреждение
  const s2 = soon(300);
  bot.notifyNew(B.createBooking(app.store, { ...s2, services: ['repair'], radius: 16, name: 'Баря', phone: '+79001112233', consent: true }, { source: 'online' }));
  await flush();
  assert.match(texts(100).at(-1), /раньше записывались как: Пётр/);
  assert.ok(sent.some(m => m.method === 'setChatMenuButton' && m.menu_button.web_app.url === 'https://example.ru/'));
  // Описание бота собрано из настроек
  const desc = sent.find(m => m.method === 'setMyDescription');
  assert.match(desc.description, /Шинный двор 24 — онлайн-запись[\s\S]*круглосуточно[\s\S]*Демонстрационная/);
  assert.ok(desc.description.length <= 512);
  assert.ok(sent.find(m => m.method === 'setMyShortDescription').short_description.length <= 120);
});

test('напоминание, «Приеду» и отмена кнопкой только из своего чата', async () => {
  const s = soon(60);
  const b = B.createBooking(app.store, { ...s, services: ['repair'], radius: 16, name: 'Анна', phone: '+79140001122' }, { source: 'phone' });
  await msg(200, '/start ' + b.tgCode); await flush();
  assert.match(texts(200).at(-1), /Вы записаны/);
  await msg(201, '/start ' + b.tgCode); await flush();
  assert.match(texts(201).at(-1), /другому Telegram/);
  await bot._jobs(); await flush();
  assert.match(texts(200).at(-1), /Напоминаем/);
  await bot._jobs(); await flush();
  assert.equal(texts(200).filter(t => /Напоминаем/.test(t)).length, 1); // не дублируется
  await cb(200, 'ok:' + b.id);
  assert.equal(app.store.getBooking(b.id).confirmed, true);
  await cb(999, 'cancel:' + b.id);
  assert.equal(app.store.getBooking(b.id).status, 'new');
  await cb(200, 'cancel:' + b.id); await flush();
  assert.equal(app.store.getBooking(b.id).status, 'cancelled');
  assert.match(texts(100).at(-1), /отменил запись в Telegram/);
});

test('отзыв после визита: низкая оценка → комментарий руководителю', async () => {
  const s = soon(240);
  const b = B.createBooking(app.store, { ...s, services: ['balance'], radius: 16, name: 'Олег', phone: '+79140001133' }, { source: 'phone', tgChatId: 400 });
  app.store.updateBooking(b.id, { status: 'arrived', reviewDue: Date.now() - 1000 });
  await bot._jobs(); await flush();
  assert.match(texts(400).at(-1), /Как всё прошло/);
  await cb(400, `rate:${b.id}:2`); await flush();
  assert.match(texts(400).at(-1), /что пошло не так/);
  await msg(400, 'Долго ждал в очереди'); await flush();
  assert.equal(app.store.getBooking(b.id).feedback, 'Долго ждал в очереди');
  assert.match(texts(100).at(-1), /Долго ждал/);
});

test('очередь: если Telegram недоступен, сообщение уйдёт позже', async () => {
  const before = texts(100).length;
  fail = 1;
  bot.notifyNew(B.createBooking(app.store, { ...soon(300), services: ['repair'], radius: 16, name: 'Вера', phone: '+79140001144', consent: true }, { source: 'online' }));
  await bot._flush(); // первая попытка — Telegram отвечает ошибкой
  assert.equal(texts(100).length, before);
  assert.equal(app.store.outboxSize(), 1);
  assert.ok(app.store.dueMessages(Date.now()).length === 0); // повтор отложен
  await flush();
  assert.equal(texts(100).length, before + 1);
  assert.equal(app.store.outboxSize(), 0);
});

test('меню бота: кнопки клиента, «Мои записи» с отменой, кнопки администратора', async () => {
  await msg(600, '/start'); await flush();
  const hello = sent.filter(m => m.chat_id === 600);
  assert.ok(hello.some(m => m.reply_markup?.keyboard?.flat().some(b => b.text === '🗂 Мои записи')), 'клавиатура клиента');
  assert.ok(hello.some(m => m.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url === 'https://example.ru/'), 'кнопка мини-приложения');

  await msg(600, '🗂 Мои записи'); await flush();
  assert.match(texts(600).at(-1), /Активных записей нет/);
  const b = B.createBooking(app.store, { ...soon(400), services: ['repair'], radius: 16, name: 'Лев', phone: '+79140001155' }, { source: 'phone', tgChatId: 600 });
  await msg(600, '/my'); await flush();
  const last = sent.filter(m => m.chat_id === 600).at(-1);
  assert.equal(last.reply_markup.inline_keyboard[0][0].callback_data, 'cancel:' + b.id);

  await msg(600, '📍 Адрес и телефон'); await flush();
  assert.match(texts(600).at(-1), /Демонстрационная/);

  // Администратор: пароль удаляется из чата, свои кнопки и команды, без клиентских
  await bot._handle({ message: { chat: { id: 700, type: 'private' }, message_id: 42, text: '/admin test-pass-1' } }); await flush();
  const out = sent.filter(m => m.chat_id === 700);
  assert.ok(sent.some(m => m.method === 'deleteMessage' && m.chat_id === 700 && m.message_id === 42), 'пароль удалён');
  const cmds = sent.filter(m => m.method === 'setMyCommands' && m.scope?.chat_id === 700).at(-1).commands.map(c => c.command);
  assert.deepEqual(cmds, ['panel', 'today', 'tomorrow', 'report', 'stop'], 'команды только администратора');
  const menu = sent.filter(m => m.method === 'setChatMenuButton' && m.chat_id === 700).at(-1);
  assert.equal(menu.menu_button.web_app.url, 'https://example.ru/admin', 'кнопка меню открывает админку');
  const kb = out.find(m => m.reply_markup?.keyboard).reply_markup.keyboard.flat().map(b => b.text);
  assert.deepEqual(kb, ['🛠 Админка', '📋 Сегодня', '📋 Завтра', '📊 Отчёт', '🔕 Отключить уведомления'], 'клавиатура без клиентских кнопок');
  assert.equal(out.at(-1).reply_markup.inline_keyboard[0][0].web_app.url, 'https://example.ru/admin');

  // Клиентские команды у администратора не работают — показывается его меню
  for (const t of ['/start', '/my', '🗂 Мои записи', '📅 Записаться']) {
    await msg(700, t); await flush();
    const last = sent.filter(m => m.chat_id === 700).at(-1);
    assert.match(last.text, /меню администратора/, t);
    assert.ok(!last.reply_markup.keyboard.flat().some(b => b.text === '🗂 Мои записи'));
  }
  await msg(700, '🛠 Админка'); await flush();
  assert.equal(sent.filter(m => m.chat_id === 700).at(-1).reply_markup.inline_keyboard[0][0].web_app.url, 'https://example.ru/admin');
  await msg(700, '📋 Завтра'); await flush();
  assert.match(texts(700).at(-1), /📋|записей нет/);
  await msg(700, '📊 Отчёт'); await flush();
  assert.match(texts(700).at(-1), /Итоги за 7 дней[\s\S]*Выручка/);

  // Вход в админку из Telegram: только подключённый администратор и только с настоящей подписью
  const login = async initData => fetch(base + '/api/admin/tg-login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' }, body: JSON.stringify({ initData }) });
  const okLogin = await login(signInitData({ id: 700, first_name: 'Админ' }));
  assert.equal(okLogin.status, 200);
  assert.match(okLogin.headers.get('set-cookie'), /Secure/);
  const cookie = okLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/api/admin/me', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await login(signInitData({ id: 600, first_name: 'Клиент' }))).status, 403);
  assert.equal((await login(signInitData({ id: 700 }, 'чужой:токен'))).status, 401);

  await msg(700, '🔕 Отключить уведомления'); await flush();
  assert.ok(!app.store.tgAdmins().includes(700));
  assert.ok(sent.some(m => m.method === 'setChatMenuButton' && m.chat_id === 700 && !m.menu_button), 'кнопка меню сброшена');
  assert.equal((await login(signInitData({ id: 700 }))).status, 403);
});

test('режим вебхука: Telegram сам присылает сообщения, чужие запросы отклоняются', async () => {
  assert.ok(sent.some(m => m.method === 'deleteWebhook'), 'в режиме polling старый вебхук снимается');
  const hook = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, 'fixtures/seed-24h.json'),
    ADMIN_KEY: 'test-pass-1', BOT_TOKEN: TOKEN, TG_API: 'http://127.0.0.1:' + mock.address().port, PUBLIC_URL: 'https://hook.example.ru', TG_WEBHOOK: '1' } });
  const url = 'http://127.0.0.1:' + await hook.start(0, '127.0.0.1');
  try {
    const set = sent.filter(m => m.method === 'setWebhook').at(-1);
    assert.equal(set.url, 'https://hook.example.ru/tg/webhook');
    assert.match(set.secret_token, /^[a-f0-9]{48}$/);
    const post = (secret, update) => fetch(url + '/tg/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update) });
    const update = { update_id: 1, message: { chat: { id: 900, type: 'private' }, text: '/start' } };
    assert.equal((await post('wrong', update)).status, 403);
    assert.equal((await post(set.secret_token, update)).status, 200);
    await new Promise(r => setTimeout(r, 50));
    await hook.bot._flush();
    assert.ok(sent.some(m => m.chat_id === 900 && /Здравствуйте/.test(m.text)));
  } finally { await hook.stop(); }
});
