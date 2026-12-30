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
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

// 1. Jalankan local HTTP server agar importmap & ES Module berjalan normal
function startServer(rootDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const filePath = path.join(rootDir, reqPath === '/' ? 'index.html' : reqPath);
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
      resolve({ server, url: `http://127.0.0.1:${port}/index.html` });
    });
  });
}

async function main() {
  fs.rmSync(FRAMES_DIR, { recursive: true, force: true });
  fs.mkdirSync(FRAMES_DIR, { recursive: true });

  const { server, url } = await startServer(process.cwd());
  console.log(`Server aktif di ${url}`);

  // 2. Jalankan Chromium dengan WebGL SwiftShader (tanpa GPU fisik di GitHub Runner)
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

    // Pastikan buffer WebGL tidak terhapus sebelum screenshot diambil
    await page.addInitScript(() => {
      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        if (type === 'webgl' || type === 'webgl2') {
          attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
        }
        return origGetContext.call(this, type, attrs);
      };
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForFunction(
      () => typeof window.renderAt === 'function' && typeof window.DURATION === 'number',
      { timeout: 60000 }
    );
    await page.evaluate(() => document.fonts.ready);

    const duration = await page.evaluate(() => window.DURATION);
    const totalFrames = Math.round(duration * FPS);
    console.log(`Mulai render ${totalFrames} frame (${duration} detik @ ${FPS} FPS)...`);

    const stage = page.locator('#stage');

    // 3. Render deterministik frame demi frame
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

    // 4. Encode menjadi MP4 standar YouTube Shorts (H.264 + yuv420p)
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
