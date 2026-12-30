import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = Number(process.env.FPS || 30);
const OUTPUT_FILE = process.env.OUTPUT_FILE || 'monas-shorts.mp4';
const FRAMES_DIR = path.resolve('.frames_tmp');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

// Cari index.html, atau file .html apa pun di root folder jika namanya berbeda
function findHtmlFile(rootDir) {
  const indexFile = path.join(rootDir, 'index.html');
  if (fs.existsSync(indexFile)) return 'index.html';
  const htmlFiles = fs.readdirSync(rootDir).filter((f) => f.toLowerCase().endsWith('.html'));
  if (htmlFiles.length > 0) return htmlFiles[0];
  throw new Error('Tidak ada file .html (index.html) di root repository!');
}

function startServer(rootDir, defaultHtml) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const relPath = reqPath === '/' ? defaultHtml : reqPath.replace(/^\/+/, '');
      const filePath = path.join(rootDir, relPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/${defaultHtml}` });
    });
  });
}

async function main() {
  fs.rmSync(FRAMES_DIR, { recursive: true, force: true });
  fs.mkdirSync(FRAMES_DIR, { recursive: true });

  const rootDir = process.cwd();
  const htmlFile = findHtmlFile(rootDir);
  console.log(`Menggunakan file HTML: ${htmlFile}`);

  const { server, url } = await startServer(rootDir, htmlFile);
  console.log(`Server aktif di ${url}`);

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-webgl',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist'
    ]
  });

  try {
    const context = await browser.newContext({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1
    });

    const page = await context.newPage();

    // Tampilkan semua error browser di log GitHub Actions
    page.on('pageerror', (err) => console.error('[PAGE ERROR]', err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[CONSOLE ERROR]', msg.text());
    });

    // Sajikan three@0.160.0 langsung dari node_modules agar tidak tergantung unpkg.com
    await page.route('https://unpkg.com/three@0.160.0/**', async (route) => {
      const reqUrl = route.request().url();
      const rel = reqUrl.replace('https://unpkg.com/three@0.160.0/', '').split('?')[0];
      const localPath = path.resolve(rootDir, 'node_modules/three', rel);
      if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript; charset=utf-8',
          body: fs.readFileSync(localPath)
        });
      } else {
        await route.continue();
      }
    });

    await page.addInitScript(() => {
      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        if (type === 'webgl' || type === 'webgl2') {
          attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
        }
        return origGetContext.call(this, type, attrs);
      };
    });

    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (!resp || !resp.ok()) {
      throw new Error(`Gagal membuka ${url} (HTTP ${resp ? resp.status() : 'unknown'})`);
    }

    // Parameter ke-2 waitForFunction adalah arg (null), parameter ke-3 adalah options
    await page.waitForFunction(
      () => typeof window.renderAt === 'function' && typeof window.DURATION === 'number',
      null,
      { timeout: 60000 }
    );
    await page.evaluate(() => document.fonts.ready);

    const duration = await page.evaluate(() => window.DURATION);
    const totalFrames = Math.round(duration * FPS);
    console.log(`Mulai render ${totalFrames} frame (${duration} detik @ ${FPS} FPS)...`);

    const stage = page.locator('#stage');

    for (let i = 0; i < totalFrames; i++) {
      const t = i / FPS;

      await page.evaluate(async (time) => {
        window.renderAt(time);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, t);

      const frameName = `frame_${String(i).padStart(5, '0')}.png`;
      await stage.screenshot({
        path: path.join(FRAMES_DIR, frameName),
        type: 'png'
      });

      if ((i + 1) % 30 === 0 || i === totalFrames - 1) {
        console.log(`Progress: ${i + 1}/${totalFrames} frame`);
      }
    }

    console.log(`Menggabungkan frame menjadi ${OUTPUT_FILE}...`);
    const ffmpeg = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-framerate', String(FPS),
        '-i', path.join(FRAMES_DIR, 'frame_%05d.png'),
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-crf', '18',
        '-preset', 'medium',
        '-movflags', '+faststart',
        OUTPUT_FILE
      ],
      { stdio: 'inherit' }
    );

    if (ffmpeg.status !== 0) {
      throw new Error(`FFmpeg gagal dengan kode ${ffmpeg.status}`);
    }

    console.log(`Selesai! Video tersimpan di ${OUTPUT_FILE}`);
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(FRAMES_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
