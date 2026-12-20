import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'msedge' : 'chrome',
});
try {
  const p = await browser.newPage({ offline: true, viewport: { width: 1360, height: 880 } });
  p.setDefaultTimeout(2500);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(new URL('index.html', import.meta.url).href);
  const snap = async (name) => {
    if (process.env.CAPTURE) await p.screenshot({ path: name + '.png', fullPage: true });
  };
  await snap('cover');
  assert.equal(await p.textContent('#score'), '91.7%');
  await p.click('#fail');
  assert.equal(await p.locator('tbody tr').count(), 1);
  await p.click('tbody button');
  await snap('detail');
  await p.keyboard.press('Escape');
  await p.click('#base');
  assert.equal(await p.textContent('#score'), '75.0%');
  await p.click('#load');
  await p.setInputFiles('#file', 'example.json');
  await p.waitForSelector('text=83.3%');
  const event = p.waitForEvent('download');
  await p.click('#download');
  assert.equal((await event).suggestedFilename(), 'custom-report.json');
  await p.setInputFiles('#file', 'cases.json');
  await p.waitForSelector('#error:not(:empty)');
  await p.setViewportSize({ width: 390, height: 844 });
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log('Offline browser checks passed');
} finally {
  await browser.close();
}
