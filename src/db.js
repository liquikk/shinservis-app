// База данных: SQLite, встроенный в Node.js (модуль node:sqlite).
// Весь SQL проекта — в этом файле.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { searchKey } = require('../public/js/validate.js');

const MIGRATIONS = [
  // 1 — первая версия схемы
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE services (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    duration INTEGER NOT NULL, prices TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE bookings (
    id TEXT PRIMARY KEY, token TEXT NOT NULL, tg_code TEXT NOT NULL,
    date TEXT NOT NULL, start INTEGER NOT NULL, dur INTEGER NOT NULL,
    items TEXT NOT NULL,            -- JSON: [{id, title, price}] — цены на момент записи
    radius INTEGER NOT NULL, total INTEGER NOT NULL,
    name TEXT NOT NULL, phone TEXT NOT NULL,
    source TEXT NOT NULL,           -- online | phone | telegram
    status TEXT NOT NULL DEFAULT 'new', -- new | arrived | noshow | cancelled
    confirmed INTEGER NOT NULL DEFAULT 0,
    cancelled_by TEXT,
    tg_chat_id INTEGER, reminded INTEGER NOT NULL DEFAULT 0,
    review_due INTEGER, review_state TEXT, rating INTEGER, feedback TEXT,
    consent_at TEXT,
    created TEXT NOT NULL, updated TEXT NOT NULL
  );
  CREATE INDEX bookings_date ON bookings(date);
  CREATE INDEX bookings_phone ON bookings(phone);
  CREATE INDEX bookings_tg ON bookings(tg_code);
  CREATE TABLE blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL,
    start INTEGER NOT NULL, end INTEGER NOT NULL, posts INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX blocks_date ON blocks(date);
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, method TEXT NOT NULL,
    payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_try INTEGER NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE tg_admins (chat_id INTEGER PRIMARY KEY, added TEXT NOT NULL);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 2 — пометка тестовых записей (для показа), их можно удалить одной кнопкой
  `
  ALTER TABLE bookings ADD COLUMN sample INTEGER NOT NULL DEFAULT 0;
  `,
  // 3 — несовместимые услуги: переобувка уже включает балансировку, а перестановка колёс в сборе её заменяет
  `
  ALTER TABLE services ADD COLUMN excludes TEXT NOT NULL DEFAULT '[]';
  UPDATE services SET excludes = '["swap","balance"]' WHERE id = 'change';
  UPDATE services SET excludes = '["change"]' WHERE id = 'swap';
  `,
  // 4 — фото шиномонтажа, загруженные через админку (хранятся в базе — попадают в резервные копии)
  `
  CREATE TABLE photos (
    id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
  );
  `,
  // 5 — заметка администратора о клиенте (клиент = номер телефона)
  `
  CREATE TABLE clients (phone TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', updated TEXT NOT NULL);
  `
];

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  // Поиск по имени без учёта регистра: встроенный LIKE в SQLite не различает регистр только у латиницы
  db.function('search_key', { deterministic: true }, s => searchKey(s));
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try { db.exec(MIGRATIONS[v]); db.exec(`PRAGMA user_version = ${v + 1}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return db;
}

// Строка из таблицы bookings → удобный объект
function rowToBooking(r) {
  if (!r) return null;
  return {
    id: r.id, token: r.token, tgCode: r.tg_code, date: r.date, start: r.start, dur: r.dur,
    items: JSON.parse(r.items), radius: r.radius, total: r.total, name: r.name, phone: r.phone,
    source: r.source, status: r.status, confirmed: !!r.confirmed, cancelledBy: r.cancelled_by,
    tgChatId: r.tg_chat_id, reminded: !!r.reminded, reviewDue: r.review_due, reviewState: r.review_state,
    rating: r.rating, feedback: r.feedback, consentAt: r.consent_at, sample: !!r.sample, created: r.created, updated: r.updated
  };
}

function createStore(db) {
  const q = sql => db.prepare(sql);
  const now = () => new Date().toISOString();

  const store = {
    db,
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },

    // ---------- Настройки ----------
    getSetting(key, fallback = null) {
      const r = q('SELECT value FROM settings WHERE key = ?').get(key);
      return r ? JSON.parse(r.value) : fallback;
    },
    setSetting(key, value) {
      q('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, JSON.stringify(value));
    },

    // ---------- Услуги ----------
    listServices({ all = false } = {}) {
      return q(`SELECT * FROM services ${all ? '' : 'WHERE active = 1'} ORDER BY sort, title`).all()
        .map(r => ({ id: r.id, title: r.title, note: r.note, duration: r.duration, prices: JSON.parse(r.prices), sort: r.sort, active: !!r.active, excludes: JSON.parse(r.excludes || '[]') }));
    },
    saveService(s) {
      q(`INSERT INTO services(id, title, note, duration, prices, sort, active, excludes) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, note = excluded.note, duration = excluded.duration,
         prices = excluded.prices, sort = excluded.sort, active = excluded.active, excludes = excluded.excludes`)
        .run(s.id, s.title, s.note, s.duration, JSON.stringify(s.prices), s.sort, s.active ? 1 : 0, JSON.stringify(s.excludes || []));
    },
    deleteService(id) { q('DELETE FROM services WHERE id = ?').run(id); },

    // ---------- Записи ----------
    insertBooking(b) {
      const t = now();
      q(`INSERT INTO bookings(id, token, tg_code, date, start, dur, items, radius, total, name, phone, source,
          status, tg_chat_id, consent_at, created, updated)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`)
        .run(b.id, b.token, b.tgCode, b.date, b.start, b.dur, JSON.stringify(b.items), b.radius, b.total,
          b.name, b.phone, b.source, b.tgChatId ?? null, b.consentAt ?? null, t, t);
      return store.getBooking(b.id);
    },
    getBooking(id) { return rowToBooking(q('SELECT * FROM bookings WHERE id = ?').get(id)); },
    getBookingByTgCode(code) { return rowToBooking(q('SELECT * FROM bookings WHERE tg_code = ?').get(code)); },
    bookingsOn(date) { return q('SELECT * FROM bookings WHERE date = ? ORDER BY start').all(date).map(rowToBooking); },
    bookingsBetween(from, to) {
      return q('SELECT * FROM bookings WHERE date >= ? AND date <= ? ORDER BY date, start').all(from, to).map(rowToBooking);
    },
    bookingsByChat(chatId, fromDate) { return q('SELECT * FROM bookings WHERE tg_chat_id = ? AND date >= ? ORDER BY date, start LIMIT 20').all(chatId, fromDate).map(rowToBooking); },
    bookingsByPhone(phone) { return q('SELECT * FROM bookings WHERE phone = ? ORDER BY date DESC, start DESC LIMIT 50').all(phone).map(rowToBooking); },
    // Поиск по имени (без регистра, «ё» = «е») или по цифрам телефона
    searchBookings({ name, digits }) {
      const clean = s => '%' + String(s).replace(/[%_\\]/g, '') + '%';
      const cond = [], args = [];
      if (name) { cond.push('search_key(name) LIKE ?'); args.push(clean(searchKey(name))); }
      for (const d of digits || []) { cond.push('phone LIKE ?'); args.push(clean(d)); }
      if (!cond.length) return [];
      return q(`SELECT * FROM bookings WHERE ${cond.join(' OR ')} ORDER BY date DESC, start DESC LIMIT 50`).all(...args).map(rowToBooking);
    },
    // Все имена, под которыми записывались с этого номера (самое частое — первым)
    namesByPhone(phone) {
      return q(`SELECT name, COUNT(*) n, MAX(created) last FROM bookings WHERE phone = ? GROUP BY search_key(name) ORDER BY n DESC, last DESC`)
        .all(phone).map(r => r.name);
    },
    updateBooking(id, fields) {
      const map = { date: 'date', start: 'start', dur: 'dur', items: 'items', radius: 'radius', total: 'total',
        name: 'name', phone: 'phone', status: 'status', confirmed: 'confirmed', cancelledBy: 'cancelled_by',
        tgChatId: 'tg_chat_id', reminded: 'reminded', reviewDue: 'review_due', reviewState: 'review_state',
        rating: 'rating', feedback: 'feedback', sample: 'sample', source: 'source' };
      const keys = Object.keys(fields).filter(k => map[k]);
      if (!keys.length) return store.getBooking(id);
      const vals = keys.map(k => {
        const v = fields[k];
        if (k === 'items') return JSON.stringify(v);
        if (typeof v === 'boolean') return v ? 1 : 0;
        return v ?? null;
      });
      q(`UPDATE bookings SET ${keys.map(k => map[k] + ' = ?').join(', ')}, updated = ? WHERE id = ?`).run(...vals, now(), id);
      return store.getBooking(id);
    },
    // Для напоминаний и отзывов: записи со связанным Telegram в окне дат
    bookingsWithTelegram(from, to) {
      return q('SELECT * FROM bookings WHERE tg_chat_id IS NOT NULL AND date >= ? AND date <= ?').all(from, to).map(rowToBooking);
    },
    reviewsDue(nowMs) {
      return q("SELECT * FROM bookings WHERE review_due IS NOT NULL AND review_due <= ? AND review_state IS NULL AND status = 'arrived'")
        .all(nowMs).map(rowToBooking);
    },
    awaitingFeedback(chatId) {
      return rowToBooking(q("SELECT * FROM bookings WHERE tg_chat_id = ? AND review_state = 'awaiting_text' ORDER BY updated DESC LIMIT 1").get(chatId));
    },
    // Первая запись каждого телефона — чтобы отличать новых клиентов от постоянных
    firstVisits(phones) {
      if (!phones.length) return {};
      const rows = q(`SELECT phone, MIN(date) first FROM bookings WHERE status != 'cancelled' AND phone IN (${phones.map(() => '?').join(',')}) GROUP BY phone`).all(...phones);
      return Object.fromEntries(rows.map(r => [r.phone, r.first]));
    },
    countSamples() { return q('SELECT COUNT(*) n FROM bookings WHERE sample = 1').get().n; },
    deleteSamples() { return q('DELETE FROM bookings WHERE sample = 1').run().changes; },
    clientStats(phone) {
      const r = q(`SELECT COUNT(*) total,
          SUM(status = 'arrived') arrived, SUM(status = 'noshow') noshow, SUM(status = 'cancelled') cancelled,
          SUM(CASE WHEN status = 'arrived' THEN total ELSE 0 END) spent
          FROM bookings WHERE phone = ?`).get(phone);
      return { total: r.total, arrived: r.arrived || 0, noshow: r.noshow || 0, cancelled: r.cancelled || 0,
        spent: r.spent || 0, names: r.total ? store.namesByPhone(phone) : [], note: store.clientNote(phone) };
    },
    clientNote(phone) { const r = q('SELECT note FROM clients WHERE phone = ?').get(phone); return r ? r.note : ''; },
    setClientNote(phone, note) {
      if (!note) return q('DELETE FROM clients WHERE phone = ?').run(phone);
      q('INSERT INTO clients(phone, note, updated) VALUES(?, ?, ?) ON CONFLICT(phone) DO UPDATE SET note = excluded.note, updated = excluded.updated').run(phone, note, now());
    },
    // Имя клиента — во всех его записях сразу
    renameClient(phone, name) { return q('UPDATE bookings SET name = ?, updated = ? WHERE phone = ?').run(name, now(), phone).changes; },
    // Новый номер: все записи (и заметка) переезжают на него; если номер уже был в базе — клиенты объединяются
    changeClientPhone(from, to) {
      const n = q('UPDATE bookings SET phone = ?, updated = ? WHERE phone = ?').run(to, now(), from).changes;
      const a = store.clientNote(from), b = store.clientNote(to);
      store.setClientNote(to, [b, a].filter(Boolean).filter((x, i, arr) => arr.indexOf(x) === i).join(' · ').slice(0, 300));
      store.setClientNote(from, '');
      return n;
    },
    // Удаление по просьбе клиента: имя, телефон, Telegram и отзывы стираются, суммы для отчётов остаются
    anonymizeClient(phone, name) {
      const n = q(`UPDATE bookings SET name = ?, phone = '', tg_chat_id = NULL, feedback = NULL, review_state = NULL, updated = ? WHERE phone = ?`).run(name, now(), phone).changes;
      store.setClientNote(phone, '');
      return n;
    },

    // ---------- Блокировки времени ----------
    blocksOn(date) { return q('SELECT * FROM blocks WHERE date = ? ORDER BY start').all(date); },
    blocksBetween(from, to) { return q('SELECT * FROM blocks WHERE date >= ? AND date <= ? ORDER BY date, start').all(from, to); },
    addBlock(b) {
      const r = q('INSERT INTO blocks(date, start, end, posts, reason) VALUES(?, ?, ?, ?, ?)').run(b.date, b.start, b.end, b.posts, b.reason);
      return q('SELECT * FROM blocks WHERE id = ?').get(Number(r.lastInsertRowid));
    },
    deleteBlock(id) { return q('DELETE FROM blocks WHERE id = ?').run(id).changes > 0; },

    // ---------- Очередь сообщений в Telegram ----------
    enqueue(chatId, method, payload) {
      const t = Date.now();
      q('INSERT INTO outbox(chat_id, method, payload, next_try, created) VALUES(?, ?, ?, ?, ?)')
        .run(chatId, method, JSON.stringify(payload), t, t);
    },
    dueMessages(nowMs, limit = 20) {
      return q('SELECT * FROM outbox WHERE next_try <= ? ORDER BY id LIMIT ?').all(nowMs, limit)
        .map(r => ({ ...r, payload: JSON.parse(r.payload) }));
    },
    messageDone(id) { q('DELETE FROM outbox WHERE id = ?').run(id); },
    messageRetry(id, nextTry) { q('UPDATE outbox SET attempts = attempts + 1, next_try = ? WHERE id = ?').run(nextTry, id); },
    outboxSize() { return q('SELECT COUNT(*) n FROM outbox').get().n; },
    dropOldMessages(beforeMs) { return q('DELETE FROM outbox WHERE created < ?').run(beforeMs).changes; },

    // ---------- Сессии администратора ----------
    addSession(hash, expires) { q('INSERT INTO sessions(hash, expires) VALUES(?, ?)').run(hash, expires); },
    getSession(hash) { return q('SELECT * FROM sessions WHERE hash = ? AND expires > ?').get(hash, Date.now()); },
    deleteSession(hash) { q('DELETE FROM sessions WHERE hash = ?').run(hash); },
    deleteAllSessions() { q('DELETE FROM sessions').run(); },
    cleanSessions() { q('DELETE FROM sessions WHERE expires <= ?').run(Date.now()); },

    // ---------- Администраторы в Telegram ----------
    tgAdmins() { return q('SELECT chat_id FROM tg_admins').all().map(r => r.chat_id); },
    addTgAdmin(id) { q('INSERT OR IGNORE INTO tg_admins(chat_id, added) VALUES(?, ?)').run(id, now()); },
    removeTgAdmin(id) { q('DELETE FROM tg_admins WHERE chat_id = ?').run(id); },

    // ---------- Фото ----------
    listPhotos() { return q('SELECT id, mime, size, sort, created FROM photos ORDER BY sort, created').all(); },
    getPhoto(id) { return q('SELECT * FROM photos WHERE id = ?').get(id); },
    addPhoto(p) {
      const sort = q('SELECT COALESCE(MAX(sort), -1) + 1 n FROM photos').get().n;
      q('INSERT INTO photos(id, mime, data, size, sort, created) VALUES(?, ?, ?, ?, ?, ?)').run(p.id, p.mime, p.data, p.data.length, sort, now());
    },
    deletePhoto(id) { return q('DELETE FROM photos WHERE id = ?').run(id).changes > 0; },
    orderPhotos(ids) { ids.forEach((id, i) => q('UPDATE photos SET sort = ? WHERE id = ?').run(i, id)); },

    // ---------- Прочее ----------
    kvGet(key, fallback = null) { const r = q('SELECT value FROM kv WHERE key = ?').get(key); return r ? JSON.parse(r.value) : fallback; },
    kvSet(key, value) { q('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value)); },

    // Резервная копия: целостный снимок базы в отдельный файл
    backupTo(file) { fs.mkdirSync(path.dirname(file), { recursive: true }); if (fs.existsSync(file)) fs.unlinkSync(file); db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); },

    // Полная очистка данных (для демо-режима)
    wipeData() {
      db.exec("DELETE FROM bookings; DELETE FROM blocks; DELETE FROM outbox; DELETE FROM services; DELETE FROM settings WHERE key != 'admin';");
    }
  };
  return store;
}

module.exports = { openDb, createStore };
