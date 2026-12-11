// Сервер записи на шиномонтаж.
// Запуск: node server.js   (или npm start)
// Только встроенные модули Node.js — ничего устанавливать не нужно.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const os = require('node:os');
const { createBot } = require('./telegram');

// ---------- Секреты из файла .env (BOT_TOKEN, ADMIN_KEY) ----------
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin123';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'bookings.json');

// ---------- Настройки шиномонтажа ----------
// Берём те же настройки, что видят страницы, из public/config.js
function loadConfig() {
  const code = fs.readFileSync(path.join(PUBLIC_DIR, 'config.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.CONFIG;
}
let CONFIG = loadConfig();
// Поменяли config.js — сервер подхватит без перезапуска
fs.watchFile(path.join(PUBLIC_DIR, 'config.js'), { interval: 1000 }, () => {
  try { CONFIG = loadConfig(); console.log('config.js перечитан'); }
  catch (e) { console.error('Ошибка в config.js:', e.message); }
});

// ---------- Хранилище: обычный JSON-файл ----------
function loadBookings() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return []; }
}
function saveBookings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(bookings, null, 2));
  fs.renameSync(tmp, DATA_FILE); // запись «целиком или никак» — файл не побьётся
}
let bookings = loadBookings();

// ---------- Telegram ----------
const bot = process.env.BOT_TOKEN ? createBot({
  token: process.env.BOT_TOKEN,
  adminKey: ADMIN_KEY,
  getConfig: () => CONFIG,
  getBookings: () => bookings,
  saveBookings: () => saveBookings(),
  dataDir: DATA_DIR
}) : null;

// ---------- Бизнес-логика ----------
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const active = b => b.status !== 'noshow' && b.status !== 'cancelled';

function busyAt(date, minute, exceptId) {
  return bookings.filter(b => b.id !== exceptId && b.date === date && active(b) &&
    minute >= b.start && minute < b.start + b.dur).length;
}
function slotFree(date, start, dur, exceptId) {
  for (let m = start; m < start + dur; m += CONFIG.slotStep) {
    if (m >= 24 * 60 || busyAt(date, m, exceptId) >= CONFIG.posts) return false;
  }
  return true;
}

// Проверяем и считаем запись на сервере: цену и длительность клиенту не доверяем
function buildBooking(input, source) {
  const services = Array.isArray(input.services) ? [...new Set(input.services)] : [];
  const found = services.map(id => CONFIG.services.find(s => s.id === id));
  if (!services.length || found.includes(undefined)) return { error: 'Выберите услуги' };
  const radius = Number(input.radius);
  if (!CONFIG.radii.includes(radius)) return { error: 'Неверный радиус' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) return { error: 'Неверная дата' };
  const start = Number(input.start);
  if (!Number.isInteger(start) || start < 0 || start >= 24 * 60 || start % CONFIG.slotStep) return { error: 'Неверное время' };
  const name = String(input.name || '').trim().slice(0, 60);
  const phone = String(input.phone || '').trim().slice(0, 30);
  if (!name) return { error: 'Введите имя' };
  if (phone.replace(/\D/g, '').length < 10) return { error: 'Проверьте номер телефона' };

  // Онлайн нельзя записаться в прошлое и дальше, чем на daysAhead дней
  if (source === 'online') {
    const now = new Date();
    const startDate = new Date(input.date + 'T00:00:00'); // локальное время сервера
    startDate.setMinutes(start);
    const last = new Date(); last.setHours(0, 0, 0, 0); last.setDate(last.getDate() + CONFIG.daysAhead);
    if (startDate < now) return { error: 'Это время уже прошло' };
    if (startDate >= last) return { error: 'Так далеко вперёд записаться нельзя' };
  }

  const dur = found.reduce((a, s) => a + s.min, 0);
  if (!slotFree(input.date, start, dur)) return { error: 'Это время уже заняли, выберите другое', code: 409 };

  return {
    booking: {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(12).toString('hex'), // «ключ» клиента для отмены своей записи
      tgCode: crypto.randomBytes(8).toString('hex'), // код для привязки Telegram (t.me/бот?start=код)
      date: input.date, start, dur, services, radius,
      total: found.reduce((a, s) => a + (s.price[radius] || 0), 0),
      name, phone, source, status: 'new',
      created: new Date().toISOString()
    }
  };
}

// Что видит клиент о своей записи (без чужих данных и без токена)
const publicView = b => ({ id: b.id, date: b.date, start: b.start, dur: b.dur, services: b.services,
  radius: b.radius, total: b.total, status: b.status });

// ---------- HTTP ----------
function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const isAdmin = req => req.headers['x-admin-key'] === ADMIN_KEY;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/admin') pathname = '/admin.html';
  const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // Занятость на день — без имён и телефонов, только интервалы
    if (req.method === 'GET' && p === '/api/busy') {
      const date = url.searchParams.get('date');
      return send(res, 200, bookings.filter(b => b.date === date && active(b)).map(b => ({ start: b.start, dur: b.dur })));
    }

    // Имя бота — чтобы страница показала кнопку «Напомнить в Telegram»
    if (req.method === 'GET' && p === '/api/telegram') {
      return send(res, 200, { username: bot ? bot.getUsername() : null });
    }

    // Новая запись: клиент онлайн или администратор по телефону
    if (req.method === 'POST' && p === '/api/bookings') {
      const admin = isAdmin(req);
      const body = await readBody(req);
      const { booking, error, code } = buildBooking(body, admin && body.source === 'phone' ? 'phone' : 'online');
      if (error) return send(res, code || 400, { error });
      bookings.push(booking);
      saveBookings();
      if (bot && booking.source === 'online') bot.notifyNew(booking);
      console.log(`Новая запись: ${booking.date} ${pad(booking.start / 60 | 0)}:${pad(booking.start % 60)} — ${booking.name}`);
      return send(res, 201, admin ? booking : { ...publicView(booking), token: booking.token, tgCode: booking.tgCode });
    }

    // Клиент смотрит или отменяет свою запись по токену
    const mine = p.match(/^\/api\/bookings\/([\w-]+)$/);
    if (mine && !isAdmin(req)) {
      const b = bookings.find(x => x.id === mine[1]);
      if (!b || url.searchParams.get('token') !== b.token) return send(res, 404, { error: 'Запись не найдена' });
      if (req.method === 'GET') return send(res, 200, publicView(b));
      if (req.method === 'DELETE') {
        if (b.status !== 'cancelled') { b.status = 'cancelled'; saveBookings(); if (bot) bot.notifyCancel(b, 'site'); }
        return send(res, 200, publicView(b));
      }
    }

    // ----- Дальше только для администратора -----
    if (p.startsWith('/api/admin/') || (mine && isAdmin(req))) {
      if (!isAdmin(req)) return send(res, 401, { error: 'Нужен пароль администратора' });

      if (req.method === 'GET' && p === '/api/admin/bookings') {
        const date = url.searchParams.get('date');
        return send(res, 200, bookings.filter(b => b.date === date));
      }
      if (req.method === 'GET' && p === '/api/admin/check') return send(res, 200, { ok: true });

      if (mine && req.method === 'PATCH') {
        const b = bookings.find(x => x.id === mine[1]);
        if (!b) return send(res, 404, { error: 'Запись не найдена' });
        const { status } = await readBody(req);
        if (!['new', 'arrived', 'noshow', 'cancelled'].includes(status)) return send(res, 400, { error: 'Неверный статус' });
        // Возвращаем отменённую запись — только если время ещё свободно
        if (!active(b) && status !== 'noshow' && status !== 'cancelled' && !slotFree(b.date, b.start, b.dur, b.id))
          return send(res, 409, { error: 'Это время уже занято другой записью' });
        b.status = status;
        saveBookings();
        return send(res, 200, b);
      }
    }

    if (p.startsWith('/api/')) return send(res, 404, { error: 'Нет такого адреса' });
    if (req.method === 'GET') return serveStatic(req, res, p);
    res.writeHead(405); res.end();
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Ошибка сервера' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`\n${CONFIG.name}: сервер запущен`);
  console.log(`  Запись для клиентов:  http://localhost:${PORT}`);
  console.log(`  Администратор:        http://localhost:${PORT}/admin`);
  for (const ip of ips) console.log(`  С телефона (та же Wi-Fi): http://${ip}:${PORT}`);
  if (!process.env.ADMIN_KEY) console.log(`\n  Пароль администратора: ${ADMIN_KEY}  (поменяйте: переменная ADMIN_KEY)`);
  if (bot) bot.start(); else console.log('\n  Telegram-бот выключен: добавьте BOT_TOKEN в файл .env');
  console.log('\nОстановить: Ctrl + C\n');
});
