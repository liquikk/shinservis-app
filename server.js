// Точка входа: node server.js (или npm start)
const fs = require('node:fs');
const path = require('node:path');

// Секреты и настройки из файла .env
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

if (process.argv.includes('--demo')) process.env.DEMO = '1';

const os = require('node:os');
const { createApp, photoReport } = require('./src/app');

const stamp = () => new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Irkutsk' });
const log = {
  info: (...a) => console.log(stamp(), ...a),
  warn: (...a) => console.warn(stamp(), '⚠', ...a),
  error: (...a) => console.error(stamp(), '✖', ...a)
};

const app = createApp({ log });
app.start().then(port => {
  const name = app.store.getSetting('business').name;
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`\n${name}: сервер запущен${app.isDemo ? ' (ДЕМО-РЕЖИМ)' : ''}`);
  console.log(`  Запись для клиентов:  http://localhost:${port}`);
  console.log(`  Администратор:        http://localhost:${port}/admin`);
  for (const ip of ips) console.log(`  С телефона (та же Wi-Fi): http://${ip}:${port}`);
  if (app.bot) {
    console.log(`  Telegram-бот: ${app.bot.username ? '@' + app.bot.username + '  — для уведомлений напишите ему /admin <пароль>' : 'нет связи с Telegram, пробую подключиться…'}`);
    console.log(app.bot.webAppUrl ? `  Мини-приложение в Telegram: ${app.bot.webAppUrl}  (админка: ${app.bot.webAppUrl}admin)`
      : '  Мини-приложение в Telegram выключено: укажите в .env PUBLIC_URL=https://… (см. README, «Мини-приложение на своём компьютере»)');
  }
  else console.log('  Telegram-бот выключен: добавьте BOT_TOKEN в файл .env');
  const ph = photoReport(), inDb = app.store.listPhotos().length;
  if (inDb || ph.shown.length) console.log(`  Фото на странице записи: загружено в админке — ${inDb}` + (ph.shown.length ? `, из папки public/img — ${ph.shown.length} (${ph.shown.join(', ')})` : ''));
  else console.log('  Фото нет — загрузите их в админке: «Настройки» → «Фото шиномонтажа»');
    if (ph.skipped.length) console.log(`  Пропущены (формат не подходит, нужен jpg/png/webp): ${ph.skipped.join(', ')}`);
  console.log('\nОстановить: Ctrl + C\n');
});

// Непредвиденная ошибка не должна молча ронять сервер: пишем в лог.
// После uncaughtException состояние может быть испорчено — выходим, хостинг перезапустит сайт.
process.on('unhandledRejection', e => log.error('Необработанная ошибка:', e));
process.on('uncaughtException', e => { log.error('Критическая ошибка, перезапуск:', e); process.exit(1); });

const shutdown = () => { console.log('\nОстанавливаю…'); app.stop().finally(() => process.exit(0)); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
