import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import application from '../dist/server/index.js';

function matches(candidate, expected) {
 const digest = value => createHash('sha256').update(value).digest();
 return timingSafeEqual(digest(candidate), digest(expected));
}

export default {
 async fetch(request, env) {
  const dashboardPassword = env.DASHBOARD_PASSWORD;
  const ingestToken = env.INGEST_TOKEN;
  if (typeof dashboardPassword !== 'string' || dashboardPassword.length < 20 ||
      typeof ingestToken !== 'string' || !/^[a-f0-9]{64}$/.test(ingestToken)) {
   return new Response('DryPilot is not configured.', {
    status: 503, headers: {'Cache-Control': 'no-store'},
   });
  }

  const telemetry = request.method === 'POST' && new URL(request.url).pathname === '/api/telemetry';
  const expected = telemetry
   ? 'Bearer ' + ingestToken
   : 'Basic ' + Buffer.from('drypilot:' + dashboardPassword, 'utf8').toString('base64');
  const authorization = request.headers.get('Authorization') ?? '';
  if (authorization.length > 1024 || !matches(authorization, expected)) {
   return new Response('Authentication required.', {
    status: 401,
    headers: {
     'Cache-Control': 'no-store',
     'WWW-Authenticate': telemetry ? 'Bearer' : 'Basic realm="DryPilot", charset="UTF-8"',
    },
   });
  }

  return application.fetch(request, env);
 },
};
