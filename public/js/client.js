// Страница записи для клиентов. Работает и в браузере, и как мини-приложение Telegram.
(async function () {
  'use strict';
  const { $, esc, rub, hm, api, niceDate, dateParts, DOW } = U;
  const MY_KEY = 'shinomontazh-my';

  // ---------- Telegram Mini App ----------
  // Библиотеку Telegram грузим только внутри Telegram: в браузере она не нужна,
  // а если telegram.org недоступен, страница не будет ждать её загрузки.
  let tg = null;
  if (/tgWebAppData/.test(location.hash + location.search)) {
    await new Promise(resolve => {
      const s = document.createElement('script');
      s.src = 'https://telegram.org/js/telegram-web-app.js';
      s.onload = s.onerror = resolve;
      setTimeout(resolve, 4000);
      document.head.appendChild(s);
    });
    const w = window.Telegram && window.Telegram.WebApp;
    if (w && w.initData) { tg = w; U.tgSetup(tg); }
  }

  // ---------- Настройки шиномонтажа с сервера ----------
  let C;
  try { C = await api('/api/config'); }
  catch (e) { $('view').innerHTML = '<p class="err">' + esc(e.message) + '</p><button class="btn" id="retry" style="width:100%;margin-top:12px">Повторить</button>'; $('retry').onclick = () => location.reload(); return; }

  const biz = C.business;
  document.title = biz.name + ' — запись';
  $('demo').hidden = !C.demo;
  $('name').innerHTML = esc(biz.name).replace(/(\d+)$/, '<b>$1</b>');
  $('tagline').textContent = biz.tagline;
  const allDay = C.schedule.hours.every(h => !h.off && h.open === '00:00' && h.close === '24:00');
  const hs = C.schedule.hours, same = hs.every(h => !h.off && h.open === hs[0].open && h.close === hs[0].close);
  const ht = hs[dateParts(C.today).dow];
  $('hours').textContent = allDay ? 'Круглосуточно, без выходных' : same ? 'Ежедневно ' + hs[0].open + '–' + hs[0].close
    : ht.off ? 'Сегодня выходной' : 'Сегодня ' + ht.open + '–' + ht.close;
  $('hours').hidden = false;
  $('phone').textContent = biz.phonePretty; $('phone').href = 'tel:' + biz.phone; $('phone').hidden = false;
  $('addr').textContent = biz.address; $('addr').hidden = false;
  if (biz.mapUrl) $('addr').href = biz.mapUrl; else $('addr').removeAttribute('href');
  // Фото сразу ставим на страницу: «ленивая» картинка вне страницы в Chrome вообще не загружается.
  // Если файл не открылся — убираем, чтобы не было пустой рамки
  (C.photos || []).forEach(src => { const img = new Image(); img.alt = 'Фото шиномонтажа'; img.decoding = 'async'; img.onerror = () => img.remove(); img.src = src; $('photos').appendChild(img); });

  // Стрелки для горизонтальной ленты (фото, дни): видны только с мышью и только когда есть куда листать
  function scrollArrows(el) {
    if (!el || el.parentNode.classList.contains('gal')) return;
    const box = document.createElement('div'); box.className = 'gal';
    el.parentNode.insertBefore(box, el); box.appendChild(el);
    const btn = (cls, dir, label) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'gal-b ' + cls; b.textContent = dir < 0 ? '‹' : '›'; b.setAttribute('aria-label', label);
      b.onclick = () => el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.8), behavior: 'smooth' });
      box.appendChild(b);
    };
    btn('l', -1, 'Листать назад'); btn('r', 1, 'Листать вперёд');
    const update = () => {
      box.classList.toggle('can-l', el.scrollLeft > 2);
      box.classList.toggle('can-r', el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
    };
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    el.addEventListener('load', update, true); // фото догрузились — ширина ленты выросла
    update();
  }
  scrollArrows($('photos'));

  // ---------- Состояние ----------
  const tgName = tg && tg.initDataUnsafe && tg.initDataUnsafe.user ? [tg.initDataUnsafe.user.first_name, tg.initDataUnsafe.user.last_name].filter(Boolean).join(' ') : '';
  const saved = U.store.get('shinomontazh-contact', {});
  const state = {
    step: 0, services: [], radius: null, date: null, time: null,
    name: saved.name || (Validate.parseName(tgName).ok ? tgName : ''), phone: saved.phone || '', consent: false,
    slots: null, slotsDur: 0, slotsError: '', error: '', booked: null, sending: false
  };
  const svc = id => C.services.find(s => s.id === id);
  const available = s => state.radius == null || s.prices[state.radius] != null;
  const total = () => state.services.reduce((a, id) => a + (svc(id).prices[state.radius] || 0), 0);

  // ---------- Шаги ----------
  const STEPS = [stepService, stepRadius, stepTime, stepContacts];
  function render() {
    $('steps').querySelectorAll('i').forEach((el, i) => el.classList.toggle('on', i <= state.step));
    $('steps').style.display = state.step > 3 ? 'none' : '';
    if (state.step > 3) return stepDone();
    STEPS[state.step]();
    $('back').hidden = state.step === 0;
    $('next').textContent = state.step === 3 ? (state.sending ? 'Записываем…' : 'Записаться') : 'Далее';
    $('next').disabled = state.sending || ![state.services.length > 0, state.radius !== null, state.time !== null, true][state.step];
    if (tg) state.step > 0 ? tg.BackButton.show() : tg.BackButton.hide();
  }

  function stepService() {
    $('view').innerHTML = '<h2>Что нужно сделать?</h2><p class="hint" style="margin:-6px 0 12px">Можно выбрать несколько услуг</p><div class="list">' +
      C.services.map(s => {
        const prices = Object.values(s.prices);
        return '<button class="opt' + (state.services.includes(s.id) ? ' sel' : '') + '" data-s="' + esc(s.id) + '" aria-pressed="' + state.services.includes(s.id) + '">' +
          '<span>' + esc(s.title) + '<small>' + esc(s.note) + '</small></span><span class="pr">от ' + rub(Math.min.apply(null, prices)) + '</span></button>';
      }).join('') + '</div>' + (state.note ? '<p class="hint" style="color:var(--acc)">' + esc(state.note) + '</p>' : '') + '<div id="mine"></div>';
    renderMine();
  }

  function stepRadius() {
    $('view').innerHTML = '<h2>Радиус колёс</h2><div class="grid">' +
      C.radii.map(r => {
        const ok = state.services.every(id => svc(id).prices[r] != null);
        return '<button class="pill' + (state.radius === r ? ' sel' : '') + '" data-r="' + r + '"' + (ok ? '' : ' disabled title="Для этого радиуса выбранные услуги не делаем"') + '>R' + r + '</button>';
      }).join('') + '</div><p class="hint">Радиус написан на боковине шины, например 205/55 <b>R16</b>.</p>' + summary();
  }

  async function loadSlots() {
    state.slots = null; state.slotsError = '';
    render();
    try {
      const r = await api('/api/slots?date=' + state.date + '&services=' + state.services.join(',') + '&radius=' + state.radius);
      state.slots = r.starts; state.slotsDur = r.dur;
    } catch (e) { state.slots = []; state.slotsError = e.message; }
    if (state.step === 2) render();
  }

  function stepTime() {
    let html = '<h2>Когда приедете?</h2>' + (state.error ? '<p class="err">' + esc(state.error) + '</p>' : '') + '<div class="days">' +
      C.days.map(d => {
        const p = dateParts(d.date);
        return '<button class="day' + (d.date === state.date ? ' sel' : '') + '" data-d="' + d.date + '"' + (d.open ? '' : ' disabled') + '>' +
          '<small>' + (d.date === C.today ? 'Сегодня' : DOW[p.dow]) + '</small><b>' + p.d + '</b>' + (d.open ? '' : '<small>выходной</small>') + '</button>';
      }).join('') + '</div>';
    if (state.slots === null) html += '<p class="loading">Ищем свободное время…</p>';
    else if (state.slotsError) html += '<p class="err">' + esc(state.slotsError) + '</p>';
    else if (!state.slots.length) html += '<p class="hint">На этот день свободного времени нет — выберите другой день.</p>';
    else html += '<div class="grid times">' + state.slots.map(m => '<button class="pill' + (state.time === m ? ' sel' : '') + '" data-t="' + m + '">' + hm(m) + '</button>').join('') + '</div>' +
      '<p class="hint">Займёт около ' + state.slotsDur + ' мин. Показано только свободное время.</p>';
    // Лента дней перерисовывается — сохраняем, докуда её пролистали
    const old = $('view').querySelector('.days'), keep = old ? old.scrollLeft : 0;
    $('view').innerHTML = html;
    const days = $('view').querySelector('.days');
    days.scrollLeft = keep;
    scrollArrows(days);
  }

  function stepContacts() {
    $('view').innerHTML = '<h2>Ваши контакты</h2>' +
      '<label for="nm">Имя</label><input class="field" id="nm" autocomplete="given-name" maxlength="40" value="' + esc(state.name) + '">' +
      '<p class="err" id="nmErr"></p>' +
      '<label for="ph">Телефон</label><input class="field" id="ph" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 (900) 000-00-00" maxlength="18" value="' + esc(state.phone ? Validate.maskPhone(state.phone) : '') + '">' +
      '<p class="err" id="phErr"></p>' +
      '<div class="trap" aria-hidden="true"><label>Сайт<input id="website" tabindex="-1" autocomplete="off"></label></div>' +
      '<label class="consent"><input type="checkbox" id="consent"' + (state.consent ? ' checked' : '') + '><span>Согласен на обработку персональных данных для записи — <a href="/privacy" target="_blank">подробнее</a></span></label>' +
      '<p class="err" id="cErr"></p><p class="err" id="err">' + esc(state.error) + '</p>' + summary();
    const nm = $('nm'), ph = $('ph');
    nm.addEventListener('input', () => { state.name = nm.value; clearErr(nm, 'nmErr'); });
    nm.addEventListener('blur', () => { if (nm.value.trim()) checkName(); });
    ph.addEventListener('input', () => {
      // Маска: подставляем +7, скобки и дефисы, курсор оставляем в конце
      const before = ph.value;
      const masked = Validate.maskPhone(before);
      if (masked !== before && !(before.length < (state.phoneShown || '').length)) ph.value = masked;
      state.phoneShown = ph.value; state.phone = ph.value; clearErr(ph, 'phErr');
    });
    ph.addEventListener('blur', () => { if (ph.value.trim()) checkPhone(); });
    $('consent').addEventListener('change', e => { state.consent = e.target.checked; $('cErr').textContent = ''; });
  }
  function clearErr(input, id) { input.classList.remove('bad'); $(id).textContent = ''; $('err').textContent = ''; state.error = ''; }
  function checkName() {
    const r = Validate.parseName(state.name);
    $('nm').classList.toggle('bad', !r.ok); $('nmErr').textContent = r.ok ? '' : r.error;
    if (r.ok) { state.name = r.value; $('nm').value = r.value; } // «АБДУЛ» → «Абдул»
    return r.ok;
  }
  function checkPhone() {
    const r = Validate.parsePhone(state.phone);
    $('ph').classList.toggle('bad', !r.ok); $('phErr').textContent = r.ok ? '' : r.error;
    if (r.ok) { $('ph').value = r.pretty; state.phone = r.value; }
    return r.ok;
  }

  function summary() {
    if (!state.services.length || state.radius === null) return '';
    return '<div class="sum">' +
      state.services.map(id => '<div><span>' + esc(svc(id).title) + '</span><b>' + rub(svc(id).prices[state.radius]) + '</b></div>').join('') +
      (state.time !== null ? '<div><span>Когда</span><b>' + niceDate(state.date) + ', ' + hm(state.time) + '</b></div>' : '') +
      '<div class="tot"><span>Итого, R' + state.radius + '</span><span>' + rub(total()) + '</span></div></div>';
  }

  function stepDone() {
    const b = state.booked;
    $('view').innerHTML = '<div class="done"><div class="ic" aria-hidden="true">✓</div><h2>Вы записаны!</h2>' +
      '<p>' + niceDate(b.date) + ', ' + hm(b.start) + '<br>' + esc(biz.address) + '</p>' +
      '<p class="hint">Если планы изменятся, отмените запись ниже или позвоните: ' + esc(biz.phonePretty) + '</p>' +
      (b.telegram ? '<p class="hint">Подтверждение отправили в Telegram, напомним за 2 часа.</p>'
        : C.telegram && b.tgCode ? '<a class="tg" href="https://t.me/' + encodeURIComponent(C.telegram.username) + '?start=' + b.tgCode + '" target="_blank" rel="noopener">Напомнить в Telegram</a><p class="hint">Пришлём напоминание за 2 часа, отменить можно прямо в чате</p>' : '') +
      '</div><div id="mine"></div>';
    $('back').hidden = true;
    $('next').textContent = 'Новая запись';
    $('next').disabled = false;
    if (tg) tg.BackButton.hide();
    renderMine();
  }

  // ---------- Мои записи ----------
  async function renderMine() {
    const list = U.store.get(MY_KEY, []);
    if (!list.length) return;
    let items;
    try { items = await api('/api/my', { method: 'POST', body: { list } }); } catch (e) { return; }
    const alive = list.filter((x, i) => items[i] && items[i].status !== 'cancelled' && (items[i].date > C.today || (items[i].date === C.today && items[i].status === 'new')));
    U.store.set(MY_KEY, alive); // забываем прошедшие и отменённые
    const show = items.map((b, i) => b && { ...b, token: list[i].token }).filter(b => b && b.status === 'new' && b.date >= C.today)
      .sort((a, b) => (a.date + hm(a.start)).localeCompare(b.date + hm(b.start)));
    const box = $('mine'); if (!box) return;
    box.innerHTML = show.length ? '<div class="mine"><h2>Мои записи</h2><div class="list">' + show.map(b =>
      '<div class="opt"><span>' + niceDate(b.date) + ', ' + hm(b.start) + '<small>' + esc(b.items.map(x => x.title).join(', ')) + ' · R' + b.radius + ' · ' + rub(b.total) + '</small></span>' +
      '<button class="cancel" data-c="' + esc(b.id) + '" data-tok="' + esc(b.token) + '">Отменить</button></div>').join('') + '</div></div>' : '';
  }

  // ---------- События ----------
  $('view').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.s) {
      const id = b.dataset.s;
      state.note = '';
      if (state.services.includes(id)) state.services = state.services.filter(x => x !== id);
      else {
        // Несовместимые услуги: «Сезонная переобувка» уже включает балансировку и т. п.
        const a = svc(id);
        const conflict = state.services.filter(x => (a.excludes || []).includes(x) || (svc(x).excludes || []).includes(id));
        if (conflict.length) state.note = 'Убрали «' + conflict.map(x => svc(x).title).join('», «') + '»: вместе с «' + a.title + '» не выбирается';
        state.services = state.services.filter(x => !conflict.includes(x)).concat(id);
      }
      if (state.radius != null && !state.services.every(x => svc(x).prices[state.radius] != null)) state.radius = null;
      state.time = null; state.slots = null;
    }
    if (b.dataset.r) { state.radius = +b.dataset.r; state.time = null; state.slots = null; }
    if (b.dataset.d) { state.date = b.dataset.d; state.time = null; state.error = ''; return loadSlots(); }
    if (b.dataset.t) { state.time = +b.dataset.t; state.error = ''; }
    if (b.dataset.c) {
      if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Точно отменить?'; return; }
      b.disabled = true; b.textContent = 'Отменяем…';
      try { await api('/api/bookings/' + encodeURIComponent(b.dataset.c) + '?token=' + encodeURIComponent(b.dataset.tok), { method: 'DELETE' }); }
      catch (err) { b.disabled = false; b.textContent = 'Отменить'; alertBox(err.message); return; }
      return renderMine();
    }
    render();
  });
  function alertBox(msg) { const p = document.createElement('p'); p.className = 'err'; p.textContent = msg; $('mine').prepend(p); setTimeout(() => p.remove(), 5000); }

  function goBack() { state.step = Math.max(0, state.step - 1); state.error = ''; render(); window.scrollTo(0, 0); }
  $('back').addEventListener('click', goBack);
  if (tg) tg.BackButton.onClick(goBack);

  $('next').addEventListener('click', async () => {
    if (state.step > 3) { Object.assign(state, { step: 0, services: [], radius: null, date: null, time: null, booked: null, consent: false }); return render(); }
    if (state.step === 1) {
      if (!state.date) state.date = (C.days.find(d => d.open) || {}).date;
      state.step = 2; return loadSlots();
    }
    if (state.step === 3) return submit();
    state.step++; render(); window.scrollTo(0, 0);
  });

  async function submit() {
    const okName = checkName(), okPhone = checkPhone();
    if (!state.consent) $('cErr').textContent = 'Отметьте согласие — без него мы не можем принять запись';
    if (!okName || !okPhone || !state.consent) return;
    state.sending = true; render();
    try {
      const b = await api('/api/bookings', { method: 'POST', body: {
        date: state.date, start: state.time, services: state.services, radius: state.radius,
        name: state.name, phone: state.phone, consent: true, website: $('website') ? $('website').value : '',
        initData: tg ? tg.initData : undefined } });
      U.store.set(MY_KEY, U.store.get(MY_KEY, []).concat({ id: b.id, token: b.token }));
      U.store.set('shinomontazh-contact', { name: state.name, phone: state.phone }); // в следующий раз не вводить заново
      state.booked = b; state.step = 4; state.sending = false;
      if (tg) try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
      render(); window.scrollTo(0, 0);
    } catch (err) {
      state.sending = false;
      if (err.status === 409 || err.field === 'start' || err.field === 'date') { state.step = 2; state.time = null; state.error = err.message; return loadSlots(); }
      if (err.field === 'services' || err.field === 'radius') { state.step = 0; state.error = ''; render(); return; }
      state.error = err.message; render();
      if (err.field === 'name') { $('nm').classList.add('bad'); $('nmErr').textContent = err.message; $('err').textContent = ''; }
      if (err.field === 'phone') { $('ph').classList.add('bad'); $('phErr').textContent = err.message; $('err').textContent = ''; }
    }
  }

  render();
  if ('serviceWorker' in navigator && !tg) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
