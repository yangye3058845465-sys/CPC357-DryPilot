const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const timezone = 'Asia/Kuala_Lumpur';
const dateTime = new Intl.DateTimeFormat('en-GB', {
 timeZone: timezone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const eventTime = new Intl.DateTimeFormat('en-GB', {
 timeZone: timezone, day: 'numeric', month: 'short', year: 'numeric',
 hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const shortTime = new Intl.DateTimeFormat('en-GB', {timeZone: timezone, hour: '2-digit', minute: '2-digit'});
const shortDate = new Intl.DateTimeFormat('en-GB', {timeZone: timezone, day: 'numeric', month: 'short'});
const countFormat = new Intl.NumberFormat();
const number = value => Number.isFinite(value) ? value.toFixed(1) : '��';
const isOffline = row => row && Date.now() - row.received_at >= 35_000;
const rangeButtons = [...document.querySelectorAll('[data-window]')];

let windowKey = '1h';
let latest = null;
let view = null;
let historyRequest = null;
let eventsRequest = null;
let statusPending = false;
let statusError = false;
let historyError = false;
let historyCheckedAt = 0;
let eventsExpanded = false;

function setWindow(key) {
 windowKey = key;
 for (const button of rangeButtons) {
  const selected = button.dataset.window === key;
  button.classList.toggle('selected', selected);
  button.setAttribute('aria-pressed', String(selected));
 }
}

function updateConnection() {
 if (!latest) return;
 const pill = $('connection');
 const age = Math.max(0, Date.now() - latest.received_at);
 const offline = isOffline(latest);
 pill.className = 'status ' + (offline ? 'offline' : 'live');
 const status = offline ? 'Device offline' : 'Device live';
 if (pill.textContent !== status) pill.textContent = status;
 text('hero-note', offline
  ? 'Last check-in: ' + dateTime.format(latest.received_at) + ' MYT. Saved history is below.'
  : latest.contact === 'checking' ? 'Checking the water probe.'
   : (latest.contact === 'wet' ? 'Water detected.' : 'Probe dry.') + ' Cover target: ' + latest.cover_cmd + '.');
 text('updated', age < 60_000
  ? 'Last reading ' + Math.floor(age / 1000) + 's ago'
  : 'Last reading ' + dateTime.format(latest.received_at) + ' MYT');
}

function renderLatest(row) {
 if (!row || row.id === latest?.id || (latest && (row.received_at < latest.received_at
  || (row.received_at === latest.received_at && row.id < latest.id)))) return;
 latest = row;
 updateConnection();
 $('contact').closest('.metric').classList.toggle('is-wet', row.contact === 'wet');
 $('cover').closest('.metric').classList.toggle('is-closed', row.cover_cmd === 'closed');
 text('temperature', number(row.temperature_c));
 text('humidity', number(row.humidity_pct));
 text('temperature-note', row.dht_valid ? 'Latest valid DHT22 measurement' : 'Climate sensor reading unavailable');
 text('humidity-note', row.dht_valid ? 'Ambient air �� DHT22' : 'Climate sensor reading unavailable');
 text('contact', ({wet: 'Wet', dry: 'Dry', checking: 'Checking'})[row.contact] ?? '��');
 text('cover', ({open: 'Open', closed: 'Closed', error: 'Fault'})[row.cover_cmd] ?? '��');
 text('contact-note', row.contact === 'wet' ? 'Water contact detected' : 'Fork probe �� threshold detection');
 $('contact-note').classList.toggle('wet', row.contact === 'wet');
 text('rssi', Number.isFinite(row.rssi_dbm) ? row.rssi_dbm + ' dBm' : '��');
 text('motion', row.servo_moving ? 'Moving' : 'Idle');
 text('buzzer', row.buzzer_active ? 'Sounding' : 'Idle');
}

function element(name, attributes = {}, content) {
 const node = document.createElementNS('http://www.w3.org/2000/svg', name);
 for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
 if (content !== undefined) node.textContent = content;
 return node;
}

function chart(id, data, key, color) {
 const svg = $(id);
 svg.replaceChildren();
 const points = data.series.filter(row => Number.isFinite(row[key]));
 if (!points.length) {
  svg.append(element('text', {x: 275, y: 110, 'text-anchor': 'middle'}, 'No valid climate measurements'));
  return;
 }
 const {start, end, bucket} = data.period;
 const width = 550, height = 220, left = 43, right = 15, top = 22, bottom = 35;
 const values = points.map(row => row[key]);
 const low = Math.min(...values), high = Math.max(...values);
 const humidity = key === 'humidity_pct';
 const pad = Math.max(humidity ? 2 : 1, (high - low) * .25);
 const min = Math.max(humidity ? 0 : -40, Math.floor((low - pad) * 10) / 10);
 const max = Math.min(humidity ? 100 : 80, Math.ceil((high + pad) * 10) / 10);
 const x = time => left + (Math.max(start, Math.min(end, time)) - start) / (end - start) * (width - left - right);
 const y = value => top + (max - value) / (max - min) * (height - top - bottom);
 const axisFormat = data.window === '30d' ? shortDate : shortTime;
 for (let i = 0; i < 4; i++) {
  const value = min + (max - min) * i / 3;
  const time = start + (end - start) * i / 3;
  svg.append(
   element('line', {x1: left, x2: width - right, y1: y(value), y2: y(value), class: 'chart-gridline'}),
   element('text', {x: left - 9, y: y(value) + 4, 'text-anchor': 'end'}, value.toFixed(1)),
   element('text', {x: x(time), y: height - 11, 'text-anchor': i === 0 ? 'start' : i === 3 ? 'end' : 'middle'}, axisFormat.format(time)),
  );
 }
 let path = '';
 for (const [index, point] of points.entries()) {
  const previous = points[index - 1], next = points[index + 1];
  const connectPrevious = previous && point.time_ms - previous.time_ms <= bucket * 1.5;
  const connectNext = next && next.time_ms - point.time_ms <= bucket * 1.5;
  const cx = x(point.time_ms), cy = y(point[key]);
  path += (connectPrevious ? 'L' : 'M') + cx.toFixed(2) + ',' + cy.toFixed(2) + ' ';
  if (!connectPrevious && !connectNext) svg.append(element('circle', {cx, cy, r: 4, fill: color}));
 }
 svg.append(element('path', {d: path, stroke: color, class: 'chart-line'}));
}

function renderEvents(data) {
 const list = $('events');
 list.replaceChildren();
 if (!data.events.length) {
  const message = document.createElement('p');
  message.className = 'empty-small';
  message.textContent = 'No changes recorded in this period.';
  list.append(message);
 }
 for (const event of data.events) {
  const row = document.createElement('div');
  row.className = 'event';
  const detail = document.createElement('div');
  const title = document.createElement('strong');
  const note = document.createElement('small');
  const time = document.createElement('time');
  title.textContent = event.contact !== event.previous_contact
   ? ({wet: 'Water contact detected', dry: 'Probe confirmed dry', checking: 'Checking contact'})[event.contact]
   : 'Cover command changed';
  note.textContent = 'Cover target: ' + event.cover_cmd + ' �� Contact: ' + event.contact;
  time.textContent = eventTime.format(event.received_at);
  time.dateTime = new Date(event.received_at).toISOString();
  detail.append(title, note);
  row.append(detail, time);
  list.append(row);
 }
 $('older-events').hidden = !data.nextEventCursor;
}

function renderHistory(data) {
 view = data;
 renderLatest(data.latest);
 const {start, end, endsAtLastReading} = data.period;
 const dates = dateTime.format(start) + ' to ' + dateTime.format(end) + ' MYT';
 text('history-period', dates + (endsAtLastReading ? ' �� Ends at the last upload' : ''));
 $('empty').hidden = !!data.series.length;
 $('charts').hidden = !data.series.length;
 $('export').disabled = !data.summary.samples;
 text('empty-message', data.latest ? 'No readings in this period.' : 'Saved readings will appear after the first upload.');
 const count = data.summary.samples;
 text('sample-count', countFormat.format(count) + (count === 1 ? ' recorded sample' : ' recorded samples'));
 text('mean-temperature', number(data.summary.mean_temperature_c) + ' ��C average');
 text('mean-humidity', number(data.summary.mean_humidity_pct) + '% average');
 chart('temperature-chart', data, 'temperature_c', '#ce7355');
 chart('humidity-chart', data, 'humidity_pct', '#427db6');
 renderEvents(data);
}

function showError() {
 $('error').hidden = !(historyError || statusError);
 text('error', view
  ? 'Could not refresh the cloud data. Your last successful view is still shown.'
  : 'Could not load the cloud data. Please try refreshing.');
}

async function readJson(path, params, signal) {
 const query = params ? '?' + new URLSearchParams(params) : '';
 const response = await fetch(path + query, {cache: 'no-store', signal});
 if (!response.ok) throw Error('Cloud service returned ' + response.status);
 return response.json();
}

async function loadHistory() {
 historyRequest?.abort();
 eventsRequest?.abort();
 const request = new AbortController();
 historyRequest = request;
 $('refresh').disabled = true;
 $('history').setAttribute('aria-busy', 'true');
 $('event-error').hidden = true;
 try {
  const data = await readJson('/api/dashboard', {window: windowKey}, request.signal);
  if (historyRequest !== request) return;
  eventsExpanded = false;
  historyCheckedAt = Date.now();
  renderHistory(data);
  historyError = false;
 } catch (error) {
  if (historyRequest !== request || error.name === 'AbortError') return;
  historyError = true;
  if (view) setWindow(view.window);
 } finally {
  if (historyRequest === request) {
   historyRequest = null;
   $('refresh').disabled = false;
   $('history').removeAttribute('aria-busy');
   showError();
  }
 }
}

async function loadOlderEvents() {
 if (!view?.nextEventCursor || eventsRequest || historyRequest) return;
 const data = view;
 const request = new AbortController();
 eventsRequest = request;
 $('older-events').disabled = true;
 $('event-error').hidden = true;
 try {
  const page = await readJson('/api/events', {
   window: data.window, end: data.period.end, before: data.nextEventCursor,
  }, request.signal);
  if (view !== data || request.signal.aborted) return;
  eventsExpanded = true;
  data.events.push(...page.events);
  data.nextEventCursor = page.nextEventCursor;
  renderEvents(data);
 } catch (error) {
  if (error.name !== 'AbortError') $('event-error').hidden = false;
 } finally {
  eventsRequest = null;
  $('older-events').disabled = false;
 }
}

async function pollStatus() {
 if (statusPending) return;
 statusPending = true;
 try {
  const status = await readJson('/api/status');
  renderLatest(status.latest);
  statusError = false;
  const latestChanged = (status.latest?.id ?? null) !== (view?.latest?.id ?? null);
  const anchorChanged = view && Boolean(isOffline(status.latest)) !== view.period.endsAtLastReading;
  const refreshDue = windowKey !== '30d' || Date.now() - historyCheckedAt >= 300_000;
  if (!historyRequest && !eventsRequest && !eventsExpanded
   && (!view || anchorChanged || (latestChanged && refreshDue))) loadHistory();
 } catch {
  statusError = true;
 } finally {
  statusPending = false;
  showError();
 }
}

$('refresh').addEventListener('click', loadHistory);
$('older-events').addEventListener('click', loadOlderEvents);
$('export').addEventListener('click', () => {
 if (view) location.href = '/api/export?' + new URLSearchParams({window: view.window, end: view.period.end});
});
for (const button of rangeButtons) button.addEventListener('click', () => {
 setWindow(button.dataset.window);
 loadHistory();
});

function selectNav() {
 for (const link of document.querySelectorAll('.nav-item')) {
  const active = link.getAttribute('href') === (location.hash || '#overview');
  link.classList.toggle('active', active);
  if (active) link.setAttribute('aria-current', 'location');
  else link.removeAttribute('aria-current');
 }
}

loadHistory();
setInterval(pollStatus, 5_000);
setInterval(updateConnection, 1_000);
window.addEventListener('hashchange', selectNav);
selectNav();
