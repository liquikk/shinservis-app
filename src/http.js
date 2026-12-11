// Мелкие помощники для HTTP: ответы, чтение тела запроса, статика, заголовки безопасности.

const fs = require('node:fs');
const path = require('node:path');

class HttpError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  // Скрипты — только свои файлы и библиотека мини-приложений Telegram.
  // frame-ancestors: страницу можно встроить только в Telegram Web.
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self' https://telegram.org", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:", "connect-src 'self'", "font-src 'self'", "object-src 'none'", "base-uri 'none'",
    "form-action 'self'", "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"
  ].join('; ')
};

function sendJson(res, code, data, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(JSON.stringify(data));
}

function readJson(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '');
    // Только JSON: обычная HTML-форма с чужого сайта так отправить не сможет (защита от CSRF)
    if (!type.startsWith('application/json')) return reject(new HttpError(415, 'Ожидается JSON'));
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; resolve(body && typeof body === 'object' ? body : {}); }
      catch { reject(new HttpError(400, 'Неверный JSON')); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(res, root, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { rel = '/'; }
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root + path.sep)) return notFound(res);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' || file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300',
      ...SECURITY_HEADERS
    });
    fs.createReadStream(file).pipe(res);
  });
}
function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
  res.end('Не найдено');
}

module.exports = { HttpError, sendJson, readJson, parseCookies, serveStatic, notFound, SECURITY_HEADERS };
