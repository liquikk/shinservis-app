// Общие помощники для страниц
(function (root) {
  'use strict';
  const pad = n => String(n).padStart(2, '0');
  const MON = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const MON_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const DOW = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const DOW_LONG = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

  const U = {
    $: id => document.getElementById(id),
    esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    rub: n => Number(n).toLocaleString('ru-RU') + ' ₽',
    hm: m => pad(Math.floor(m / 60)) + ':' + pad(m % 60),
    pad, MON, MON_SHORT, DOW, DOW_LONG,
    dateParts(date) { const [y, m, d] = date.split('-').map(Number); return { y, m, d, dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay() }; },
    niceDate(date) { const p = U.dateParts(date); return p.d + ' ' + MON[p.m - 1]; },
    addDays(date, n) { const p = U.dateParts(date); const t = new Date(Date.UTC(p.y, p.m - 1, p.d + n)); return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate()); },
    // Запрос к серверу: ошибки превращаются в понятный текст
    async api(url, opts = {}) {
      let r;
      try {
        r = await fetch(url, { credentials: 'same-origin', ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
          body: opts.body && typeof opts.body !== 'string' && !(opts.body instanceof Blob) ? JSON.stringify(opts.body) : opts.body });
      } catch (e) { throw Object.assign(new Error('Нет связи с сервером. Проверьте интернет.'), { status: 0 }); }
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(data.error || 'Ошибка ' + r.status), { status: r.status, field: data.field });
      return data;
    },
    // Мини-приложение Telegram: разворачиваем и на телефоне открываем на весь экран (Telegram 8.0+).
    // На компьютере полноэкранный режим растянул бы окно на весь монитор — там только разворачиваем.
    tgSetup(tg) {
      const at = v => { try { return tg.isVersionAtLeast(v); } catch (e) { return false; } };
      try { tg.ready(); tg.expand(); tg.setHeaderColor('#16181c'); tg.setBackgroundColor('#16181c'); } catch (e) {}
      try { if (at('7.10')) tg.setBottomBarColor('#16181c'); } catch (e) {}
      // Свайп вниз при прокрутке не должен случайно закрывать приложение
      try { if (at('7.7')) tg.disableVerticalSwipes(); } catch (e) {}
      // В полноэкранном режиме сверху кнопки Telegram — отступаем на их высоту (класс tg-full + CSS-переменные Telegram)
      const apply = () => document.documentElement.classList.toggle('tg-full', !!tg.isFullscreen);
      if (/^(android|ios)$/.test(tg.platform) && at('8.0')) {
        try { tg.onEvent('fullscreenChanged', apply); tg.requestFullscreen(); } catch (e) {}
      }
      apply();
    },
    store: {
      get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
      set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
    }
  };
  root.U = U;
})(this);
