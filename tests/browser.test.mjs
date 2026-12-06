import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { chromium, devices, expect, webkit } from 'playwright/test';

const require = createRequire(import.meta.url);
const origin = 'https://vekont.test';
const files = new Map(await Promise.all(
  ['index.html', 'tool-history.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png']
    .map(async name => [name, await readFile(new URL('../' + name, import.meta.url))])
));
const qr = await readFile(require.resolve('qrcode-generator'), 'utf8');

function fakeSupabase() {
  const account = {id: 'admin', name: 'Тестовый администратор', role: 'admin', active: true};
  const tool = {id: 'tool', inventory_number: 1, name: 'Лазер', holder_id: 'admin', created_at: '2026-11-01T10:00:00Z'};
  const movements = Array.from({length: 501}, (_, i) => ({
    created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    action: 'transfer_requested',
    employee_id: 'former',
    details: {transfer_id: 'transfer', from: 'admin', to: 'former'}
  }));
  const state = window.fixture = {
    employee: account, session: true, failNames: true, historyPages: [], removed: [],
    uploaded: [], cardWrites: [], failUploadAt: 0, loseWriteResponse: false
  };
  const ok = data => ({data});
  const data = table => ({
    employees: account, tools: [tool], tool_history: movements, tool_service_events: [],
    transfers: [{id: 'transfer', notes: 'Тестовое примечание'}]
  })[table];
  function query(table) {
    return {
      select() { return this; }, order() { return this; }, eq() { return this; },
      maybeSingle() { return Promise.resolve(ok(data(table))); },
      range(from, to) {
        if (table === 'tool_history') state.historyPages.push(from);
        return Promise.resolve(ok(data(table).slice(from, to + 1)));
      },
      insert(payload) { this.payload = payload; return this; },
      single() {
        state.cardWrites.push(this.payload);
        return Promise.resolve(state.loseWriteResponse ? {error: new Error('test response lost')} : ok(tool));
      }
    };
  }
  window.supabase = {createClient: () => ({
    auth: {
      getSession: async () => ok({session: state.session ? {user: {id: 'test'}} : null}),
      signOut: async () => { state.session = false; return ok(null); }
    },
    from: query,
    rpc: async name => {
      if (name === 'get_employees') {
        if (state.holdDirectory) await new Promise(resolve => { state.releaseDirectory = resolve; });
        return ok([account]);
      }
      return state.failNames ? {error: new Error('test failure')} : ok([{id: 'former', name: 'Бывший сотрудник'}]);
    },
    storage: {from: () => ({
      upload: async path => {
        if (state.failUploadAt === state.uploaded.length + 1) return {error: new Error('Вторая загрузка не удалась')};
        state.uploaded.push(path);
        return ok({path});
      },
      remove: async paths => { state.removed.push(...paths); return ok([]); }
    })}
  })};
}

const types = {html:'text/html; charset=utf-8', js:'text/javascript', png:'image/png', webmanifest:'application/manifest+json'};
async function newPage(browser, device) {
  const page = await browser.newPage(device);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://cdn.jsdelivr.net' && url.pathname === '/npm/@supabase/supabase-js@2') {
      return route.fulfill({contentType: types.js, body: '(' + fakeSupabase.toString() + ')()'});
    }
    if (url.origin === 'https://cdn.jsdelivr.net' && url.pathname === '/npm/qrcode-generator@1.4.4/qrcode.js') {
      return route.fulfill({contentType: types.js, body: qr});
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (url.origin !== origin || !files.has(name)) return route.abort();
    return route.fulfill({contentType: types[name.split('.').at(-1)], body: files.get(name)});
  });
  return page;
}

const engines = [
  {engine: chromium, device: 'Desktop Chrome', executablePath: process.env.CHROMIUM_PATH},
  {engine: chromium, device: 'Pixel 7', executablePath: process.env.CHROMIUM_PATH}
];
engines.push(process.env.TEST_WEBKIT === '1'
  ? {engine: webkit, device: 'iPhone 12'}
  : {engine: chromium, device: 'iPhone 12', executablePath: process.env.CHROMIUM_PATH});

for (const {engine, device, executablePath} of engines) {
  test(engine.name() + ' / ' + device + ' · история, фильтры, QR, выход', async () => {
    const browser = await engine.launch({executablePath});
    try {
      const page = await newPage(browser, devices[device]);
      await page.goto(origin);
      await page.locator('#maintenanceFilter').selectOption('unset');
      await page.locator('#search').fill('Тестовый администратор');
      await page.getByText('Назначьте дату ежегодной проверки').waitFor();
      await page.getByRole('button', {name:'Открыть', exact:true}).click();
      await page.getByText('История инструмента', {exact:true}).click();
      await expect(page.getByText('Часть истории недоступна.')).toBeVisible();
      assert.deepEqual(await page.evaluate(() => fixture.historyPages), [0, 500]);
      await page.evaluate(() => { fixture.failNames = false; });
      await page.getByRole('button', {name:'Повторить загрузку'}).click();
      await expect(page.locator('.timeline li')).toHaveCount(502);
      await expect(page.locator('.timeline li').first()).toContainText('Бывший сотрудник');
      await expect(page.locator('.timeline li').first()).toContainText('Тестовое примечание');
      await expect(page.locator('.timeline li').last()).toContainText('Карточка создана');
      await page.getByRole('button', {name:'QR-код', exact:false}).click();
      await expect(page.locator('#qrSave')).toBeEnabled();
      const download = page.waitForEvent('download');
      await page.locator('#qrSave').click();
      assert.equal((await download).suggestedFilename(), 'VE-000001.png');
      await page.getByRole('button', {name:'Назад', exact:true}).click();
      await page.getByRole('button', {name:'Назад', exact:true}).click();
      await expect(page.locator('#maintenanceFilter')).toHaveValue('unset');
      await expect(page.locator('#search')).toHaveValue('Тестовый администратор');
      await page.getByRole('button', {name:'Профиль'}).click();
      await page.getByRole('button', {name:'Выйти'}).click();
      await expect(page.getByRole('heading', {name:'Вход', exact:true})).toBeVisible();
      await expect(page.locator('#nav')).toBeHidden();
    } finally { await browser.close(); }
  });
}

test('Tallinn midnight refreshes the deadline; logout discards a late directory response', async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    const page = await newPage(browser, devices['Desktop Chrome']);
    await page.clock.setFixedTime(new Date('2026-12-05T21:59:00Z'));
    await page.goto(origin);
    await page.getByText('Назначьте дату ежегодной проверки').waitFor();
    await page.evaluate(() => {
      tools[0].service_due = '2026-12-06';
      cards();
    });
    await expect(page.getByText('Скоро обслуживание · 06.12.2026')).toBeVisible();
    await page.clock.setFixedTime(new Date('2026-12-05T22:01:00Z'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByText('Обслуживание сегодня · 06.12.2026')).toBeVisible();

    await page.getByRole('button', {name:'Открыть', exact:true}).click();
    await page.evaluate(() => { fixture.holdDirectory = true; });
    await page.getByRole('button', {name:'Передать инструмент'}).click();
    await page.waitForFunction(() => Boolean(fixture.releaseDirectory));
    await page.getByRole('button', {name:'Профиль'}).click();
    await page.getByRole('button', {name:'Выйти'}).click();
    await page.evaluate(() => fixture.releaseDirectory());
    await expect(page.getByRole('heading', {name:'Вход', exact:true})).toBeVisible();
    await expect(page.locator('#transferRecipient')).toHaveCount(0);
  } finally { await browser.close(); }
});

test('photo cleanup only deletes uploads before the card write', async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    for (const failUpload of [true, false]) {
      const page = await newPage(browser, devices['Desktop Chrome']);
      await page.goto(origin);
      await page.getByRole('button', {name:'Добавить инструмент'}).click();
      await page.evaluate(failUpload => {
        fixture.failUploadAt = failUpload ? 2 : 0;
        fixture.loseWriteResponse = !failUpload;
      }, failUpload);
      const photo = {name: 'synthetic.png', mimeType: 'image/png', buffer: files.get('icon-180.png')};
      await page.locator('#photogal').setInputFiles(photo);
      if (failUpload) await page.locator('#labelgal').setInputFiles(photo);
      await page.getByRole('button', {name:'Сохранить черновик'}).click();
      if (failUpload) {
        await expect(page.locator('#msg')).toContainText('Вторая загрузка не удалась');
        const result = await page.evaluate(() => fixture);
        assert.equal(result.uploaded.length, 1);
        assert.deepEqual(result.removed, result.uploaded);
        assert.equal(result.cardWrites.length, 0);
      } else {
        await expect(page.locator('#msg')).toContainText('Проверь карточку');
        const result = await page.evaluate(() => fixture);
        assert.equal(result.cardWrites[0].photo_path, result.uploaded[0]);
        assert.deepEqual(result.removed, []);
      }
      await page.close();
    }
  } finally { await browser.close(); }
});

test('manifest and Apple touch icon reference valid PNG assets of the declared size', () => {
  const manifest = JSON.parse(files.get('manifest.webmanifest'));
  const apple = files.get('index.html').toString().match(/rel="apple-touch-icon" sizes="([^"]+)" href="([^"]+)"/);
  for (const {src, sizes} of [...manifest.icons, {src: apple[2], sizes: apple[1]}]) {
    const png = files.get(src);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), sizes);
  }
});
