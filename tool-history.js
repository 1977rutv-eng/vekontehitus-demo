const tallinnDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Tallinn'});
const tallinnTime = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Tallinn', dateStyle: 'short', timeStyle: 'medium'
});
const reminderDays = 30;

function eventTimestamp(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function eventTime(value) {
  const ms = eventTimestamp(value);
  if (!Number.isFinite(ms)) return 'Дата неизвестна';
  return `<time datetime="${E(value)}">${E(tallinnTime.format(ms))}</time>`;
}

function displayDay(day) {
  return day.split('-').reverse().join('.');
}

function dayDifference(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
}

// Existing cards use free-text categories and names for tools without a service date.
const inspectionToolNames = [
  /лазер|пресс *клещ/u,
  /(?:^|[^\p{L}])(?:lasers?|press *jaws?)(?!\p{L})/u,
  /(?:^|[^\p{L}])(?:(?:rist|joon|pöörd|punkt) *laser(?:id)?|laser(?:id|lood(?:id)?|nivelliir(?:id)?)|pressi? *(?:lõu(?:g|ad)|tangid|pihid|pakid))(?!\p{L})/u
];

function requiresAnnualInspection(tool) {
  return [tool.category, tool.name].some(value => {
    const text = (value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{Dash_Punctuation}]+/gu, ' ');
    return inspectionToolNames.some(pattern => pattern.test(text));
  });
}

function maintenance(t, today) {
  if (!t.service_due) {
    return requiresAnnualInspection(t) ? {kind: 'unset', label: 'Назначьте дату ежегодной проверки'} : null;
  }
  const days = dayDifference(today, t.service_due);
  const date = displayDay(t.service_due);
  if (days < 0) return {kind: 'overdue', label: 'Обслуживание просрочено · ' + date};
  if (days === 0) return {kind: 'today', label: 'Обслуживание сегодня · ' + date};
  if (days <= reminderDays) return {kind: 'soon', label: 'Скоро обслуживание · ' + date};
  return {kind: 'scheduled', label: 'Следующее обслуживание · ' + date};
}

async function allRows(query, current = () => true) {
  const size = 500;
  const results = [];
  const pageStarts = new Set();
  while (current()) {
    const offset = results.length;
    const rows = check(await query().range(offset, offset + size - 1));
    if (!current()) return [];
    // PostgREST may cap a page below the requested size.
    if (!rows.length) return results;
    // A cached or repeated page must not keep issuing requests forever.
    const first = rows[0].id;
    if (first != null) {
      if (pageStarts.has(first)) throw Error('Страница данных повторилась. Обновите список.');
      pageStarts.add(first);
    }
    results.push(...rows);
  }
  return [];
}

const transferHistoryLabels = {
  transfer_requested: 'Передача запрошена',
  transfer_confirmed: 'Получение подтверждено',
  transfer_rejected: 'Передача отклонена',
  transfer_cancelled: 'Передача отменена'
};

function timeline(t, movements, services, transferNotes = new Map()) {
  const requests = new Map(movements.filter(e => e.action === 'transfer_requested' && e.details?.transfer_id)
    .map(e => [e.details.transfer_id, e.details]));
  const events = movements.map(e => {
    const details = e.details && typeof e.details === 'object' ? e.details : {};
    const route = 'to' in details ? details : requests.get(details.transfer_id);
    return {
      date: e.created_at,
      title: transferHistoryLabels[e.action] || 'Запись журнала',
      employee: e.employee_id,
      route,
      note: e.action === 'transfer_requested' ? transferNotes.get(details.transfer_id) : null
    };
  });
  events.push(...services.map(e => ({
    date: e.created_at,
    title: serviceLabels[e.status] || 'Состояние изменено',
    employee: e.employee_id,
    note: e.notes
  })));
  events.push({date: t.created_at, title: 'Карточка создана'});
  return events.sort((a, b) => eventTimestamp(b.date) - eventTimestamp(a.date));
}

async function loadToolHistory(tool, output, current) {
  if (!current()) return;
  output.textContent = 'Загрузка истории…';
  try {
    const order = query => query.eq('tool_id', tool.id).order('created_at', {ascending: false}).order('id', {ascending: false});
    const [movements, services, participants, transfers] = await Promise.allSettled([
      allRows(() => order(db.from('tool_history').select('id,employee_id,action,details,created_at')), current),
      allRows(() => order(db.from('tool_service_events').select('id,employee_id,status,notes,created_at')), current),
      Promise.resolve(db.rpc('get_tool_history_participants', {p_tool_id: tool.id})).then(check),
      allRows(() => order(db.from('transfers').select('id,notes')), current)
    ]);
    if (!current() || !output.isConnected) return;
    const complete = [movements, services, participants, transfers].every(result => result.status === 'fulfilled');
    const names = new Map((participants.value || []).map(e => [e.id, e.name]));
    const name = id => names.get(id) || holderName(id);
    const notes = new Map((transfers.value || []).map(e => [e.id, e.notes]));
    const events = timeline(tool, movements.value || [], services.value || [], notes);
    output.innerHTML = (complete ? '' : '<p class="error">Часть истории недоступна.</p><button class="alt" type="button">Повторить загрузку</button>') +
      '<ol class="timeline">' + events.map(e => `<li><h3>${E(e.title)}</h3>
        <small>${eventTime(e.date)}${e.employee ? ' · ' + E(name(e.employee)) : ''}</small>
        ${e.route ? '<p>' + E(name(e.route.from)) + ' → ' + E(name(e.route.to)) + '</p>' : ''}
        ${e.note ? '<p class="event-note">' + E(e.note) + '</p>' : ''}</li>`).join('') + '</ol>';
    if (!complete) output.querySelector('button').onclick = () => loadToolHistory(tool, output, current);
  } catch {
    if (current() && output.isConnected) output.textContent = 'Не удалось показать историю инструмента.';
  }
}
