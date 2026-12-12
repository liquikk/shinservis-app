// Проверка данных — один и тот же код работает в браузере и на сервере,
// поэтому правила не могут разойтись.
(function (root) {
  'use strict';

  // ---------- Телефон (Россия) ----------
  // Принимаем: +7 / 7 / 8 и 10 цифр, любые пробелы, скобки, дефисы.
  // Код после +7: 9xx — мобильные, 3xx/4xx/8xx — городские (Иркутск 3952, Шелехов 39550).
  function parsePhone(input) {
    const raw = String(input == null ? '' : input).trim();
    if (!raw) return { ok: false, error: 'Введите номер телефона' };
    if (/[^\d\s()+\-.]/.test(raw)) return { ok: false, error: 'В номере могут быть только цифры' };
    if (raw.indexOf('+') > 0 || (raw.match(/\+/g) || []).length > 1) return { ok: false, error: 'Проверьте номер телефона' };
    let d = raw.replace(/\D/g, '');
    if (raw.startsWith('+') && !d.startsWith('7')) return { ok: false, error: 'Принимаем только российские номера, +7' };
    if (d.length === 11 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
    else if (d.length === 11) return { ok: false, error: 'Номер должен начинаться с +7 или 8' };
    if (d.length < 10) return { ok: false, error: 'В номере не хватает цифр' };
    if (d.length > 10) return { ok: false, error: 'В номере лишние цифры' };
    if ('3489'.indexOf(d[0]) < 0) return { ok: false, error: 'Такого кода в России нет — проверьте номер' };
    const tail = d.slice(3);
    if (/^(\d)\1{6}$/.test(tail) || tail === '1234567' || tail === '7654321')
      return { ok: false, error: 'Похоже, номер набран не полностью или с ошибкой' };
    return { ok: true, value: '+7' + d, pretty: formatPhone('+7' + d) };
  }

  // Длина кода города: Шелехов — 39550, Иркутск и область — 395x, остальное — 3 цифры
  function codeLength(d) {
    if (/^39550/.test(d)) return 5;
    if (/^395\d/.test(d)) return 4;
    return 3;
  }
  function formatPhone(e164) {
    const d = String(e164).replace(/\D/g, '').slice(-10);
    if (d.length !== 10) return String(e164);
    const n = codeLength(d), rest = d.slice(n);
    const tail = rest.length === 7 ? rest.slice(0, 3) + '-' + rest.slice(3, 5) + '-' + rest.slice(5)
      : rest.length === 6 ? rest.slice(0, 2) + '-' + rest.slice(2, 4) + '-' + rest.slice(4)
      : rest.slice(0, 1) + '-' + rest.slice(1, 3) + '-' + rest.slice(3);
    return '+7 (' + d.slice(0, n) + ') ' + tail;
  }

  // Маска при вводе: «+7 (9», «+7 (902) 54» … — не мешает стирать
  function maskPhone(input) {
    let d = String(input || '').replace(/\D/g, '');
    if (!d) return '';
    if (d[0] === '8' || d[0] === '7') d = d.slice(1);
    d = d.slice(0, 10);
    let out = '+7';
    if (d.length) out += ' (' + d.slice(0, 3);
    if (d.length >= 3) out += ')';
    if (d.length > 3) out += ' ' + d.slice(3, 6);
    if (d.length > 6) out += '-' + d.slice(6, 8);
    if (d.length > 8) out += '-' + d.slice(8, 10);
    return out;
  }

  // ---------- Имя ----------
  function parseName(input) {
    const v = String(input == null ? '' : input).replace(/\s+/g, ' ').trim();
    if (!v) return { ok: false, error: 'Введите имя' };
    if (/\d/.test(v)) return { ok: false, error: 'В имени не должно быть цифр' };
    if (!/^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё .'\-]*$/.test(v)) return { ok: false, error: 'Имя — только буквы, пробел и дефис' };
    if ((v.match(/[A-Za-zА-Яа-яЁё]/g) || []).length < 2) return { ok: false, error: 'Имя слишком короткое' };
    if (v.length > 40) return { ok: false, error: 'Имя слишком длинное' };
    if (/(.)\1\1/i.test(v.replace(/[ .'\-]/g, ''))) return { ok: false, error: 'Проверьте имя — похоже на опечатку' };
    return { ok: true, value: capitalizeName(v) };
  }

  // «АБДУЛ», «абдул» → «Абдул», «анна-мария» → «Анна-Мария».
  // Слова со смешанным регистром («МакКуин», «О'Нил») не трогаем.
  function capitalizeName(v) {
    return v.replace(/[A-Za-zА-Яа-яЁё]+/g, w =>
      w === w.toUpperCase() || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w);
  }

  // Для поиска: без регистра, «ё» = «е»
  function searchKey(s) { return String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е'); }

  // ---------- Дата и время ----------
  function isDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2020 && y <= 2100;
  }
  function isTime(s) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s)) || s === '24:00'; }
  function timeToMin(s) { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; }
  function minToTime(m) { return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }

  // Целое число в диапазоне
  function isInt(v, min, max) { return Number.isInteger(v) && v >= min && v <= max; }

  // Короткий текст без управляющих символов
  function cleanText(v, max) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  const api = { parsePhone, formatPhone, maskPhone, parseName, capitalizeName, searchKey, isDate, isTime, timeToMin, minToTime, isInt, cleanText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Validate = api;
})(typeof self !== 'undefined' ? self : this);
