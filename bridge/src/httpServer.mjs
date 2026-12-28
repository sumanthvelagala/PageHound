/**
 * HTTP REST API + static file server for the PageHound daemon.
 * Binds to 127.0.0.1:PORT (default 47473, env: PAGEHOUND_PORT).
 *
 * REST endpoints mirror the MCP tool surface so the browser UI can call
 * the daemon directly when it detects one running locally.
 *
 * Static files are served from UI_DIR (env: PAGEHOUND_UI_DIR) when set,
 * with SPA fallback to index.html for unknown paths.
 */
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css',
  '.js':   'application/javascript',
  '.json': 'application/json',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.wasm': 'application/wasm',
};

const ALLOWED_ORIGINS = ['https://pagehound.dev', 'http://pagehound.dev'];

function corsHeaders(origin) {
  const ok =
    ALLOWED_ORIGINS.includes(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /^tauri:\/\//.test(origin); // Tauri desktop app webview
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin':  origin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1_000_000) req.destroy(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function json(res, status, data, cors) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...cors });
  res.end(JSON.stringify(data));
}

/**
 * @param {object} opts
 * @param {Function} opts.handlers  - async (tool, args, agent) dispatch fn
 * @param {string}   opts.version
 * @param {string}   opts.socketPath
 * @param {number}   opts.port
 * @param {string|null} opts.uiDir  - path to built browser UI files, or null
 * @param {Function} opts.log
 */
export function createHttpServer({ handlers, version, socketPath, port, uiDir, log }) {
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin ?? '';
    const cors   = corsHeaders(origin);

    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    const url  = new URL(req.url, `http://127.0.0.1:${port}`);
    const path = url.pathname;
    const m    = req.method;

    try {
      // ── health ────────────────────────────────────────────────────────────
      if (path === '/api/health' && m === 'GET') {
        return json(res, 200, { ok: true, version, pid: process.pid, socket: socketPath }, cors);
      }

      // ── summary ───────────────────────────────────────────────────────────
      if (path === '/api/summary' && m === 'GET') {
        return json(res, 200, await handlers('get_memory_summary', {}, 'http'), cors);
      }

      // ── memories ──────────────────────────────────────────────────────────
      if (path === '/api/memories' && m === 'GET') {
        return json(res, 200, await handlers('list_memories', {}, 'http'), cors);
      }
      if (path === '/api/memories' && m === 'POST') {
        const body = await readBody(req);
        return json(res, 201, await handlers('store_memory', body, 'http'), cors);
      }
      if (path === '/api/memories/search' && m === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await handlers('search_memory', body, 'http'), cors);
      }

      // /api/memories/:id
      let match = path.match(/^\/api\/memories\/([^/]+)$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (m === 'PUT') {
          const body = await readBody(req);
          return json(res, 200, await handlers('update_memory', { id, ...body }, 'http'), cors);
        }
        if (m === 'DELETE') {
          return json(res, 200, await handlers('delete_memory', { id }, 'http'), cors);
        }
      }

      // /api/memories/:id/history
      match = path.match(/^\/api\/memories\/([^/]+)\/history$/);
      if (match && m === 'GET') {
        return json(res, 200, await handlers('get_memory_history', { id: decodeURIComponent(match[1]) }, 'http'), cors);
      }

      // /api/memories/:id/related
      match = path.match(/^\/api\/memories\/([^/]+)\/related$/);
      if (match && m === 'GET') {
        return json(res, 200, await handlers('get_related_memories', { id: decodeURIComponent(match[1]) }, 'http'), cors);
      }

      // /api/memories/:id/relate
      match = path.match(/^\/api\/memories\/([^/]+)\/relate$/);
      if (match && m === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await handlers('relate_memories', { from_id: decodeURIComponent(match[1]), ...body }, 'http'), cors);
      }

      // /api/memories/:id/complete
      match = path.match(/^\/api\/memories\/([^/]+)\/complete$/);
      if (match && m === 'POST') {
        return json(res, 200, await handlers('complete_plan_item', { id: decodeURIComponent(match[1]) }, 'http'), cors);
      }

      // /api/memories/:id/restore
      match = path.match(/^\/api\/memories\/([^/]+)\/restore$/);
      if (match && m === 'POST') {
        return json(res, 200, await handlers('restore_memory', { id: decodeURIComponent(match[1]) }, 'http'), cors);
      }

      // /api/trash — list soft-deleted memories
      if (path === '/api/trash' && m === 'GET') {
        return json(res, 200, await handlers('list_trash', {}, 'http'), cors);
      }

      // ── snapshots ─────────────────────────────────────────────────────────
      if (path === '/api/snapshots' && m === 'GET') {
        return json(res, 200, await handlers('list_snapshots', {}, 'http'), cors);
      }
      if (path === '/api/snapshots' && m === 'POST') {
        const body = await readBody(req);
        return json(res, 201, await handlers('create_snapshot', body, 'http'), cors);
      }
      // /api/snapshots/:id/download — serve raw sqlite file
      match = path.match(/^\/api\/snapshots\/([^/]+)\/download$/);
      if (match && m === 'GET') {
        const { path: filePath } = await handlers('get_snapshot_path', { id: decodeURIComponent(match[1]) }, 'http');
        const { createReadStream } = await import('node:fs');
        const { stat: fsStat } = await import('node:fs/promises');
        const info = await fsStat(filePath).catch(() => null);
        if (!info) return json(res, 404, { error: 'snapshot not found' }, cors);
        res.writeHead(200, {
          ...cors,
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${decodeURIComponent(match[1])}.sqlite"`,
          'Content-Length': info.size,
        });
        createReadStream(filePath).pipe(res);
        return;
      }
      // /api/snapshots/:id — delete
      match = path.match(/^\/api\/snapshots\/([^/]+)$/);
      if (match && m === 'DELETE') {
        return json(res, 200, await handlers('delete_snapshot', { id: decodeURIComponent(match[1]) }, 'http'), cors);
      }

      // ── documents ─────────────────────────────────────────────────────────
      if (path === '/api/documents' && m === 'GET') {
        return json(res, 200, await handlers('list_documents', {}, 'http'), cors);
      }
      if (path === '/api/documents/search' && m === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await handlers('search_documents', body, 'http'), cors);
      }

      // ── projects ──────────────────────────────────────────────────────────
      if (path === '/api/projects' && m === 'GET') {
        return json(res, 200, await handlers('list_projects', {}, 'http'), cors);
      }
      if (path === '/api/projects' && m === 'POST') {
        const body = await readBody(req);
        await handlers('set_project', body, 'http');
        return json(res, 201, { ok: true }, cors);
      }

      // /api/projects/:id/context
      match = path.match(/^\/api\/projects\/([^/]+)\/context$/);
      if (match && m === 'GET') {
        const projectId = decodeURIComponent(match[1]);
        const type = url.searchParams.get('type') ?? undefined;
        return json(res, 200, await handlers('get_project_context', { project_id: projectId, type }, 'http'), cors);
      }

      // ── static files ──────────────────────────────────────────────────────
      if (uiDir) {
        let filePath = join(uiDir, path === '/' ? 'index.html' : path);
        if (!existsSync(filePath)) filePath = join(uiDir, 'index.html'); // SPA fallback
        if (existsSync(filePath)) {
          const mime = MIME[extname(filePath)] ?? 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime, ...cors });
          res.end(readFileSync(filePath));
          return;
        }
      }

      json(res, 404, { error: 'not found' }, cors);
    } catch (err) {
      log('HTTP error:', err.message);
      json(res, err.message.includes('not found') || err.message.includes('No indexed')
        ? 404 : 500, { error: err.message }, cors);
    }
  });

  server.listen(port, '127.0.0.1', () => log(`HTTP API on http://127.0.0.1:${port}`));
  server.on('error', err => log('HTTP server error:', err.message));
  return server;
}
