import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { chromium } from 'playwright';

const FPS = 30; // 30 fps (600 frame untuk 20 detik). Bisa diubah ke 60 jika ingin lebih halus.
const OUT_DIR = 'frames';
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Jalankan server lokal sementara agar three.js importmap berjalan lancar
const server = http.createServer((req, res) => {
  const html = fs.readFileSync(path.resolve('index.html'));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// 2. Buka browser headless dengan dukungan WebGL (SwiftShader)
const browser = await chromium.launch({
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--ignore-gpu-blocklist'
  ]
});

const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
await page.waitForFunction(() => typeof window.renderAt === 'function' && typeof window.DURATION === 'number');

const duration = await page.evaluate(() => window.DURATION);
const totalFrames = Math.round(duration * FPS);

console.log(`Mulai render ${totalFrames} frame (${duration} detik @ ${FPS} fps)...`);

for (let i = 0; i < totalFrames; i++) {
  const t = (i / totalFrames) * duration;
  await page.evaluate(async (time) => {
    window.renderAt(time);
    await new Promise(r => requestAnimationFrame(r));
  }, t);

  const file = path.join(OUT_DIR, `frame_${String(i).padStart(4, '0')}.png`);
  await page.screenshot({ path: file });

  if (i % 30 === 0) console.log(`Progress: ${i}/${totalFrames}`);
}

await browser.close();
server.close();

// 3. Gabungkan semua frame PNG menjadi video MP4 siap upload YouTube Shorts
console.log('Menggabungkan frame menjadi MP4...');
execSync(
  `ffmpeg -y -framerate ${FPS} -i ${OUT_DIR}/frame_%04d.png -c:v libx264 -pix_fmt yuv420p -crf 18 -preset fast -movflags +faststart monas_shorts.mp4`,
  { stdio: 'inherit' }
);
console.log('Berhasil! File monas_shorts.mp4 siap diunduh.');
