/**
 * Zero-dependency static file server for e2e fixtures.
 * Serves a directory with permissive CORS so the main app (different origin/port)
 * can fetch sub-app entries and assets, mimicking real cross-origin deployments.
 *
 * Usage: node servers/serve.mjs <dir> <port>
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

export function startServer(dir, portArg) {
  const root = resolve(process.cwd(), dir);
  const port = Number(portArg);

  // Per-path request counters behind the /__e2e__/ endpoints, so tests can assert network
  // behavior — e.g. a modulepreload warm-up being reused from the browser preload cache
  // shows up as exactly one hit for the module path.
  const requestCounts = new Map();
  const entryStreams = new Map();

  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      });
      res.end();
      return;
    }

    // malformed percent-encoding must yield a 400, not an unhandled rejection killing the server
    let url;
    let urlPath;
    try {
      url = new URL(req.url, `http://localhost:${port}`);
      urlPath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.searchParams.has('csp-no-eval')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' blob:; connect-src 'self' http://localhost:*; img-src 'self' data: blob:",
      );
    }

    if (url.searchParams.has('csp-no-inline-script')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' blob:; object-src 'none'; style-src 'self' 'unsafe-inline' blob:; connect-src 'self' http://localhost:*; img-src 'self' data: blob:",
      );
    }

    const cspNonce = url.searchParams.get('csp-nonce');
    if (cspNonce && /^[A-Za-z0-9_-]+$/.test(cspNonce)) {
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self' 'nonce-${cspNonce}' blob:; object-src 'none'; style-src 'self' 'unsafe-inline' blob:; connect-src 'self' http://localhost:*; img-src 'self' data: blob:`,
      );
    }

    if (urlPath === '/__e2e__/request-count' || urlPath === '/__e2e__/reset-request-count') {
      const targetPath = url.searchParams.get('path');
      if (!targetPath) {
        res.writeHead(400);
        res.end('missing path query');
        return;
      }
      if (urlPath === '/__e2e__/reset-request-count') {
        requestCounts.delete(targetPath);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: requestCounts.get(targetPath) ?? 0 }));
      return;
    }

    if (urlPath === '/__e2e__/entry-stream-state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entryStreams.get(url.searchParams.get('key')) ?? { opened: false, closed: false }));
      return;
    }

    requestCounts.set(urlPath, (requestCounts.get(urlPath) ?? 0) + 1);
    let filePath = normalize(join(root, urlPath));
    if (!filePath.startsWith(root)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (urlPath.endsWith('/')) {
      filePath = join(filePath, 'index.html');
    }

    try {
      const content = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream' });
      const streamKey = url.searchParams.get('open-entry-stream');
      if (streamKey && extname(filePath) === '.html') {
        const html = content.toString();
        const tailOffset = html.lastIndexOf('</body>');
        const state = { opened: true, closed: false };
        entryStreams.set(streamKey, state);
        res.on('close', () => {
          state.closed = true;
        });
        // Flush the lifecycle script, but never send the HTML tail. Disposal must
        // cancel the native fetch body and writable-dom's pending reader itself.
        res.write(html.slice(0, tailOffset));
        return;
      }
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  return new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(port, () => {
      server.off('error', rejectReady);
      console.log(`[e2e-server] serving ${root} at http://localhost:${port}`);
      resolveReady(server);
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , dir, portArg] = process.argv;
  if (!dir || !portArg) {
    console.error('Usage: node servers/serve.mjs <dir> <port>');
    process.exit(1);
  }
  await startServer(dir, portArg);
}
