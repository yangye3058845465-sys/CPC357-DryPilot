import test from 'node:test';import assert from 'node:assert/strict';import {openDatabase}from '../scripts/local-db.mjs';import app from '../dist/server/index.js';
const base={deviceId:'drypilot-01',bootId:'test-boot',sequence:1,uptimeMs:5000,temperatureC:25.4,humidityPct:71.2,dhtValid:true,contact:'dry',coverCommand:'open',waterRaw:1,rssiDbm:-30,servoMoving:false,buzzerActive:false};
const request=p=>new Request('https://example.test/api/telemetry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
test('valid readings persist, retries deduplicate, and exports retain units',async()=>{const db=openDatabase();try{assert.equal((await app.fetch(request(base),{DB:db})).status,200);const retry=await(await app.fetch(request(base),{DB:db})).json();assert.equal(retry.stored,false);const data=await(await app.fetch(new Request('https://example.test/api/dashboard'),{DB:db})).json();assert.equal(data.summary.samples,1);assert.equal(data.latest.temperature_c,25.4);const csv=await(await app.fetch(new Request('https://example.test/api/export'),{DB:db})).text();assert.match(csv,/air_humidity_pct/);assert.match(csv,/25.4/);}finally{db.close();}});
test('invalid payloads never create rows; unavailable sensor readings stay null',async()=>{const db=openDatabase();try{for(const p of [{...base,humidityPct:101},{...base,deviceId:'other'},{...base,sequence:-1},{...base,dhtValid:false}])assert.equal((await app.fetch(request(p),{DB:db})).status,400);assert.equal((await app.fetch(request({...base,dhtValid:false,temperatureC:null,humidityPct:null}),{DB:db})).status,200);const result=await(await app.fetch(new Request('https://example.test/api/dashboard'),{DB:db})).json();assert.equal(result.summary.samples,1);assert.equal(result.latest.temperature_c,null);}finally{db.close();}});
test('contact and cover transitions appear as actual activity',async()=>{const db=openDatabase();try{await app.fetch(request({...base,recordedAt:Date.now()-5000}),{DB:db});await app.fetch(request({...base,sequence:2,contact:'wet',coverCommand:'closed',waterRaw:0}),{DB:db});const data=await(await app.fetch(new Request('https://example.test/api/dashboard'),{DB:db})).json();assert.equal(data.events.length,1);assert.equal(data.events[0].contact,'wet');assert.equal(data.events[0].previous_contact,'dry');assert.equal(data.summary.wet_samples,1);}finally{db.close();}});

const day = 86_400_000;
const get = (db, path) => app.fetch(new Request('https://example.test' + path), {DB: db});

test('an offline device shows saved readings and events in a 30-day history', async () => {
 const db = openDatabase();
 try {
  const end = Date.now() - 5 * day;
  const rows = [
   {recordedAt: end - 31 * day, contact: 'dry', coverCommand: 'open', waterRaw: 1},
   {recordedAt: end - 30 * day, contact: 'wet', coverCommand: 'closed', waterRaw: 0},
   {recordedAt: end - 2 * day, contact: 'wet', coverCommand: 'closed', waterRaw: 0},
   {recordedAt: end - 12_000, contact: 'dry', coverCommand: 'open', waterRaw: 1},
   {recordedAt: end, contact: 'wet', coverCommand: 'closed', waterRaw: 0},
  ];
  for (const [index, row] of rows.entries()) {
   assert.equal((await app.fetch(request({...base, ...row, sequence: index + 1}), {DB: db})).status, 200);
  }
  const month = await (await get(db, '/api/dashboard?window=30d')).json();
  assert.deepEqual(month.period, {start: end - 30 * day, end, bucket: 10_800_000, endsAtLastReading: true});
  assert.equal(month.summary.samples, 4);
  assert.deepEqual(month.events.map(event => event.contact), ['wet', 'dry', 'wet']);
  assert.equal(month.events.at(-1).received_at, month.period.start);
  const recent = await (await get(db, '/api/dashboard?window=1h')).json();
  assert.equal(recent.summary.samples, 2);
  assert.equal(recent.period.end, end);
  assert.equal((await (await get(db, '/api/status')).json()).latest.received_at, end);
  const csv = await (await get(db, '/api/export?window=30d&end=' + end)).text();
  assert.equal(csv.split('\r\n').length, 5);
  assert.match(csv, new RegExp(new Date(end - 2 * day).toISOString()));
 } finally {
  db.close();
 }
});

test('older event pages preserve order, including events at the same time', async () => {
 const db = openDatabase();
 try {
  const end = Date.now() - 2 * day;
  for (let index = 0; index < 27; index++) {
   const wet = index % 2 === 1;
   const row = {
    ...base, recordedAt: end - (13 - Math.floor(index / 2)) * day,
    sequence: index + 1, contact: wet ? 'wet' : 'dry', coverCommand: wet ? 'closed' : 'open', waterRaw: wet ? 0 : 1,
   };
   assert.equal((await app.fetch(request(row), {DB: db})).status, 200);
  }
  let page = await (await get(db, '/api/dashboard?window=30d')).json();
  const eventIds = page.events.map(event => event.id);
  while (page.nextEventCursor) {
   const query = new URLSearchParams({window: '30d', end, before: page.nextEventCursor});
   page = await (await get(db, '/api/events?' + query)).json();
   eventIds.push(...page.events.map(event => event.id));
  }
  assert.deepEqual(eventIds, Array.from({length: 26}, (_, i) => 27 - i));
 } finally {
  db.close();
 }
});

test('a month export includes every row beyond the previous 20,000 row cap', async () => {
 const db = openDatabase();
 try {
  const first = Date.now() - 12 * day;
  await db.prepare(`
   WITH RECURSIVE samples(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM samples WHERE n<20001)
   INSERT INTO readings(device_id,boot_id,sequence,received_at,cloud_received_at,sampled_uptime_ms,
    temperature_c,humidity_pct,dht_valid,contact,cover_cmd,water_raw,rssi_dbm,servo_moving,buzzer_active)
   SELECT 'drypilot-01','archive',n,?+n*10000,?+n*10000,n*10000,
    25.4,71.2,1,'dry','open',1,-30,0,0 FROM samples
  `).bind(first, first).run();
  const rows = (await (await get(db, '/api/export?window=30d')).text()).split('\r\n');
  assert.equal(rows.length, 20002);
  assert.match(rows.at(-1), /,"20001"$/);
 } finally {
  db.close();
 }
});
