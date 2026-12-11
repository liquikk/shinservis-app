// Подставляем реквизиты из настроек шиномонтажа
U.api('/api/config').then(c => {
  const b = c.business;
  const values = { name: b.name, operator: b.operator, address: b.address, phone: b.phonePretty };
  document.querySelectorAll('[data-f]').forEach(el => {
    const v = values[el.dataset.f];
    if (v) el.textContent = v;
    else { el.textContent = 'не указано — владелец заполняет в настройках'; el.className = 'blank'; }
  });
}).catch(() => {});
