import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const FPS = Number(process.env.FPS || 30); // Bisa ubah ke 60 jika ingin 60fps
const WIDTH = 1080;
const HEIGHT = 1920;
const OUTPUT = 'monas-shorts.mp4';

// 1. Server HTTP lokal sederhana untuk index.html
const server = http.createServer((req, res) => {
  const filePath = path.resolve('index.html');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const url = `http://127.0.0.1:${port}/`;

// 2. Jalankan Chromium dengan dukungan Software WebGL (SwiftShader)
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

const page = await browser.newPage({
  viewport: { width: WIDTH, height: HEIGHT },
  deviceScaleFactor: 1
});

console.log('Membuka halaman & memuat Three.js...');
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForFunction(() => typeof window.renderAt === 'function', { timeout: 30000 });
await page.evaluate(() => document.fonts.ready);

const duration = await page.evaluate(() => window.DURATION || 20);
const totalFrames = Math.round(duration * FPS);
console.log(`Mulai render: ${duration} detik @ ${FPS} FPS (${totalFrames} frame)`);

// 3. Jalankan FFmpeg untuk menerima stream PNG -> MP4 (Siap upload YouTube Shorts)
const ffmpeg = spawn('ffmpeg', [
  '-y',
  '-f', 'image2pipe',
  '-vcodec', 'png',
  '-r', String(FPS),
  '-i', '-',
  '-c:v', 'libx264',
  '-pix_fmt', 'yuv420p',
  '-crf', '18',
  '-preset', 'medium',
  '-movflags', '+faststart',
  OUTPUT
], { stdio: ['pipe', 'inherit', 'inherit'] });

const stage = page.locator('#stage');

for (let i = 0; i < totalFrames; i++) {
  const t = Math.min(duration, i / FPS);
  await page.evaluate((time) => window.renderAt(time), t);
  const buffer = await stage.screenshot({ type: 'png' });

  if (!ffmpeg.stdin.write(buffer)) {
    await new Promise((resolve) => ffmpeg.stdin.once('drain', resolve));
  }

  if (i % FPS === 0 || i === totalFrames - 1) {
    console.log(`Progress: ${i + 1}/${totalFrames} frame (t = ${t.toFixed(2)}s)`);
  }
}

ffmpeg.stdin.end();

await new Promise((resolve, reject) => {
  ffmpeg.on('close', (code) => {
    if (code === 0) resolve();
    else reject(new Error(`FFmpeg keluar dengan kode ${code}`));
  });
});

await browser.close();
server.close();
console.log(`Selesai! Video tersimpan di: ${OUTPUT}`);
