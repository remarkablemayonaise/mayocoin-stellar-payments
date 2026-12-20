const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const API_HOST = '127.0.0.1';
const API_PORT = 3201;

const files = {
  '/': ['payment.html', 'text/html; charset=utf-8'],
  '/payment.html': ['payment.html', 'text/html; charset=utf-8'],
  '/payment.bundle.js': ['payment.bundle.js', 'text/javascript; charset=utf-8']
};

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  if (pathname.startsWith('/api/')) {
    const proxy = http.request({
      hostname: API_HOST,
      port: API_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `${API_HOST}:${API_PORT}` }
    }, upstream => {
      res.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(res);
    });

    proxy.on('error', error => {
      console.error('Test API proxy error:', error.message);
      if (!res.headersSent) res.writeHead(502);
      res.end('Test API unavailable');
    });

    req.pipe(proxy);
    return;
  }

  const file = files[pathname];
  if (!file || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const filename = path.join(ROOT, file[0]);
  fs.stat(filename, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404);
      res.end('Test file not found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': file[1],
      'Content-Length': stat.size,
      'Cache-Control': 'no-store'
    });

    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filename).pipe(res);
  });
});

server.listen(8765, '127.0.0.1', () => {
  console.log('MayoCoin wallet-test front end listening on 127.0.0.1:8765');
  console.log('API proxy target: 127.0.0.1:3201');
});
