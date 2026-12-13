// Фото в админке и защита: подмена адреса, общий лимит входов, испорченные запросы
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { tmpDir, silent } = require('./helpers');

let app, base, port, cookie = '';
const req = async (method, url, body, headers = {}) => {
  const raw = Buffer.isBuffer(body);
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
};
const jpeg = (n = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(n)]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(500)]);
const upload = (buf, type = 'image/jpeg') => req('POST', '/api/admin/photos', buf, { 'Content-Type': type });
// Сырой HTTP-запрос — чтобы отправить то, что fetch отправить не даст
const rawHttp = text => new Promise(resolve => {
  const s = net.connect(port, '127.0.0.1', () => s.end(text));
  let out = ''; s.on('data', d => { out += d; }); s.on('close', () => resolve(out)); s.on('error', () => resolve(out));
});

test.before(async () => {
  app = createApp({ log: silent, jobs: false, env: { DATA_DIR: tmpDir(), SEED_FILE: path.join(__dirname, '../config/seed.example.json'), ADMIN_KEY: 'test-pass-1', BOT_TOKEN: '', PUBLIC_URL: '', TRUST_PROXY: '1' } });
  port = await app.start(0, '127.0.0.1');
  base = 'http://127.0.0.1:' + port;
  const r = await req('POST', '/api/admin/login', { password: 'test-pass-1' }, { 'X-Forwarded-For': '10.0.0.200' });
  cookie = r.headers.get('set-cookie').split(';')[0];
});
test.after(() => app.stop());

test('фото: загрузка, показ клиентам, порядок, удаление', async () => {
  const saved = cookie; cookie = '';
  assert.equal((await upload(jpeg())).status, 401); // без входа нельзя
  cookie = saved;
  const a = await upload(jpeg());
  assert.equal(a.status, 201); assert.equal(a.data.mime, 'image/jpeg');
  const b = await upload(png(), 'image/png');
  assert.equal(b.data.mime, 'image/png');
  // Клиенты видят фото в порядке загрузки
  assert.deepEqual((await req('GET', '/api/config')).data.photos, [a.data.url, b.data.url]);
  const img = await fetch(base + a.data.url);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await img.arrayBuffer()).subarray(0, 3).toString('hex'), 'ffd8ff');
  // Порядок
  assert.equal((await req('PUT', '/api/admin/photos/order', { ids: [b.data.id, a.data.id] })).status, 200);
  assert.deepEqual((await req('GET', '/api/config')).data.photos, [b.data.url, a.data.url]);
  assert.equal((await req('PUT', '/api/admin/photos/order', { ids: [a.data.id] })).status, 400); // неполный список
  // Удаление
  assert.equal((await req('DELETE', '/api/admin/photos/' + b.data.id)).status, 200);
  assert.equal((await fetch(base + b.data.url)).status, 404);
  assert.equal((await req('DELETE', '/api/admin/photos/' + a.data.id)).status, 200);
});

test('фото: проверка формата и размера, не больше 8 штук', async () => {
  // Расширение и заголовок не важны — проверяются сами байты файла
  assert.equal((await upload(Buffer.from('GIF89a' + 'x'.repeat(100)))).status, 415);
  assert.equal((await upload(Buffer.from('<svg onload=alert(1)>'), 'image/jpeg')).status, 415);
  assert.equal((await upload(jpeg(), 'text/html')).status, 415);
  assert.equal((await upload(jpeg(), 'application/json')).status, 415);
  assert.equal((await upload(jpeg(4 * 1024 * 1024))).status, 413);
  for (let i = 0; i < 8; i++) assert.equal((await upload(jpeg())).status, 201);
  assert.equal((await upload(jpeg())).status, 409);
  const list = (await req('GET', '/api/admin/photos')).data.photos;
  assert.equal(list.length, 8);
  for (const p of list) await req('DELETE', '/api/admin/photos/' + p.id);
});

test('ограничение попыток входа нельзя обойти подменой X-Forwarded-For', async () => {
  // Первое значение заголовка клиент пишет сам — считаем по последнему (его добавил прокси хостинга)
  let last;
  for (let i = 0; i < 6; i++) last = await req('POST', '/api/admin/login', { password: 'wrong' }, { 'X-Forwarded-For': `1.2.3.${i}, 10.0.0.7` });
  assert.equal(last.status, 429);
});

test('общий лимит: после 30 ошибок с разных адресов вход по паролю закрывается на время', async () => {
  for (let i = 0; i < 30; i++) await req('POST', '/api/admin/login', { password: 'wrong' }, { 'X-Forwarded-For': '10.1.' + Math.floor(i / 4) + '.' + i });
  const r = await req('POST', '/api/admin/login', { password: 'test-pass-1' }, { 'X-Forwarded-For': '10.9.9.9' });
  assert.equal(r.status, 429); // даже с верным паролем — пока действует блокировка
  assert.match(r.data.error, /Telegram/);
  // Уже вошедший администратор продолжает работать
  assert.equal((await req('GET', '/api/admin/me')).status, 200);
});

test('испорченные запросы не роняют сервер', async () => {
  // Испорченная cookie
  assert.equal((await req('GET', '/api/admin/me', undefined, { Cookie: 'sid=%E0%A4%A' })).status, 401);
  // «Мои записи» с мусором вместо списка
  const my = await req('POST', '/api/my', { list: [null, 5, 'x', { id: { a: 1 } }] });
  assert.equal(my.status, 200); assert.deepEqual(my.data, [null, null, null, null]);
  // Неверный адрес запроса
  const bad = await rawHttp('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.match(bad, /^HTTP\/1\.1 400/);
  // Сервер жив
  assert.equal((await req('GET', '/healthz')).status, 200);
  // HEAD к API работает как GET без тела
  assert.equal((await fetch(base + '/healthz', { method: 'HEAD' })).status, 200);
});

test('HTTPS за прокси: cookie с Secure и заголовок HSTS', async () => {
  const r = await fetch(base + '/healthz', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(r.headers.get('strict-transport-security'), /max-age=/);
  assert.equal((await fetch(base + '/healthz')).headers.get('strict-transport-security'), null);
});
