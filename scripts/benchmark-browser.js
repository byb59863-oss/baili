'use strict';

const http = require('http');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const chrome = [
  process.env.AEGNT_CHROME_PATH,
  process.env.CHROME_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => p && fs.existsSync(p));

if (!chrome) throw new Error('Chrome not found; set AEGNT_CHROME_PATH to its executable.');

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><title>Baili browser benchmark</title><main>Browser benchmark fixture</main><script>window.count=0</script>');
});

const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
async function benchmark(page, capture, rounds) {
  const samples = [];
  let bytes = 0;
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    await page.evaluate(() => { window.count++; return window.count; });
    if (capture) bytes += (await page.screenshot({ type: 'jpeg', quality: 60 })).length;
    samples.push(performance.now() - t0);
  }
  return { p50Ms: Number(percentile(samples, 0.5).toFixed(2)), p95Ms: Number(percentile(samples, 0.95).toFixed(2)), screenshotBytes: bytes };
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 5; i++) await benchmark(page, true, 1);
    const rounds = Math.max(10, Math.min(100, Number(process.env.BENCH_ROUNDS) || 30));
    const baseline = await benchmark(page, true, rounds);
    const conditional = await benchmark(page, false, rounds);
    console.log(JSON.stringify({
      chrome: await browser.version(),
      rounds,
      baseline: { policy: 'screenshot after every passive read', ...baseline },
      conditional: { policy: 'no screenshot for passive read', ...conditional },
      p50ReductionPercent: Number(((1 - conditional.p50Ms / baseline.p50Ms) * 100).toFixed(1)),
      note: 'Measures local Chrome screenshot overhead only; it is not an end-to-end website/network benchmark.',
    }, null, 2));
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((e) => {
  console.error('[benchmark:browser] ' + String(e && e.stack || e));
  process.exitCode = 1;
});
