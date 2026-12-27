import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PORT || 4188);
const root = fileURLToPath(new URL('.', import.meta.url));
const fixed = new Set(['/index.html', '/style.css', '/package.json', '/truss.html', '/truss.css']);
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json' };

createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const path = pathname === '/' ? '/index.html' : pathname;
  if (!fixed.has(path) && !/^\/src\/[a-z-]+\.js$/.test(path)) {
    response.writeHead(404).end('Not found');
    return;
  }
  try {
    const bytes = await readFile(root + path.slice(1));
    response.writeHead(200, {
      'Content-Type': types[path.split('.').at(-1)] + '; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
    }).end(bytes);
  } catch {
    response.writeHead(404).end('Not found');
  }
}).listen(port, '127.0.0.1', () => {
  console.log('TopoMeld · http://127.0.0.1:' + port);
});
