const DEVICE = 'drypilot-01';
const HOUR = 3_600_000;
const OFFLINE_AFTER_MS = 35_000;
const WINDOWS = {
 '1h': {ms: HOUR, bucket: 60_000},
 '6h': {ms: 6 * HOUR, bucket: 180_000},
 '24h': {ms: 24 * HOUR, bucket: 600_000},
 '30d': {ms: 30 * 24 * HOUR, bucket: 3 * HOUR},
};
const EVENT_PAGE_SIZE = 12;
const CSV_PAGE_SIZE = 10_000;
const HEADERS = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin'};
function json(body,status=200){return new Response(JSON.stringify(body),{status,headers:{...HEADERS,'Content-Type':'application/json; charset=utf-8'}});}
function fail(message,status=400){return json({ok:false,error:message},status);}
function validate(p){
 if(!p||typeof p!=='object'||Array.isArray(p))throw Error('Expected a JSON object.');
 if(p.deviceId!==DEVICE)throw Error('Unknown device.');
 if(typeof p.bootId!=='string'||!/^[-a-zA-Z0-9]{1,48}$/.test(p.bootId))throw Error('Invalid boot ID.');
 for(const key of ['sequence','uptimeMs'])if(!Number.isInteger(p[key])||p[key]<0||p[key]>4294967295)throw Error('Invalid '+key+'.');
 if(typeof p.dhtValid!=='boolean')throw Error('Invalid sensor validity.');
 if(p.dhtValid){if(!Number.isFinite(p.temperatureC)||p.temperatureC < -40||p.temperatureC>80||!Number.isFinite(p.humidityPct)||p.humidityPct<0||p.humidityPct>100)throw Error('Invalid climate reading.');}
 else if(p.temperatureC!==null||p.humidityPct!==null)throw Error('Unavailable climate values must be null.');
 if(!['checking','dry','wet'].includes(p.contact)||!['open','closed','error'].includes(p.coverCommand))throw Error('Invalid contact or cover command.');
 if(p.waterRaw!==0&&p.waterRaw!==1)throw Error('Invalid raw contact.');
 if(p.rssiDbm!==null&&(!Number.isInteger(p.rssiDbm)||p.rssiDbm < -127||p.rssiDbm>0))throw Error('Invalid signal strength.');
 if(typeof p.servoMoving!=='boolean'||typeof p.buzzerActive!=='boolean')throw Error('Invalid activity flags.');
 return p;
}
function range(url) {
 const key = url.searchParams.get('window') ?? '1h';
 return Object.hasOwn(WINDOWS, key) ? {key, ...WINDOWS[key]} : null;
}

function latestReading(db) {
 return db.prepare('SELECT * FROM readings WHERE device_id=? ORDER BY received_at DESC,id DESC LIMIT 1').bind(DEVICE).first();
}

function historyPeriod(r, latest, now) {
 const endsAtLastReading = latest !== null && now - latest.received_at >= OFFLINE_AFTER_MS;
 const end = endsAtLastReading ? latest.received_at : now;
 return {start: end - r.ms, end, bucket: r.bucket, endsAtLastReading};
}

function requestedPeriod(url, r, now) {
 const end = Number(url.searchParams.get('end'));
 return Number.isSafeInteger(end) && end >= 1577836800000 && end <= now
  ? {start: end - r.ms, end}
  : null;
}

function eventQuery(db, {start, end}, beforeTime = end, beforeId = Number.MAX_SAFE_INTEGER) {
 return db.prepare(`
  WITH prior AS (
   SELECT id,received_at,contact,cover_cmd FROM readings
   WHERE device_id=? AND received_at<?
   ORDER BY received_at DESC,id DESC LIMIT 1
  ), period AS (
   SELECT id,received_at,contact,cover_cmd FROM readings
   WHERE device_id=? AND received_at BETWEEN ? AND ?
    AND (received_at,id)<(?,?)
   UNION ALL SELECT * FROM prior
  ), transitions AS (
   SELECT id,received_at,contact,cover_cmd,
    LAG(contact) OVER reading_order AS previous_contact,
    LAG(cover_cmd) OVER reading_order AS previous_cover
   FROM period WINDOW reading_order AS (ORDER BY received_at,id)
  )
  SELECT * FROM transitions WHERE received_at>=? AND previous_contact IS NOT NULL
   AND (contact!=previous_contact OR cover_cmd!=previous_cover)
  ORDER BY received_at DESC,id DESC LIMIT ?
 `).bind(DEVICE, start, DEVICE, start, end, beforeTime, beforeId, start, EVENT_PAGE_SIZE + 1);
}

function eventPage(rows) {
 const events = rows.slice(0, EVENT_PAGE_SIZE);
 const last = events.at(-1);
 const nextEventCursor = rows.length > EVENT_PAGE_SIZE ? `${last.received_at}:${last.id}` : null;
 return {events, nextEventCursor};
}

async function dashboard(db, r, now) {
 const latest = await latestReading(db);
 const period = historyPeriod(r, latest, now);
 const {start, end, bucket} = period;
 const [series, summary, events] = await db.batch([
  db.prepare(`SELECT CAST(received_at / ? AS INTEGER) * ? AS time_ms,
   AVG(temperature_c) AS temperature_c, AVG(humidity_pct) AS humidity_pct, COUNT(*) AS samples
   FROM readings WHERE device_id=? AND received_at BETWEEN ? AND ? GROUP BY time_ms ORDER BY time_ms`
  ).bind(bucket, bucket, DEVICE, start, end),
  db.prepare(`SELECT COUNT(*) AS samples, SUM(CASE WHEN contact='wet' THEN 1 ELSE 0 END) AS wet_samples,
   AVG(temperature_c) AS mean_temperature_c, AVG(humidity_pct) AS mean_humidity_pct
   FROM readings WHERE device_id=? AND received_at BETWEEN ? AND ?`
  ).bind(DEVICE, start, end),
  eventQuery(db, period),
 ]);
 return {
  deviceId: DEVICE, serverTime: now, window: r.key, latest, period,
  series: series.results ?? [],
  summary: summary.results?.[0] ?? {samples: 0, wet_samples: 0},
  ...eventPage(events.results ?? []),
 };
}

const CSV_COLUMNS = [
 'recorded_at_utc','temperature_c','air_humidity_pct','climate_valid','water_contact','cover_command',
 'water_raw','wifi_rssi_dbm','uptime_ms','boot_id','sequence',
];
const csvEscape = value => '"' + String(value ?? '').replaceAll('"','""') + '"';

function csvExport(db, r, {start, end}) {
 const encoder = new TextEncoder();
 let cursorTime = start;
 let cursorId = 0;
 const stream = new ReadableStream({
  start(controller) {
   controller.enqueue(encoder.encode('\uFEFF' + CSV_COLUMNS.join(',')));
  },
  async pull(controller) {
   const {results: rows} = await db.prepare(`
    SELECT id,received_at,temperature_c,humidity_pct,dht_valid,contact,cover_cmd,water_raw,rssi_dbm,
     sampled_uptime_ms,boot_id,sequence FROM readings
    WHERE device_id=? AND received_at BETWEEN ? AND ? AND (received_at,id)>(?,?)
    ORDER BY received_at,id LIMIT ?
   `).bind(DEVICE, start, end, cursorTime, cursorId, CSV_PAGE_SIZE).all();
   if (rows.length) {
    const lines = rows.map(row => [
     new Date(row.received_at).toISOString(), row.temperature_c, row.humidity_pct, row.dht_valid,
     row.contact, row.cover_cmd, row.water_raw, row.rssi_dbm, row.sampled_uptime_ms, row.boot_id, row.sequence,
    ].map(csvEscape).join(','));
    controller.enqueue(encoder.encode('\r\n' + lines.join('\r\n')));
    const last = rows.at(-1);
    cursorTime = last.received_at;
    cursorId = last.id;
   }
   if (rows.length < CSV_PAGE_SIZE) controller.close();
  },
 });
 return new Response(stream, {headers: {
  ...HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
  'Content-Disposition': 'attachment; filename="drypilot-' + r.key + '.csv"',
 }});
}
export default {
 async fetch(request,env){
  const url=new URL(request.url),path=url.pathname;
  if(request.method==='GET'&&Object.hasOwn(ASSETS,path)){const a=ASSETS[path];return new Response(a.body,{headers:{...HEADERS,'Content-Type':a.type}});}
  if(path==='/api/health'&&request.method==='GET'){
   if(!env.DB)return fail('Cloud storage is not configured.',503);
   try{await env.DB.prepare('SELECT id FROM readings LIMIT 1').first();return json({ok:true,storage:'ready',version:1});}catch{return fail('Cloud storage migration is pending.',503);}
  }
  if(!path.startsWith('/api/'))return fail('Not found.',404);
  if(!env.DB)return fail('Cloud storage is not configured.',503);
  try{
   if(path==='/api/telemetry'){
    if(request.method!=='POST')return fail('Use POST.',405);
    const origin=request.headers.get('Origin');if(origin&&origin!==url.origin)return fail('Origin not allowed.',403);
    if(!(request.headers.get('Content-Type')??'').includes('application/json'))return fail('Use application/json.',415);
    if(Number(request.headers.get('Content-Length')??0)>4096)return fail('Payload too large.',413);
    const raw=await request.text();if(raw.length>4096)return fail('Payload too large.',413);
    let p;try{p=validate(JSON.parse(raw));}catch(e){return fail(e.message);}
    const now=Date.now();
    const recorded=p.recordedAt??now;
    if(!Number.isSafeInteger(recorded)||recorded<1577836800000||recorded>now+60000)return fail('Invalid recorded time.');
    const result=await env.DB.prepare('INSERT INTO readings(device_id,boot_id,sequence,received_at,cloud_received_at,sampled_uptime_ms,temperature_c,humidity_pct,dht_valid,contact,cover_cmd,water_raw,rssi_dbm,servo_moving,buzzer_active) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,boot_id,sequence) DO NOTHING').bind(p.deviceId,p.bootId,p.sequence,recorded,now,p.uptimeMs,p.temperatureC,p.humidityPct,p.dhtValid?1:0,p.contact,p.coverCommand,p.waterRaw,p.rssiDbm,p.servoMoving?1:0,p.buzzerActive?1:0).run();
    return json({ok:true,stored:(result.meta?.changes??1)>0,receivedAt:now});
   }
   if (request.method === 'GET' && path === '/api/status') {
    return json({latest: await latestReading(env.DB)});
   }
   if (request.method === 'GET' && ['/api/dashboard', '/api/events', '/api/export'].includes(path)) {
    const r = range(url);
    if (!r) return fail('Unknown time window.');
    const now = Date.now();
    if (path === '/api/dashboard') return json(await dashboard(env.DB, r, now));
    const period = url.searchParams.has('end')
     ? requestedPeriod(url, r, now)
     : historyPeriod(r, await latestReading(env.DB), now);
    if (!period) return fail('Invalid history end time.');
    if (path === '/api/export') return csvExport(env.DB, r, period);
    const cursor = url.searchParams.get('before') ?? '';
    if (!/^\d{13}:\d+$/.test(cursor)) return fail('Invalid event cursor.');
    const [beforeTime, beforeId] = cursor.split(':').map(Number);
    if (beforeTime < period.start || beforeTime > period.end || !Number.isSafeInteger(beforeId)) {
     return fail('Event cursor is outside this period.');
    }
    const {results} = await eventQuery(env.DB, period, beforeTime, beforeId).all();
    return json(eventPage(results));
   }
   return fail('Not found.',404);
  }catch(e){console.error('DryPilot API error:',e.message);return fail('The cloud service could not complete the request.',500);}
 }
};
