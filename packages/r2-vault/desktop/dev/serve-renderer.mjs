// 画面確認用の静的サーバー（依存なし）。使い方: node dev/serve-renderer.mjs [port]
// 127.0.0.1 のみ。renderer/ 配下の静的ファイルだけを返す。ブラウザでは dev-mock.js の偽サービスで動く。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../renderer/', import.meta.url)));
const port = Number(process.argv[2] ?? 4174);
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    const file = normalize(join(root, pathname === '/' ? 'index.html' : pathname.slice(1)));
    if (!file.startsWith(root) || !types[extname(file)]) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': types[extname(file)], 'cache-control': 'no-store' }).end(await readFile(file));
  } catch { res.writeHead(404).end('not found'); }
}).listen(port, '127.0.0.1', () => console.log(`renderer preview: http://localhost:${port}/`));
