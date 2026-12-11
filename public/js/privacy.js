// Подставляем реквизиты из настроек шиномонтажа
U.api('/api/config').then(c => {
  const b = c.business;
  if (c.demo) {
    const note = document.createElement('p');
    note.className = 'blank';
    note.style.padding = '8px 12px';
    note.textContent = 'Это демо-версия: шиномонтаж вымышленный, сервер может находиться за пределами России, все записи удаляются каждую ночь. Не вводите настоящие данные.';
    document.querySelector('h1').after(note);
  }
  const values = { name: b.name, operator: b.operator, address: b.address, phone: b.phonePretty };
  document.querySelectorAll('[data-f]').forEach(el => {
    const v = values[el.dataset.f];
    if (v) el.textContent = v;
    else { el.textContent = 'не указано — владелец заполняет в настройках'; el.className = 'blank'; }
  });
}).catch(() => {});
