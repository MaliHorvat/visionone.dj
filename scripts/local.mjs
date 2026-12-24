// Lokalni zagon: npm run local  ->  http://localhost:3000
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import handler from '../api/youtube.js';
try { process.loadEnvFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env')); } catch {}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const port = +process.env.PORT || 3000;
http.createServer(async (req, res) => {
  try {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/api/youtube') return await handler(req, res);
    const f = path.join(root, p === '/' ? 'index.html' : p);
    if (!f.startsWith(root + path.sep)) throw 0;
    const data = await readFile(f);
    res.setHeader('Content-Type', types[path.extname(f)] || 'application/octet-stream');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end(data);
  } catch { res.statusCode = 404; res.end('404'); }
}).listen(port, '127.0.0.1', () => console.log('DJ: http://localhost:' + port));
