// Админка: расписание, клиенты, настройки.
(async function () {
  'use strict';
  const { $, esc, rub, hm, niceDate, dateParts, addDays, DOW, DOW_LONG, MON } = U;
  const STATUS = { new: 'ожидается', arrived: 'приехал', noshow: 'не приехал', cancelled: 'отменена' };
  const SOURCE = { online: 'онлайн', telegram: 'Telegram', phone: 'по телефону', walkin: 'без записи' };

  // Все запросы: при 401 показываем вход
  async function api(url, opts) {
    try { const r = await U.api(url, opts); $('offline').hidden = true; return r; }
    catch (e) {
      if (e.status === 401 && !url.endsWith('/login')) showLogin();
      if (e.status === 0) $('offline').hidden = false;
      throw e;
    }
  }

  let PUB = null; // публичные настройки (название, демо)
  try { PUB = await U.api('/api/config'); } catch (e) {}
  if (PUB) { $('loginBiz').textContent = PUB.business.name; $('demoHint').hidden = !PUB.demo; $('demoBar').hidden = !PUB.demo; $('title').textContent = PUB.business.name; }

  // ---------- Вход ----------
  function showLogin(msg) { $('app').hidden = true; $('login').hidden = false; $('lErr').textContent = msg || ''; $('pw').focus(); }
  $('login').addEventListener('submit', async e => {
    e.preventDefault();
    try { await api('/api/admin/login', { method: 'POST', body: { password: $('pw').value } }); }
    catch (err) { $('lErr').textContent = err.message; return; }
    $('pw').value = ''; start();
  });
  $('pw').addEventListener('input', () => { $('lErr').textContent = ''; });
  $('logout').addEventListener('click', async () => { try { await api('/api/admin/logout', { method: 'POST', body: {} }); } catch (e) {} showLogin(); });

  // ---------- Общее ----------
  const S = { tab: 'day', day: PUB ? PUB.today : new Date().toISOString().slice(0, 10), weekFrom: null, dayData: null, settings: null };
  let toastTimer = null, undoFn = null;
  function toast(text, undo) {
    $('toastText').textContent = text; $('toastBtn').hidden = !undo; undoFn = undo || null;
    $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, undo ? 7000 : 4000);
  }
  $('toastBtn').addEventListener('click', () => { $('toast').hidden = true; if (undoFn) undoFn(); });
  const monday = date => addDays(date, -((dateParts(date).dow + 6) % 7));
  const longDate = date => { const p = dateParts(date); return p.d + ' ' + MON[p.m - 1] + ', ' + DOW_LONG[p.dow]; };

  document.querySelectorAll('.tab[data-tab]').forEach(t => t.addEventListener('click', () => openTab(t.dataset.tab)));
  function openTab(tab) {
    S.tab = tab;
    document.querySelectorAll('.tab[data-tab]').forEach(t => t.classList.toggle('on', t.dataset.tab === tab));
    ['day', 'week', 'search', 'report', 'settings'].forEach(x => { $('tab-' + x).hidden = x !== tab; });
    if (tab === 'report') loadReport();
    if (tab === 'day') loadDay();
    if (tab === 'week') loadWeek();
    if (tab === 'settings') loadSettings();
    if (tab === 'search') $('q').focus();
  }

  // ---------- Карточка записи ----------
  // Те же правила, что на сервере: «приехал» — в день записи, «не приехал» — после её начала
  function canMark(b, status) {
    const d = S.dayData; if (!d || !d.today) return true;
    if (b.date > d.today) return false;
    if (status === 'noshow' && b.date === d.today && b.start > d.nowMin) return b.status === 'noshow';
    return true;
  }
  function recHtml(b, { withDate = false, actions = true } = {}) {
    const c = b.client || {};
    const anon = !b.client; // клиент без записи, телефон не оставил
    const tags = [
      b.source === 'walkin' && b.name === 'Без записи' ? '' : '<span class="tag">' + (SOURCE[b.source] || b.source) + '</span>',
      b.confirmed && b.status === 'new' ? '<span class="tag good">подтвердил 👍</span>' : '',
      b.status === 'cancelled' ? '<span class="tag">' + (b.cancelledBy === 'admin' ? 'отменена' : 'отменил клиент') + '</span>' : '',
      anon ? '' : c.arrived > 0 ? '<span class="tag">визитов: ' + c.arrived + '</span>'
        : c.total > 1 ? '<span class="tag">записей: ' + c.total + ', ещё не приезжал</span>' : '<span class="tag">новый клиент</span>',
      // На этот номер записывались под другими именами — администратору стоит уточнить при звонке
      (c.names || []).length > 1 ? '<span class="tag warn" title="С этого номера записывались: ' + esc(c.names.join(', ')) + '">на номере имена: ' + esc(c.names.join(', ')) + '</span>' : '',
      c.noshow > 0 ? '<span class="tag warn">неявок: ' + c.noshow + '</span>' : '',
      b.rating ? '<span class="tag ' + (b.rating >= 4 ? 'good' : 'warn') + '">' + b.rating + '★</span>' : '',
      b.sample ? '<span class="tag">тестовая</span>' : ''
    ].join('');
    const acts = !actions ? '' : b.status === 'cancelled'
      ? '<button class="b" data-act="new">Вернуть</button>'
      : (canMark(b, 'arrived') ? '<button class="b ok' + (b.status === 'arrived' ? ' on' : '') + '" data-act="arrived">Приехал</button>' : '') +
        (canMark(b, 'noshow') ? '<button class="b no' + (b.status === 'noshow' ? ' on' : '') + '" data-act="noshow">Не приехал</button>' : '') +
        '<button class="b" data-act="edit">Изменить</button>' +
        '<button class="b ghost" data-act="cancelled" aria-label="Отменить запись" title="Отменить запись">✕</button>';
    return '<div class="rec ' + b.status + '" data-id="' + esc(b.id) + '" data-date="' + b.date + '">' +
      '<div class="t">' + hm(b.start) + '<small>' + (withDate ? niceDate(b.date) : 'до ' + hm(b.start + b.dur)) + '</small></div>' +
      '<div><div class="who">' + esc(b.name) + tags + '</div>' +
      '<div class="what">' + esc(b.items.map(x => x.title).join(', ')) + ' · R' + b.radius + ' · ' + rub(b.total) + '</div>' +
      (b.phone ? '<a href="tel:' + esc(b.phone) + '">' + esc(Validate.formatPhone(b.phone)) + '</a>' : '<span class="mute small">телефон не указан</span>') +
      (c.note ? '<div class="what">📝 ' + esc(c.note) + '</div>' : '') +
      (b.feedback ? '<div class="what">💬 «' + esc(b.feedback) + '»</div>' : '') + '</div>' +
      (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
  }

  async function onRecClick(e, reload) {
    const btn = e.target.closest('[data-act]'); if (!btn) return;
    const el = btn.closest('.rec'); const id = el.dataset.id;
    const act = btn.dataset.act;
    const b = (S.dayData && S.dayData.bookings.find(x => x.id === id)) || null;
    if (act === 'edit') return openBooking(b);
    const prev = b ? b.status : null;
    const status = act !== 'cancelled' && act !== 'new' && b && b.status === act ? 'new' : act; // повторный клик снимает отметку
    btn.disabled = true;
    try {
      await api('/api/admin/bookings/' + id + '/status', { method: 'POST', body: { status } });
      if (act === 'cancelled') toast('Запись ' + (b ? hm(b.start) + ' ' : '') + 'отменена', () => api('/api/admin/bookings/' + id + '/status', { method: 'POST', body: { status: prev || 'new' } }).then(reload).catch(err => toast(err.message)));
    } catch (err) { toast(err.message); }
    reload();
  }

  // ---------- День ----------
  async function loadDay() {
    $('dCur').textContent = longDate(S.day); $('dPick').value = S.day;
    try { S.dayData = await api('/api/admin/day?date=' + S.day); } catch (e) { return; }
    renderDay();
  }
  function renderDay() {
    const d = S.dayData; const list = d.bookings;
    const live = list.filter(b => b.status !== 'cancelled');
    const act = list.filter(b => b.status === 'new' || b.status === 'arrived');
    $('dStats').innerHTML =
      '<div class="stat"><b>' + live.length + '</b><span>записей' + (d.hours ? '' : ' · выходной') + '</span></div>' +
      '<div class="stat"><b>' + rub(act.reduce((a, b) => a + b.total, 0)) + '</b><span>ожидаемая выручка</span></div>' +
      '<div class="stat"><b>' + list.filter(b => b.status === 'arrived').length + '</b><span>приехали</span></div>' +
      '<div class="stat"><b>' + list.filter(b => b.status === 'noshow').length + '</b><span>не приехали</span></div>';

    // Загрузка постов по часам в рабочее время
    const from = d.hours ? Math.floor(d.hours.open / 60) : 0, to = d.hours ? Math.ceil(d.hours.close / 60) : 24;
    const nowH = d.today === d.date ? Math.floor(d.nowMin / 60) : -1;
    let cells = '';
    for (let h = from; h < to; h++) {
      let used = 0, blocked = 0;
      for (let m = h * 60; m < h * 60 + 60; m += d.slotStep) {
        const u = act.filter(b => m >= b.start && m < b.start + b.dur).length;
        const bl = d.blocks.filter(x => m >= x.start && m < x.end).reduce((a, x) => a + x.posts, 0);
        used = Math.max(used, u + bl); blocked = Math.max(blocked, bl);
      }
      const cls = blocked >= d.posts ? 'bl' : used >= d.posts ? 'h2' : used > 0 ? 'h1' : '';
      cells += '<i class="' + cls + (h === nowH ? ' now' : '') + '" title="' + U.pad(h) + ':00 — занято постов: ' + Math.min(used, d.posts) + ' из ' + d.posts + (blocked ? ', закрыто: ' + blocked : '') + '"></i>';
    }
    $('dLoad').style.gridTemplateColumns = 'repeat(' + (to - from) + ',minmax(0,1fr))';
    $('dLoad').innerHTML = cells;
    const span = to - from, n = Math.min(6, span);
    $('dTicks').innerHTML = Array.from({ length: n + 1 }, (_, i) => '<span>' + U.pad(Math.round(from + span * i / n)) + ':00</span>').join('');
    $('dBlocks').innerHTML = d.blocks.map(x => '<span class="blk">🚫 ' + hm(x.start) + '–' + hm(x.end) + ' · ' + (x.posts < d.posts ? 'закрыто постов: ' + x.posts + ' из ' + d.posts : 'закрыты все посты') + (x.reason ? ' · «' + esc(x.reason) + '»' : '') +
      '<button data-block="' + x.id + '" aria-label="Открыть время" title="Открыть время">×</button></span>').join('');
    $('dList').innerHTML = list.length ? list.map(b => recHtml(b)).join('') : '<div class="empty">' + (d.hours ? 'На этот день записей нет' : 'Выходной день') + '</div>';
  }
  $('dList').addEventListener('click', e => onRecClick(e, loadDay));
  $('dBlocks').addEventListener('click', async e => {
    const b = e.target.closest('[data-block]'); if (!b) return;
    try { await api('/api/admin/blocks/' + b.dataset.block, { method: 'DELETE' }); toast('Время снова открыто для записи'); } catch (err) { toast(err.message); }
    loadDay();
  });
  $('dPrev').addEventListener('click', () => { S.day = addDays(S.day, -1); loadDay(); });
  $('dNext').addEventListener('click', () => { S.day = addDays(S.day, 1); loadDay(); });
  $('dToday').addEventListener('click', () => { S.day = S.dayData ? S.dayData.today : S.day; loadDay(); });
  $('dPick').addEventListener('change', e => { if (Validate.isDate(e.target.value)) { S.day = e.target.value; loadDay(); } });

  // ---------- Неделя ----------
  async function loadWeek() {
    S.weekFrom = S.weekFrom || monday(S.day);
    const to = addDays(S.weekFrom, 6);
    $('wCur').textContent = niceDate(S.weekFrom) + ' — ' + niceDate(to);
    let w; try { w = await api('/api/admin/week?from=' + S.weekFrom); } catch (e) { return; }
    let total = 0, count = 0;
    $('week').innerHTML = w.days.map(d => {
      const live = d.bookings.filter(b => b.status !== 'cancelled');
      const sum = live.filter(b => b.status !== 'noshow').reduce((a, b) => a + b.total, 0);
      total += sum; count += live.length;
      const p = dateParts(d.date);
      return '<div class="wd' + (d.date === w.today ? ' today' : '') + (d.hours ? '' : ' off') + '" data-date="' + d.date + '" tabindex="0" role="button">' +
        '<h3>' + DOW[p.dow] + ', ' + p.d + ' ' + U.MON_SHORT[p.m - 1] + '</h3>' +
        '<div class="sum">' + (d.hours ? live.length + ' зап. · ' + rub(sum) : 'выходной') + '</div>' +
        live.map(b => '<span class="chipb ' + b.status + '">' + hm(b.start) + ' ' + esc(b.name) + '</span>').join('') +
        closedChips(d.blocks, w.posts) + '</div>';
    }).join('');
    $('wSum').textContent = 'За неделю: ' + count + ' зап., ' + rub(total);
  }
  // Закрытое время в неделе: объединяем пересекающиеся интервалы, «все посты» или «часть постов»
  function closedChips(blocks, posts) {
    if (!blocks.length) return '';
    const sorted = [...blocks].sort((a, b) => a.start - b.start), merged = [];
    for (const x of sorted) {
      const last = merged[merged.length - 1];
      if (last && x.start <= last.end) { last.end = Math.max(last.end, x.end); last.full = last.full || x.posts >= posts; }
      else merged.push({ start: x.start, end: x.end, full: x.posts >= posts });
    }
    const allDay = merged.length === 1 && merged[0].start === 0 && merged[0].end === 1440 && merged[0].full;
    if (allDay) return '<span class="chipb" style="border-left-color:#a55">🚫 закрыто весь день</span>';
    return merged.slice(0, 3).map(m => '<span class="chipb" style="border-left-color:#a55" title="' + (m.full ? 'закрыты все посты' : 'закрыта часть постов') + '">🚫 ' + hm(m.start) + '–' + hm(m.end) + (m.full ? '' : ' (частично)') + '</span>').join('') +
      (merged.length > 3 ? '<span class="chipb" style="border-left-color:#a55">🚫 ещё ' + (merged.length - 3) + '</span>' : '');
  }
  const openDayFromWeek = e => { const el = e.target.closest('.wd'); if (!el) return; S.day = el.dataset.date; openTab('day'); };
  $('week').addEventListener('click', openDayFromWeek);
  $('week').addEventListener('keydown', e => { if (e.key === 'Enter') openDayFromWeek(e); });
  $('wPrev').addEventListener('click', () => { S.weekFrom = addDays(S.weekFrom, -7); loadWeek(); });
  $('wNext').addEventListener('click', () => { S.weekFrom = addDays(S.weekFrom, 7); loadWeek(); });
  $('wToday').addEventListener('click', () => { S.weekFrom = monday(PUB ? PUB.today : S.day); loadWeek(); });

  // ---------- Клиенты (поиск) ----------
  let qTimer = null;
  $('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(search, 300); });
  async function search() {
    const q = $('q').value.trim();
    if (q.length < 3) { $('results').innerHTML = ''; $('client').innerHTML = ''; return; }
    let list; try { list = await api('/api/admin/search?q=' + encodeURIComponent(q)); } catch (e) { return; }
    // Клиент = номер телефона. Карточка на каждый найденный номер, со всеми именами
    const byPhone = new Map();
    list.forEach(b => { if (b.phone && b.client && !byPhone.has(b.phone)) byPhone.set(b.phone, b.client); });
    $('client').innerHTML = [...byPhone].slice(0, 6).map(([phone, c]) =>
      '<div class="card" style="margin:0 0 8px"><div style="display:flex;gap:8px;align-items:flex-start;justify-content:space-between"><h3 style="margin:0">' + esc(c.names.join(' / ')) + ' · ' + esc(Validate.formatPhone(phone)) + '</h3>' +
      '<button class="b" type="button" data-client="' + esc(phone) + '">Изменить</button></div>' +
      '<p class="mute" style="margin:6px 0 0">Записей: ' + c.total + ' · приезжал: ' + c.arrived + ' · не приехал: ' + c.noshow + ' · отменил: ' + c.cancelled + ' · оплачено услуг на ' + rub(c.spent) + '</p>' +
      (c.note ? '<p class="small" style="margin:6px 0 0">📝 ' + esc(c.note) + '</p>' : '') +
      (c.names.length > 1 ? '<p class="small" style="margin:6px 0 0;color:var(--err)">С этого номера записывались под разными именами — уточните у клиента при звонке.</p>' : '') + '</div>').join('');
    $('results').innerHTML = list.length ? list.map(b => recHtml(b, { withDate: true, actions: false })).join('') : '<div class="empty">Ничего не нашлось</div>';
  }
  $('client').addEventListener('click', e => { const b = e.target.closest('[data-client]'); if (b) openClient(b.dataset.client, search); });
  $('results').addEventListener('click', e => { const r = e.target.closest('.rec'); if (!r || e.target.closest('a')) return; S.day = r.dataset.date; openTab('day'); });

  // ---------- Окно записи ----------
  let editing = null, cfgCache = null;
  async function cfg() { if (!cfgCache) cfgCache = await api('/api/admin/settings'); return cfgCache; }

  async function openBooking(b) {
    const c = await cfg();
    editing = b;
    $('bTitle').textContent = b ? 'Изменить запись' : 'Новая запись (по телефону)';
    const chosen = b ? b.items.map(x => x.id) : [];
    $('bServices').innerHTML = c.services.filter(s => s.active || chosen.includes(s.id)).map(s =>
      '<label><input type="checkbox" value="' + esc(s.id) + '"' + (chosen.includes(s.id) ? ' checked' : '') + '>' + esc(s.title) + '</label>').join('');
    $('bRadius').innerHTML = c.radii.map(r => '<option value="' + r + '">R' + r + '</option>').join('');
    $('bRadius').value = b ? b.radius : (c.radii.includes(16) ? 16 : c.radii[0]);
    $('bDate').value = b ? b.date : S.day;
    $('bName').value = b ? b.name : ''; $('bPhone').value = b && b.phone ? Validate.formatPhone(b.phone) : '';
    ['bErr', 'bNameErr', 'bPhoneErr'].forEach(id => { $(id).textContent = ''; });
    $('bName').classList.remove('bad'); $('bPhone').classList.remove('bad');
    $('bClient').innerHTML = b && b.client ? clientLine(b.client) + ' <button type="button" class="b" id="bOpenClient" style="min-height:32px;margin-left:6px">Карточка клиента</button>' : '';
    if (b && b.client) $('bOpenClient').onclick = () => { $('bDlg').close(); openClient(b.phone, () => S.tab === 'day' ? loadDay() : null); };
    await loadTimes(b ? b.start : null);
    $('bDlg').showModal();
  }
  const chosenServices = () => [...$('bServices').querySelectorAll('input:checked')].map(i => i.value);
  async function loadTimes(keep) {
    const ids = chosenServices();
    const prev = keep != null ? String(keep) : $('bTime').value;
    if (!ids.length) { $('bTime').innerHTML = '<option value="">Сначала выберите услуги</option>'; return; }
    if (!Validate.isDate($('bDate').value)) { $('bTime').innerHTML = '<option value="">Выберите дату</option>'; return; }
    let r;
    try { r = await api('/api/admin/slots?date=' + $('bDate').value + '&services=' + ids.join(',') + '&radius=' + $('bRadius').value + (editing ? '&exclude=' + editing.id : '')); }
    catch (e) { $('bTime').innerHTML = '<option value="">' + esc(e.message) + '</option>'; return; }
    const inHours = m => r.hours && m >= r.hours.open && m + r.dur <= r.hours.close;
    $('bTime').innerHTML = r.starts.length ? r.starts.map(m => '<option value="' + m + '">' + hm(m) + (inHours(m) ? '' : ' (вне графика)') + '</option>').join('') : '<option value="">Нет свободного времени</option>';
    // По умолчанию — ближайшее время в рабочие часы, не в прошлом
    const upcoming = m => $('bDate').value !== r.today || m >= r.nowMin;
    const firstIn = r.starts.find(m => inHours(m) && upcoming(m)) ?? r.starts.find(upcoming);
    if (r.starts.map(String).includes(prev)) $('bTime').value = prev;
    else if (firstIn != null) $('bTime').value = String(firstIn);
    if (!/^Сняли/.test($('bErr').textContent)) $('bErr').textContent = '';
  }
  // Несовместимые услуги: отметили одну — снимаем вторую и объясняем почему
  async function dropConflicts(container, changed, note) {
    const c = await cfg();
    const svc = id => c.services.find(s => s.id === id);
    const a = svc(changed.value);
    if (!changed.checked || !a) return;
    const removed = [];
    container.querySelectorAll('input:checked').forEach(inp => {
      const b = svc(inp.value);
      if (inp !== changed && b && ((a.excludes || []).includes(b.id) || (b.excludes || []).includes(a.id))) { inp.checked = false; removed.push(b.title); }
    });
    if (removed.length) note('Сняли «' + removed.join('», «') + '» — вместе с «' + a.title + '» не выбирается');
  }
  $('bServices').addEventListener('change', async e => { await dropConflicts($('bServices'), e.target, t => { $('bErr').textContent = t; }); loadTimes(); });
  $('bRadius').addEventListener('change', () => loadTimes());
  $('bDate').addEventListener('change', () => loadTimes());
  $('bCancel').addEventListener('click', () => $('bDlg').close());
  // Карточка клиента одной строкой: имена, визиты, неявки
  function clientLine(c) {
    return 'Клиент: ' + esc(c.names.join(' / ')) + ' — записей ' + c.total + ', приезжал ' + c.arrived + ', не приехал ' + c.noshow +
      (c.names.length > 1 ? ' <span style="color:var(--err)">· на номере разные имена</span>' : '') +
      (c.note ? '<br>📝 ' + esc(c.note) : '');
  }
  // Ввели номер, который уже есть в базе, — подсказываем, кто это, и предлагаем подставить имя
  $('bPhone').addEventListener('change', async () => {
    const p = Validate.parsePhone($('bPhone').value);
    if (!p.ok) { $('bClient').innerHTML = ''; return; }
    let c; try { c = await api('/api/admin/client?phone=' + encodeURIComponent(p.value)); } catch (e) { return; }
    if (!c.total) { $('bClient').textContent = 'Новый клиент — с этого номера ещё не записывались.'; return; }
    $('bClient').innerHTML = clientLine(c) + (Validate.searchKey($('bName').value.trim()) !== Validate.searchKey(c.names[0])
      ? ' <button type="button" class="b" id="bUseName" style="min-height:32px;margin-left:6px">Подставить «' + esc(c.names[0]) + '»</button>' : '');
    const btn = $('bUseName'); if (btn) btn.onclick = () => { $('bName').value = c.names[0]; btn.remove(); };
  });
  $('bPhone').addEventListener('input', e => { const v = e.target.value; if (v.length >= (e.target.dataset.prev || '').length) e.target.value = Validate.maskPhone(v); e.target.dataset.prev = e.target.value; $('bPhoneErr').textContent = ''; e.target.classList.remove('bad'); });
  $('bName').addEventListener('input', e => { $('bNameErr').textContent = ''; e.target.classList.remove('bad'); });
  $('bForm').addEventListener('submit', async e => {
    e.preventDefault();
    // У клиента без записи имя и телефон — по желанию
    const walk = editing && editing.source === 'walkin';
    const optional = (v, parse) => walk && !v.trim() ? { ok: true, value: '' } : parse(v);
    const name = optional($('bName').value, Validate.parseName), phone = optional($('bPhone').value, Validate.parsePhone);
    $('bNameErr').textContent = name.ok ? '' : name.error; $('bName').classList.toggle('bad', !name.ok);
    $('bPhoneErr').textContent = phone.ok ? '' : phone.error; $('bPhone').classList.toggle('bad', !phone.ok);
    if (!chosenServices().length) { $('bErr').textContent = 'Отметьте хотя бы одну услугу'; return; }
    if ($('bTime').value === '') { $('bErr').textContent = 'Нет свободного времени — выберите другую дату'; return; }
    if (!name.ok || !phone.ok) return;
    const body = { date: $('bDate').value, start: Number($('bTime').value), services: chosenServices(), radius: Number($('bRadius').value), name: name.value, phone: phone.value };
    $('bSave').disabled = true;
    try {
      if (editing) await api('/api/admin/bookings/' + editing.id, { method: 'PATCH', body });
      else await api('/api/admin/bookings', { method: 'POST', body });
      $('bDlg').close();
      toast(editing ? 'Запись изменена' + (editing.telegram && (editing.date !== body.date || editing.start !== body.start) ? ', клиенту ушло уведомление' : '') : 'Запись добавлена');
      S.day = body.date; if (S.tab === 'day') loadDay(); else openTab('day');
    } catch (err) {
      if (err.field === 'name') { $('bNameErr').textContent = err.message; $('bName').classList.add('bad'); }
      else if (err.field === 'phone') { $('bPhoneErr').textContent = err.message; $('bPhone').classList.add('bad'); }
      else { $('bErr').textContent = err.message; if (err.status === 409) loadTimes(); }
    } finally { $('bSave').disabled = false; }
  });
  $('addBooking').addEventListener('click', () => openBooking(null));

  // ---------- Окно блокировки ----------
  $('addBlock').addEventListener('click', async () => {
    const d = S.dayData; if (!d) return;
    const opts = []; for (let m = 0; m <= 1440; m += d.slotStep) opts.push(m);
    const from = d.hours ? d.hours.open : 0, to = d.hours ? d.hours.close : 1440;
    $('kFrom').innerHTML = opts.slice(0, -1).map(m => '<option value="' + m + '">' + hm(m) + '</option>').join('');
    $('kTo').innerHTML = opts.slice(1).map(m => '<option value="' + m + '">' + hm(m) + '</option>').join('');
    $('kFrom').value = String(Math.max(from, 13 * 60 < to ? 13 * 60 : from)); $('kTo').value = String(Math.min(to, Number($('kFrom').value) + 60));
    $('kPosts').innerHTML = Array.from({ length: d.posts }, (_, i) => '<option value="' + (i + 1) + '">' + (i + 1 === d.posts ? 'все (' + d.posts + ')' : i + 1) + '</option>').join('');
    $('kPosts').value = String(d.posts); $('kReason').value = ''; $('kErr').textContent = '';
    kForce = false; $('kSubmit').textContent = 'Закрыть время';
    $('kDlg').showModal();
  });
  $('kCancel').addEventListener('click', () => $('kDlg').close());
  // Если в это время есть записи, сервер сначала предупредит; второй клик — «Всё равно закрыть»
  let kForce = false;
  ['kFrom', 'kTo', 'kPosts'].forEach(id => $(id).addEventListener('change', () => { kForce = false; $('kSubmit').textContent = 'Закрыть время'; $('kErr').textContent = ''; }));
  $('kForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (Number($('kTo').value) <= Number($('kFrom').value)) { $('kErr').textContent = 'Время «до» должно быть позже «с»'; return; }
    try {
      const r = await api('/api/admin/blocks', { method: 'POST', body: { date: S.day, start: Number($('kFrom').value), end: Number($('kTo').value), posts: Number($('kPosts').value), reason: $('kReason').value, force: kForce } });
      $('kDlg').close();
      toast(r.conflicts ? 'Время закрыто. Записей без поста: ' + r.conflicts + ' — позвоните клиентам и перенесите их.' : 'Время закрыто');
      loadDay();
    } catch (err) {
      $('kErr').textContent = err.message;
      if (err.field === 'conflict') { kForce = true; $('kSubmit').textContent = 'Всё равно закрыть'; }
    }
  });

  // ---------- Отчёты ----------
  const today = () => (S.dayData && S.dayData.today) || (PUB && PUB.today) || S.day;
  function setPeriod(p) {
    const t = today(), d = dateParts(t);
    let from = t, to = t;
    if (p === '7') from = addDays(t, -6);
    if (p === '30') from = addDays(t, -29);
    if (p === 'month') from = d.y + '-' + U.pad(d.m) + '-01';
    if (p === 'prev') {
      const first = d.y + '-' + U.pad(d.m) + '-01';
      to = addDays(first, -1);
      const pd = dateParts(to); from = pd.y + '-' + U.pad(pd.m) + '-01';
    }
    $('rFrom').value = from; $('rTo').value = to;
    document.querySelectorAll('#rPeriods .chip').forEach(c => c.classList.toggle('on', c.dataset.p === p));
  }
  $('rPeriods').addEventListener('click', e => { const c = e.target.closest('[data-p]'); if (!c) return; setPeriod(c.dataset.p); loadReport(); });
  ['rFrom', 'rTo'].forEach(id => $(id).addEventListener('change', () => {
    document.querySelectorAll('#rPeriods .chip').forEach(c => c.classList.remove('on')); loadReport();
  }));
  const delta = (now, prev, invert) => {
    if (!prev) return '';
    const p = Math.round((now - prev) / prev * 100);
    if (!p) return '<span class="d">0%</span>';
    const good = invert ? p < 0 : p > 0;
    return '<span class="d ' + (good ? 'up' : 'down') + '">' + (p > 0 ? '+' : '') + p + '%</span>';
  };
  const hbar = (label, value, max, text) => '<div class="hb"><span>' + label + '</span><span class="bar"><i style="width:' + (max ? Math.round(value / max * 100) : 0) + '%"></i></span><span class="v">' + text + '</span></div>';
  async function loadReport() {
    if (!$('rFrom').value) setPeriod('30');
    let r; try { r = await api('/api/admin/report?from=' + $('rFrom').value + '&to=' + $('rTo').value); } catch (e) { toast(e.message); return; }
    const t = r.totals, p = r.previous;
    $('rSample').hidden = !r.hasSamples;
    $('rCompare').textContent = 'Сравнение с периодом ' + niceDate(p.from) + ' — ' + niceDate(p.to);
    $('rKpis').innerHTML =
      '<div class="kpi"><span>Выручка</span><b>' + rub(t.revenue) + delta(t.revenue, p.revenue) + '</b></div>' +
      '<div class="kpi"><span>Записей</span><b>' + t.bookings + delta(t.bookings, p.bookings) + '</b></div>' +
      '<div class="kpi"><span>Средний чек</span><b>' + rub(t.avgCheck) + delta(t.avgCheck, p.avgCheck) + '</b></div>' +
      '<div class="kpi"><span>Не приехали</span><b>' + t.noshowRate + '%' + delta(t.noshowRate, p.noshowRate, true) + '</b><span>' + t.noshow + ' из ' + (t.arrived + t.noshow) + '</span></div>' +
      '<div class="kpi"><span>Отменили</span><b>' + t.cancelled + delta(t.cancelled, p.cancelled, true) + '</b></div>' +
      '<div class="kpi"><span>Средняя оценка</span><b>' + (t.avgRating ? t.avgRating + ' ★' : '—') + '</b><span>' + (t.ratings ? 'оценок: ' + t.ratings : 'оценок пока нет') + '</span></div>';
    const maxDay = Math.max(1, ...r.byDay.map(d => d.revenue));
    $('rDays').innerHTML = r.byDay.map(d => '<i class="' + (d.revenue ? '' : 'z') + '" style="height:' + Math.max(2, Math.round(d.revenue / maxDay * 100)) + '%" title="' + niceDate(d.date) + ': ' + rub(d.revenue) + ', записей ' + d.bookings + '"></i>').join('');
    const n = r.byDay.length, ticks = Math.min(window.innerWidth < 500 ? 3 : 5, n);
    $('rDayTicks').innerHTML = Array.from({ length: ticks }, (_, i) => '<span>' + niceDate(r.byDay[Math.round(i * (n - 1) / Math.max(1, ticks - 1))].date) + '</span>').join('');
    const maxRev = Math.max(1, ...r.services.map(s => s.revenue));
    $('rServices').innerHTML = r.services.length ? r.services.map(s => hbar(esc(s.title), s.revenue, maxRev, rub(s.revenue) + ' · ' + s.count + ' шт.')).join('') : '<p class="mute">Нет данных</p>';
    const src = [['Сайт', r.sources.online], ['Telegram', r.sources.telegram], ['По телефону', r.sources.phone], ['Без записи', r.sources.walkin || 0]];
    const totalSrc = src.reduce((a, x) => a + x[1], 0);
    $('rSources').innerHTML = src.map(([l, v]) => hbar(l, v, totalSrc, v + (totalSrc ? ' · ' + Math.round(v / totalSrc * 100) + '%' : ''))).join('');
    $('rClients').innerHTML = hbar('Новые', t.newClients, t.clients, String(t.newClients)) + hbar('Постоянные', t.returningClients, t.clients, String(t.returningClients));
    const order = [1, 2, 3, 4, 5, 6, 0], maxW = Math.max(1, ...r.weekday);
    $('rWeek').innerHTML = order.map(dw => '<div title="' + U.DOW_LONG[dw] + ': ' + r.weekday[dw] + '"><i style="height:' + Math.round(r.weekday[dw] / maxW * 100) + '%"></i><span>' + U.DOW[dw] + '</span></div>').join('');
    let h0 = r.hours.findIndex(x => x > 0), h1 = 23 - [...r.hours].reverse().findIndex(x => x > 0);
    if (h0 < 0) { h0 = 9; h1 = 20; }
    const maxH = Math.max(1, ...r.hours);
    $('rHours').innerHTML = r.hours.slice(h0, h1 + 1).map((v, i) => '<div title="' + U.pad(h0 + i) + ':00 — ' + v + '"><i style="height:' + Math.round(v / maxH * 100) + '%"></i><span>' + ((h0 + i) % 2 ? '' : h0 + i) + '</span></div>').join('');
    $('rFeedback').innerHTML = r.feedback.length ? r.feedback.map(f => '<div class="fb"><b>' + f.rating + '★</b> ' + esc(f.name) + ', ' + niceDate(f.date) + '<br><span class="mute">«' + esc(f.text) + '»</span></div>').join('') : '<p class="mute" style="margin:0">Замечаний нет — или клиенты пока не оставляли отзывов.</p>';
  }

  // ---------- Тестовые записи ----------
  $('sampleAdd').addEventListener('click', async () => {
    $('sampleErr').textContent = ''; $('sampleOk').textContent = ''; $('sampleAdd').disabled = true;
    try { const r = await api('/api/admin/samples', { method: 'POST', body: {} }); $('sampleOk').textContent = 'Добавлено записей: ' + r.added + '. Загляните в «День», «Неделю» и «Отчёты».'; }
    catch (e) { $('sampleErr').textContent = e.message; }
    $('sampleAdd').disabled = false; loadSettings();
  });
  $('sampleDel').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = 'Точно удалить все тестовые?'; return; }
    btn.dataset.confirm = ''; btn.textContent = 'Удалить тестовые записи';
    $('sampleErr').textContent = ''; $('sampleOk').textContent = '';
    try { const r = await api('/api/admin/samples', { method: 'DELETE' }); $('sampleOk').textContent = 'Удалено тестовых записей: ' + r.removed + '. Настоящие записи остались.'; }
    catch (err) { $('sampleErr').textContent = err.message; }
    loadSettings();
  });

  // ---------- Настройки ----------
  const HOURS_DOW = [1, 2, 3, 4, 5, 6, 0];
  function timeOptions(step, sel, from, to) { let s = ''; for (let m = from; m <= to; m += step) s += '<option' + (hm(m) === sel ? ' selected' : '') + '>' + hm(m) + '</option>'; return s; }
  async function loadSettings() {
    let c; try { c = cfgCache = await api('/api/admin/settings'); } catch (e) { return; }
    S.settings = c;
    const b = c.business, s = c.schedule;
    $('sName').value = b.name; $('sPhone').value = Validate.formatPhone(b.phone); $('sAddr').value = b.address; $('sTag').value = b.tagline;
    $('sOper').value = b.operator; $('sMap').value = b.mapUrl; $('sYa').value = b.reviewLinks.yandex; $('sGis').value = b.reviewLinks.gis;
    $('sPosts').value = s.posts; $('sStep').value = String(s.slotStep); $('sDays').value = s.daysAhead; $('sLead').value = s.minLeadMin;
    $('sRadii').value = c.radii.join(', ');
    renderHours(s.hours, s.slotStep);
    renderServices(c);
    const t = c.telegram;
    $('tgInfo').innerHTML = !t ? 'Бот не подключён. Добавьте BOT_TOKEN в файл .env и перезапустите сервер.'
      : (t.username ? 'Бот <a href="https://t.me/' + esc(t.username) + '" target="_blank" rel="noopener">@' + esc(t.username) + '</a>' : 'Бот') +
        ' · связь с Telegram: ' + (t.online ? '<span style="color:var(--ok)">есть</span>' : '<span style="color:var(--err)">нет</span>') +
        ' · администраторов в боте: ' + t.admins + (t.queued ? ' · ждут отправки: ' + t.queued : '') +
        '<br>Чтобы получать уведомления, напишите боту: <code>/admin ваш_пароль</code>';
    const today = PUB ? PUB.today : S.day;
    if (!$('eFrom').value) { $('eFrom').value = addDays(today, -30); $('eTo').value = today; }
    updateExport();
    $('pwForm').hidden = !!c.demo;
    $('sampleCard').hidden = !!c.demo;
    $('sampleInfo').textContent = c.samples
      ? 'Сейчас в базе тестовых записей: ' + c.samples + '. Перед реальной работой удалите их — иначе они займут время, на которое могли бы записаться клиенты.'
      : 'Добавляют историю за два месяца и записи на неделю вперёд — чтобы расписание и отчёты не были пустыми на показе. Ваши настоящие записи не трогаются.';
    $('sampleAdd').disabled = c.samples > 0; $('sampleDel').disabled = !c.samples;
    if (c.demo) $('bizOk').textContent = 'В демо-версии настройки только для просмотра';
    loadPhotos();
  }
  function renderHours(hours, step) {
    $('sHours').innerHTML = '<span class="mute small">День</span><span class="mute small">Открытие</span><span class="mute small">Закрытие</span><span class="mute small"></span>' +
      HOURS_DOW.map(dow => {
        const h = hours[dow];
        return '<span><span class="dl">' + DOW_LONG[dow] + '</span><span class="ds" title="' + DOW_LONG[dow] + '">' + DOW[dow] + '</span></span>' +
          '<select class="field" data-h="open" data-dow="' + dow + '"' + (h.off ? ' disabled' : '') + '>' + timeOptions(step, h.open, 0, 1440 - step) + '</select>' +
          '<select class="field" data-h="close" data-dow="' + dow + '"' + (h.off ? ' disabled' : '') + '>' + timeOptions(step, h.close, step, 1440) + '</select>' +
          '<label><input type="checkbox" data-h="off" data-dow="' + dow + '"' + (h.off ? ' checked' : '') + ' aria-label="' + DOW_LONG[dow] + ' — выходной"><span class="dl">выходной</span><span class="ds">вых.</span></label>';
      }).join('');
  }
  $('sHours').addEventListener('change', e => {
    if (e.target.dataset.h === 'off') $('sHours').querySelectorAll('select[data-dow="' + e.target.dataset.dow + '"]').forEach(s => { s.disabled = e.target.checked; });
  });
  $('sStep').addEventListener('change', () => renderHours(readHours(), Number($('sStep').value)));
  function readHours() {
    const out = [];
    for (let dow = 0; dow < 7; dow++) {
      const g = k => $('sHours').querySelector('[data-h="' + k + '"][data-dow="' + dow + '"]');
      out[dow] = { open: g('open').value, close: g('close').value, off: g('off').checked };
    }
    return out;
  }
  $('bizForm').addEventListener('submit', async e => {
    e.preventDefault(); $('bizErr').textContent = ''; $('bizOk').textContent = '';
    const phone = Validate.parsePhone($('sPhone').value);
    if (!phone.ok) { $('bizErr').textContent = 'Телефон: ' + phone.error.toLowerCase(); return; }
    const radii = $('sRadii').value.split(/[,\s]+/).filter(Boolean).map(x => Number(x.replace(/^R/i, '')));
    if (radii.some(r => !Validate.isInt(r, 10, 30))) { $('bizErr').textContent = 'Радиусы: числа от 10 до 30 через запятую'; return; }
    const body = {
      business: { name: $('sName').value, phone: phone.value, address: $('sAddr').value, tagline: $('sTag').value, operator: $('sOper').value,
        mapUrl: $('sMap').value, reviewLinks: { yandex: $('sYa').value, gis: $('sGis').value } },
      schedule: { timezone: S.settings.schedule.timezone, posts: Number($('sPosts').value), slotStep: Number($('sStep').value),
        daysAhead: Number($('sDays').value), minLeadMin: Number($('sLead').value), hours: readHours() },
      radii
    };
    try { await api('/api/admin/settings', { method: 'PUT', body }); $('bizOk').textContent = 'Сохранено'; cfgCache = null; loadSettings(); }
    catch (err) { $('bizErr').textContent = err.message; }
  });

  function serviceForm(s, radii) {
    const others = ((S.settings && S.settings.services) || []).filter(o => o.id !== s.id);
    return '<form class="svc" data-id="' + esc(s.id || '') + '">' +
      '<div class="row"><div><label class="l">Название</label><input class="field" name="title" maxlength="60" value="' + esc(s.title || '') + '"></div>' +
      '<div><label class="l">Длительность, мин</label><input class="field" name="duration" type="number" min="5" max="480" value="' + (s.duration || 30) + '"></div></div>' +
      '<label class="l">Пояснение для клиента</label><input class="field" name="note" maxlength="120" value="' + esc(s.note || '') + '">' +
      '<div class="prices">' + radii.map(r => '<label>R' + r + '<input class="field" name="p' + r + '" type="number" min="0" step="50" value="' + (s.prices && s.prices[r] != null ? s.prices[r] : '') + '"></label>').join('') + '</div>' +
      (others.length ? '<label class="l">Нельзя заказать вместе с</label><div class="checks">' + others.map(o =>
        '<label><input type="checkbox" name="ex" value="' + esc(o.id) + '"' + ((s.excludes || []).includes(o.id) || (o.excludes || []).includes(s.id) ? ' checked' : '') + '>' + esc(o.title) + '</label>').join('') + '</div>' : '') +
      '<label style="display:flex;gap:8px;align-items:center;margin-top:10px"><input type="checkbox" name="active"' + (s.active !== false ? ' checked' : '') + '> показывать клиентам</label>' +
      '<p class="err"></p><p class="okmsg"></p>' +
      '<div style="display:flex;gap:8px;margin-top:8px"><button class="b pri" type="submit">Сохранить</button>' +
      (s.id ? '<button class="b ghost" type="button" data-del="1">Удалить</button>' : '<button class="b ghost" type="button" data-del="1">Отмена</button>') + '</div></form>';
  }
  function renderServices(c) { $('services').innerHTML = c.services.map(s => serviceForm(s, c.radii)).join(''); }
  $('addService').addEventListener('click', () => {
    if (!S.settings) return;
    $('services').insertAdjacentHTML('beforeend', serviceForm({ active: true }, S.settings.radii));
    $('services').lastElementChild.querySelector('[name=title]').focus();
  });
  $('services').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target, id = f.dataset.id;
    const prices = {}; S.settings.radii.forEach(r => { const v = f.elements['p' + r].value.trim(); if (v !== '') prices[r] = Number(v); });
    const excludes = [...f.querySelectorAll('input[name=ex]:checked')].map(i => i.value);
    const body = { title: f.elements.title.value, note: f.elements.note.value, duration: Number(f.elements.duration.value), prices, active: f.elements.active.checked, excludes,
      sort: id ? (S.settings.services.find(s => s.id === id) || {}).sort : undefined };
    f.querySelector('.err').textContent = ''; f.querySelector('.okmsg').textContent = '';
    try {
      const s = id ? await api('/api/admin/services/' + encodeURIComponent(id), { method: 'PUT', body }) : await api('/api/admin/services', { method: 'POST', body });
      f.dataset.id = s.id; f.querySelector('.okmsg').textContent = 'Сохранено'; cfgCache = null;
      const r = await api('/api/admin/settings'); S.settings = cfgCache = r;
    } catch (err) { f.querySelector('.err').textContent = err.message; }
  });
  $('services').addEventListener('click', async e => {
    const btn = e.target.closest('[data-del]'); if (!btn) return;
    const f = btn.closest('form');
    if (!f.dataset.id) { f.remove(); return; }
    if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = 'Точно удалить?'; return; }
    try { await api('/api/admin/services/' + encodeURIComponent(f.dataset.id), { method: 'DELETE' }); f.remove(); cfgCache = null; toast('Услуга удалена. Старые записи с ней сохранились.'); }
    catch (err) { f.querySelector('.err').textContent = err.message; }
  });



  // ---------- Карточка клиента ----------
  let cPhone = null, cAfter = null;
  async function openClient(phone, after) {
    let c; try { c = await api('/api/admin/client?phone=' + encodeURIComponent(phone)); } catch (e) { toast(e.message); return; }
    cPhone = c.phone; cAfter = after || null;
    $('cStats').textContent = 'Записей: ' + c.total + ' · приезжал: ' + c.arrived + ' · не приехал: ' + c.noshow + ' · оплачено услуг на ' + rub(c.spent) +
      (c.names.length > 1 ? ' · записывался как: ' + c.names.join(', ') : '');
    $('cName').value = c.names[0] || ''; $('cPhone').value = Validate.formatPhone(c.phone); $('cNote').value = c.note || '';
    ['cErr', 'cOk', 'cNameErr', 'cPhoneErr'].forEach(id => { $(id).textContent = ''; });
    $('cName').classList.remove('bad'); $('cPhone').classList.remove('bad');
    $('cDel').dataset.confirm = ''; $('cDel').textContent = 'Удалить данные клиента';
    $('cDlg').showModal();
  }
  $('cPhone').addEventListener('input', e => { const v = e.target.value; if (v.length >= (e.target.dataset.prev || '').length) e.target.value = Validate.maskPhone(v); e.target.dataset.prev = e.target.value; $('cPhoneErr').textContent = ''; e.target.classList.remove('bad'); });
  $('cName').addEventListener('input', e => { $('cNameErr').textContent = ''; e.target.classList.remove('bad'); });
  const closeClient = () => { $('cDlg').close(); if (cAfter) cAfter(); };
  $('cCancel').addEventListener('click', () => $('cDlg').close());
  $('cForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = Validate.parseName($('cName').value), phone = Validate.parsePhone($('cPhone').value);
    $('cNameErr').textContent = name.ok ? '' : name.error; $('cName').classList.toggle('bad', !name.ok);
    $('cPhoneErr').textContent = phone.ok ? '' : phone.error; $('cPhone').classList.toggle('bad', !phone.ok);
    if (!name.ok || !phone.ok) return;
    $('cSave').disabled = true;
    try {
      const c = await api('/api/admin/client?phone=' + encodeURIComponent(cPhone), { method: 'PATCH', body: { name: name.value, phone: phone.value, note: $('cNote').value } });
      toast(c.phone !== cPhone ? 'Сохранено, записи перенесены на новый номер' : 'Клиент сохранён');
      if (c.phone !== cPhone && S.tab === 'search') $('q').value = Validate.formatPhone(c.phone);
      closeClient();
    } catch (err) {
      if (err.field === 'name') { $('cNameErr').textContent = err.message; $('cName').classList.add('bad'); }
      else if (err.field === 'newPhone') { $('cPhoneErr').textContent = err.message; $('cPhone').classList.add('bad'); }
      else $('cErr').textContent = err.message;
    } finally { $('cSave').disabled = false; }
  });
  $('cDel').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = 'Точно удалить имя и телефон из всех записей?'; return; }
    try {
      const r = await api('/api/admin/client?phone=' + encodeURIComponent(cPhone), { method: 'DELETE' });
      toast('Данные клиента удалены из записей: ' + r.removed);
      if (S.tab === 'search') $('q').value = '';
      closeClient();
    } catch (err) { $('cErr').textContent = err.message; btn.dataset.confirm = ''; btn.textContent = 'Удалить данные клиента'; }
  });

  // ---------- Живая очередь: клиент без записи ----------
  let wPick = null, wNow = 0;
  const wChosen = () => [...$('wServices').querySelectorAll('input:checked')].map(i => i.value);
  const waitText = min => min < 60 ? min + ' мин' : Math.floor(min / 60) + ' ч' + (min % 60 ? ' ' + min % 60 + ' мин' : '');
  $('addWalkin').addEventListener('click', async () => {
    const c = await cfg();
    $('wServices').innerHTML = c.services.filter(s => s.active).map(s => '<label><input type="checkbox" value="' + esc(s.id) + '">' + esc(s.title) + '</label>').join('');
    $('wRadius').innerHTML = c.radii.map(r => '<option value="' + r + '">R' + r + '</option>').join('');
    $('wRadius').value = c.radii.includes(16) ? 16 : c.radii[0];
    $('wName').value = ''; $('wPhone').value = '';
    ['wErr', 'wNameErr', 'wPhoneErr'].forEach(id => { $(id).textContent = ''; });
    $('wName').classList.remove('bad'); $('wPhone').classList.remove('bad');
    await loadWalkin();
    $('wDlg').showModal();
  });
  async function loadWalkin() {
    const ids = wChosen();
    wPick = null; $('wSave').disabled = true; $('wSave').textContent = 'Поставить';
    if (!ids.length) { $('wSlots').innerHTML = '<span class="mute small">Сначала выберите услуги</span>'; return; }
    let r;
    try { r = await api('/api/admin/walkin?services=' + ids.join(',') + '&radius=' + $('wRadius').value); }
    catch (e) { $('wSlots').innerHTML = '<span class="mute small" style="color:var(--err)">' + esc(e.message) + '</span>'; return; }
    if (!r.starts.length) { $('wSlots').innerHTML = '<span class="mute small" style="color:var(--err)">' + esc(r.reason) + '</span>'; return; }
    wNow = r.nowMin;
    const label = m => m <= r.nowMin ? 'Сейчас · ' + hm(m) : hm(m) + ' · начало через ' + waitText(m - r.nowMin);
    $('wSlots').innerHTML = r.starts.map(m => '<button type="button" class="chip" data-m="' + m + '">' + label(m) + '</button>').join('') +
      '<span class="mute small" style="width:100%">Займёт ' + r.dur + ' мин · ' + rub(r.total) + '</span>';
    pickWalkin(r.starts[0]);
  }
  function pickWalkin(m) {
    wPick = m;
    $('wSlots').querySelectorAll('[data-m]').forEach(b => b.classList.toggle('on', Number(b.dataset.m) === m));
    $('wSave').disabled = false;
    $('wSave').textContent = m <= wNow ? 'Поставить сейчас' : 'Поставить на ' + hm(m);
  }
  $('wSlots').addEventListener('click', e => { const b = e.target.closest('[data-m]'); if (b) pickWalkin(Number(b.dataset.m)); });
  $('wServices').addEventListener('change', async e => { $('wErr').textContent = ''; await dropConflicts($('wServices'), e.target, t => { $('wErr').textContent = t; }); loadWalkin(); });
  $('wRadius').addEventListener('change', () => loadWalkin());
  $('wCancel').addEventListener('click', () => $('wDlg').close());
  $('wPhone').addEventListener('input', e => { const v = e.target.value; if (v.length >= (e.target.dataset.prev || '').length) e.target.value = Validate.maskPhone(v); e.target.dataset.prev = e.target.value; $('wPhoneErr').textContent = ''; e.target.classList.remove('bad'); });
  $('wName').addEventListener('input', e => { $('wNameErr').textContent = ''; e.target.classList.remove('bad'); });
  $('wForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (wPick == null) return;
    const nameV = $('wName').value.trim(), phoneV = $('wPhone').value.trim();
    const name = nameV ? Validate.parseName(nameV) : { ok: true, value: '' };
    const phone = phoneV ? Validate.parsePhone(phoneV) : { ok: true, value: '' };
    $('wNameErr').textContent = name.ok ? '' : name.error; $('wName').classList.toggle('bad', !name.ok);
    $('wPhoneErr').textContent = phone.ok ? '' : phone.error; $('wPhone').classList.toggle('bad', !phone.ok);
    if (!name.ok || !phone.ok) return;
    $('wSave').disabled = true;
    try {
      const b = await api('/api/admin/walkin', { method: 'POST', body: { services: wChosen(), radius: Number($('wRadius').value), name: name.value, phone: phone.value, start: wPick } });
      $('wDlg').close();
      toast('Клиент поставлен на ' + hm(b.start) + (b.status === 'arrived' ? ' и отмечен «приехал»' : ''));
      S.day = b.date; if (S.tab === 'day') loadDay(); else openTab('day');
    } catch (err) {
      if (err.field === 'name') { $('wNameErr').textContent = err.message; $('wName').classList.add('bad'); }
      else if (err.field === 'phone') { $('wPhoneErr').textContent = err.message; $('wPhone').classList.add('bad'); }
      else { $('wErr').textContent = err.message; if (err.status === 409) loadWalkin(); }
      $('wSave').disabled = false;
    }
  });

  // ---------- Фото шиномонтажа ----------
  let photos = null;
  async function loadPhotos() {
    try { photos = await api('/api/admin/photos'); } catch (e) { return; }
    const list = photos.photos, n = list.length;
    $('phList').innerHTML = list.map((p, i) => '<div class="ph" data-id="' + esc(p.id) + '"><img src="' + esc(p.url) + '" alt="Фото ' + (i + 1) + '" loading="lazy">' +
      '<small>' + (i === 0 ? 'Первое на странице · ' : '') + Math.max(1, Math.round(p.size / 1024)) + ' КБ</small>' +
      (photos.demo ? '' : '<div class="pa"><button type="button" class="b" data-mv="-1"' + (i ? '' : ' disabled') + ' aria-label="Переместить левее" title="Левее">←</button>' +
        '<button type="button" class="b" data-mv="1"' + (i < n - 1 ? '' : ' disabled') + ' aria-label="Переместить правее" title="Правее">→</button>' +
        '<button type="button" class="b ghost" data-del="1">Удалить</button></div>') + '</div>').join('');
    const full = n >= photos.max;
    $('phAddLbl').classList.toggle('dis', full || photos.demo);
    $('phInfo').textContent = photos.demo ? 'В демо-версии фото не загружаются.'
      : 'Показываются клиентам на странице записи, до ' + photos.max + ' штук' + (n ? ' (загружено ' + n + ')' : '') + '. Лучше всего — фасад с вывеской, въезд и рабочий пост. ' +
        'Перед загрузкой фото уменьшаются, а данные о месте съёмки из них удаляются.' +
        (photos.folder.length ? ' Ещё ' + photos.folder.length + ' фото лежат в папке public/img — они идут после загруженных.' : '') +
        (full ? ' Достигнут предел — удалите лишнее, чтобы добавить новое.' : '');
  }
  // Уменьшаем фото в браузере: быстрее грузится у клиентов, а пересохранение убирает из файла GPS-координаты и модель телефона
  async function shrink(file) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) {
      try { bmp = await createImageBitmap(file); }
      catch (e2) {
        throw new Error(/hei[cf]/i.test(file.type + file.name)
          ? 'формат HEIC (iPhone) этот браузер не открывает. Загрузите фото прямо с iPhone или сохраните его как JPG'
          : 'не удалось открыть — нужно фото JPG, PNG или WEBP');
      }
    }
    const max = 1600, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    if (bmp.close) bmp.close();
    const blob = await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.85));
    if (!blob) throw new Error('не удалось обработать фото');
    return blob;
  }
  $('phFile').addEventListener('change', async e => {
    const files = [...e.target.files]; e.target.value = '';
    $('phErr').textContent = ''; $('phOk').textContent = '';
    if (!files.length) return;
    $('phAddLbl').classList.add('dis');
    let ok = 0;
    for (const f of files) {
      $('phOk').textContent = 'Загружаю ' + (ok + 1) + ' из ' + files.length + '…';
      try {
        const blob = await shrink(f);
        await api('/api/admin/photos', { method: 'POST', body: blob, headers: { 'Content-Type': blob.type } });
        ok++;
      } catch (err) {
        $('phErr').textContent = (files.length > 1 ? f.name + ': ' : '') + err.message;
        if (err.status === 409 || err.status === 403) break;
      }
    }
    $('phOk').textContent = ok ? 'Загружено фото: ' + ok + '. Клиенты увидят их на странице записи.' : '';
    loadPhotos();
  });
  $('phList').addEventListener('click', async e => {
    const btn = e.target.closest('button'); if (!btn || !photos) return;
    const id = btn.closest('.ph').dataset.id;
    $('phErr').textContent = ''; $('phOk').textContent = '';
    try {
      if (btn.dataset.del) {
        if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = 'Точно?'; return; }
        await api('/api/admin/photos/' + encodeURIComponent(id), { method: 'DELETE' });
        toast('Фото удалено');
      } else if (btn.dataset.mv) {
        const ids = photos.photos.map(p => p.id), i = ids.indexOf(id), j = i + Number(btn.dataset.mv);
        if (j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await api('/api/admin/photos/order', { method: 'PUT', body: { ids } });
      }
    } catch (err) { $('phErr').textContent = err.message; }
    loadPhotos();
  });

  function updateExport() { $('eLink').href = '/api/admin/export.csv?from=' + $('eFrom').value + '&to=' + $('eTo').value; }
  $('eFrom').addEventListener('change', updateExport); $('eTo').addEventListener('change', updateExport);

  $('pwForm').addEventListener('submit', async e => {
    e.preventDefault(); $('pwErr').textContent = '';
    try { await api('/api/admin/password', { method: 'POST', body: { current: $('pwCur').value, next: $('pwNew').value } }); showLogin('Пароль изменён — войдите с новым паролем'); }
    catch (err) { $('pwErr').textContent = err.message; }
  });

  // ---------- Старт ----------
  let timer = null;
  async function start() {
    $('login').hidden = true; $('app').hidden = false;
    openTab(S.tab);
    if (!timer) timer = setInterval(() => {
      if (document.hidden || $('bDlg').open || $('kDlg').open || $('wDlg').open || $('cDlg').open) return;
      if (S.tab === 'day') loadDay(); else if (S.tab === 'week') loadWeek();
    }, 20000);
  }
  // Открыли из Telegram (кнопка «Админка» в боте) — входим без пароля:
  // сервер проверит подпись Telegram и что этот аккаунт подключён как администратор
  async function telegramLogin() {
    if (!/tgWebAppData/.test(location.hash + location.search)) return false;
    await new Promise(resolve => {
      const s = document.createElement('script');
      s.src = 'https://telegram.org/js/telegram-web-app.js';
      s.onload = s.onerror = resolve;
      setTimeout(resolve, 4000);
      document.head.appendChild(s);
    });
    const tg = window.Telegram && window.Telegram.WebApp;
    if (!tg || !tg.initData) return false;
    U.tgSetup(tg);
    $('logout').hidden = true; // выход внутри Telegram не нужен
    try { await api('/api/admin/tg-login', { method: 'POST', body: { initData: tg.initData } }); return true; }
    catch (e) { showLogin(e.message); return 'failed'; }
  }

  const viaTelegram = await telegramLogin();
  if (viaTelegram === true) start();
  else if (viaTelegram !== 'failed') {
    try { await api('/api/admin/me'); start(); } catch (e) { if (e.status !== 401) showLogin(e.message); }
  }
})();
