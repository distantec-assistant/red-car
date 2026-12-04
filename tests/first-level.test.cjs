const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { chromium, devices } = require('playwright');

const html = readFileSync(resolve(__dirname, '../index.html'));
const forGame = '/red-car/';
const car = (page, index) => page.locator('#board .car[data-index="' + index + '"]');

async function serve(t) {
  const local = http.createServer((request, response) => {
    if (request.url === forGame) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return response.end(html);
    }
    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return response.end('<!doctype html><title>Каталог</title><h1>Все игры</h1>');
    }
    return response.writeHead(404).end();
  });
  local.listen(0, '127.0.0.1');
  await new Promise((ok, reject) => {
    local.once('listening', ok);
    local.once('error', reject);
  });
  t.after(() => new Promise(ok => local.close(ok)));
  return 'http://127.0.0.1:' + local.address().port;
}

async function startBrowser(t) {
  const executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());
  return browser;
}

async function marks(page) {
  // Read only what the app itself writes, never seed the board or force a win.
  return page.evaluate(() => JSON.parse(localStorage.getItem('red-car-v1')));
}

async function verifyNoErrors(page, t) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, [], 'No uncaught exceptions'));
}

async function drag(page, index, cellsX, cellsY, sendTouch) {
  const piece = await car(page, index).boundingBox();
  const board = await page.locator('#board').boundingBox();
  assert.ok(piece && board, 'Vehicle and board must be rendered');
  const grid = board.width / 6;
  const x = piece.x + piece.width / 2;
  const y = piece.y + piece.height / 2;
  const dx = grid * cellsX;
  const dy = grid * cellsY;
  if (sendTouch) {
    await sendTouch('touchStart', [{x, y}]);
    for (let i = 1; i <= 8; i++) {
      await sendTouch('touchMove', [{x: x + dx * i / 8, y: y + dy * i / 8}]);
    }
    return sendTouch('touchEnd', []);
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, {steps: 8});
  await page.mouse.up();
}

async function checkWelcome(page, origin) {
  await page.goto(origin + forGame);
  await page.getByText('Тяни машинки вдоль их ряда. Освободи выезд справа.').waitFor();
  assert.equal(await page.locator('#levelText').innerText(), '1 / 243');
  assert.equal(await page.locator('#board .car').count(), 8);
  assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /initial-scale=1/);
  assert.doesNotMatch(await page.locator('meta[name=viewport]').getAttribute('content'), /maximum-scale|user-scalable/);
  assert.equal(await page.locator('#undo').isDisabled(), true);
  assert.equal(await page.locator('#exit').isDisabled(), true);
}

function left(el) {
  return el.evaluate(node => parseFloat(node.style.left));
}

test('first level: mouse drag, undo, solve, persist, and continue', async t => {
  const origin = await serve(t);
  const browser = await startBrowser(t);
  const page = await browser.newPage({viewport: {width: 1024, height: 768}, reducedMotion: 'reduce'});
  await verifyNoErrors(page, t);
  await checkWelcome(page, origin);
  const piece = car(page, 7);
  const initialLeft = await left(piece);
  await drag(page, 7, -1, 0);
  assert.ok(await left(piece) < initialLeft, 'A real drag must move the vehicle');
  assert.equal(await page.locator('#undo').isEnabled(), true);
  await page.locator('#undo').click();
  assert.equal(await left(piece), initialLeft);
  assert.equal(await page.locator('#undo').isDisabled(), true);
  await drag(page, 7, -1, 0);
  await drag(page, 3, 0, 1);
  assert.equal(await page.locator('#exit').isEnabled(), true);
  await drag(page, 0, 3.6, 0);
  const victory = page.getByRole('dialog', {name: 'Уровень пройден'});
  await victory.waitFor();
  assert.match(await page.locator('#winInfo').innerText(), /Ходов: 3\b/);
  assert.equal((await marks(page)).stars[0], 3);
  assert.deepEqual((await marks(page)).completed, [0]);
  await page.reload();
  assert.match(await page.locator('#progress').innerText(), /★ ★ ★/);
  await page.locator('#pickerBtn').click();
  await page.getByRole('button', {name: /^Уровень 2,/}).click();
  assert.equal(await page.locator('#firstPlay').isVisible(), false);
});

test('phone: touch drag still works, a quick tap on the catalog does not leave, a hold does', async t => {
  const origin = await serve(t);
  const browser = await startBrowser(t);
  const context = await browser.newContext({...devices['Pixel 7'], defaultBrowserType: undefined});
  const page = await context.newPage();
  await verifyNoErrors(page, t);
  await checkWelcome(page, origin);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  const cdp = await context.newCDPSession(page);
  const sendTouch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
  const initialLeft = await left(car(page, 7));
  await drag(page, 7, -1, 0, sendTouch);
  assert.ok(await left(car(page, 7)) < initialLeft, 'Finger movement still drags the vehicle');
  await page.waitForFunction(() => !document.querySelector('#undo').disabled);
  assert.equal(await page.locator('#undo').isEnabled(), true);
  const catalog = page.getByRole('link', {name: 'Все игры'});
  await catalog.scrollIntoViewIfNeeded();
  await catalog.tap();
  assert.equal(page.url(), origin + forGame);
  assert.equal(await catalog.getAttribute('aria-describedby'), 'catalogHelp');
  const box = await catalog.boundingBox();
  assert.ok(box && box.height >= 44, 'Catalog area is a comfortable touch target');
  await sendTouch('touchStart', [{x: box.x + box.width / 2, y: box.y + box.height / 2}]);
  await page.waitForURL(origin + '/');
  await sendTouch('touchEnd', []);
  assert.equal(await page.getByRole('heading', {name: 'Все игры'}).innerText(), 'Все игры');
});

test('keyboard: Enter on the catalog link returns without a hold', async t => {
  const origin = await serve(t);
  const browser = await startBrowser(t);
  const page = await browser.newPage();
  await verifyNoErrors(page, t);
  await checkWelcome(page, origin);
  await page.getByRole('link', {name: 'Все игры'}).press('Enter');
  await page.waitForURL(origin + '/');
});
