import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ConfigError, type Config } from './config.js';
import { renderPage } from './page.js';
import type { Snapshot } from './watchdog.js';

function authorized(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Basic ')) return false;
  const given = Buffer.from(header.slice(6), 'base64');
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The status page, its JSON twin, and a health check for whatever watches the watchdog. */
export function createStatusServer(cfg: Pick<Config, 'basicAuth' | 'pollSeconds'>, snapshot: () => Snapshot): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }

    if (url.pathname === '/healthz') {
      // Healthy = the poll loop is alive. It says nothing about n8n, which has its own alert.
      const s = snapshot();
      const stale = s.lastTickAt === null || s.generatedAt - s.lastTickAt > cfg.pollSeconds * 3000 + 60_000;
      res.writeHead(stale ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: !stale, lastTickAt: s.lastTickAt }));
      return;
    }

    if (cfg.basicAuth && !authorized(req.headers.authorization, cfg.basicAuth)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="gonequiet"' }).end('Authentication required');
      return;
    }

    if (url.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(snapshot()));
      return;
    }

    if (url.pathname === '/') {
      const t = url.searchParams.get('theme');
      const theme = t === 'light' || t === 'dark' ? t : 'auto';
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      });
      res.end(renderPage(snapshot(), theme));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  });
}

/** Starts listening. A port that is already taken becomes a ConfigError that says what to do, instead of a stack trace. */
export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'EADDRINUSE'
          ? new ConfigError(`port ${port} is already in use, most likely by another gonequiet. Stop that one, or set GQ_PORT to a free port.`)
          : err,
      );
    });
    server.listen(port, host, resolve);
  });
}
