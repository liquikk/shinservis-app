// Вход администратора: пароль хранится только в виде хеша (scrypt),
// после входа выдаётся сессия в cookie, которую не может прочитать JavaScript.

const crypto = require('node:crypto');

const SESSION_DAYS = 30;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function checkPassword(password, stored) {
  if (!stored) return false;
  const { hash } = hashPassword(password, stored.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(stored.hash, 'hex'));
}
function validatePassword(p) {
  const s = String(p || '');
  if (s.length < 8) return 'Пароль — минимум 8 символов';
  if (s.length > 100) return 'Слишком длинный пароль';
  if (!/\d/.test(s) || !/[A-Za-zА-Яа-яЁё]/.test(s)) return 'Нужны и буквы, и цифры';
  return null;
}

const sha = t => crypto.createHash('sha256').update(t).digest('hex');

function createAuth(store, { initialPassword }) {
  // Первый запуск: задаём пароль из .env (ADMIN_KEY) или временный
  let generated = null;
  if (!store.getSetting('admin')) {
    const pass = initialPassword || (generated = crypto.randomBytes(5).toString('hex') + '1');
    store.setSetting('admin', hashPassword(pass));
  }

  // Общий счётчик неудачных попыток (сайт + команда /admin в боте): даже с тысячи адресов
  // подобрать пароль не выйдет — после 30 ошибок за 15 минут вход по паролю на время закрывается
  let fails = [], lockedUntil = 0;
  const FAIL_LIMIT = 30, FAIL_WINDOW = 15 * 60000;
  return {
    generatedPassword: generated,
    locked: () => Date.now() < lockedUntil,
    check(password) {
      if (Date.now() < lockedUntil) return false;
      if (typeof password !== 'string' || password.length > 200) password = '';
      const ok = checkPassword(password, store.getSetting('admin'));
      if (!ok) {
        const t = Date.now();
        fails = fails.filter(x => x > t - FAIL_WINDOW); fails.push(t);
        if (fails.length >= FAIL_LIMIT) { lockedUntil = t + FAIL_WINDOW; fails = []; }
      }
      return ok;
    },
    setPassword(password) {
      const err = validatePassword(password);
      if (err) return err;
      store.setSetting('admin', hashPassword(password));
      store.deleteAllSessions(); // выходим на всех устройствах
      return null;
    },
    createSession() {
      const token = crypto.randomBytes(32).toString('hex');
      store.addSession(sha(token), Date.now() + SESSION_DAYS * 864e5);
      store.cleanSessions();
      return { token, maxAge: SESSION_DAYS * 86400 };
    },
    isValid: token => !!(token && /^[a-f0-9]{64}$/.test(token) && store.getSession(sha(token))),
    destroy: token => token && store.deleteSession(sha(token))
  };
}

// Ограничение частоты: не больше limit событий за windowMs с одного ключа (IP, чат)
function rateLimiter(limit, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs).unref();
  return {
    hit(key) {
      const now = Date.now();
      let h = hits.get(key);
      if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
      h.n++;
      return { ok: h.n <= limit, retryAfter: Math.ceil((h.reset - now) / 1000) };
    },
    reset(key) { hits.delete(key); }
  };
}

module.exports = { createAuth, rateLimiter, validatePassword, hashPassword, checkPassword };
