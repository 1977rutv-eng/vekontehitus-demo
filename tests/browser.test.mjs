import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { chromium, devices, expect, webkit } from 'playwright/test';

const require = createRequire(import.meta.url);
const origin = 'https://vekont.test';
const files = new Map(await Promise.all(
  ['index.html', 'index (1).html', 'tool-history.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png']
    .map(async name => [name, await readFile(new URL('../' + name, import.meta.url))])
));
const appMarkup=files.get('index.html').toString();
const sdkUrl=appMarkup.match(/<script src="([^"]+supabase\.js)" integrity="[^"]+"/)[1];
const mockMarkup=appMarkup.replace(/(<script src="[^"]+supabase\.js") integrity="[^"]+"/,'$1');
const qr = await readFile(require.resolve('qrcode-generator'), 'utf8');

function fakeSupabase(options) {
  const account = {id: 'admin', name: 'Тестовый администратор', role: 'admin', active: true};
  const worker={id:'worker', name:'Тестовый рабочий', role:'worker', active:true};
  const foreman={id:'foreman', name:'Тестовый бригадир', role:'foreman', active:true};
  const inventory = options.inventory || 0;
  const tool = {id: 'tool', inventory_number: 1, name: 'Лазер', registration_status:'complete', serial_number:'TEST-1', holder_id: 'admin', created_at: '2026-11-01T10:00:00Z',
    ...(options.pictures?{photo_path:'fixture/tool.jpg',label_photo_path:'fixture/label.jpg'}:{})};
  const movements = Array.from({length: 501}, (_, i) => ({
    tool_id: 'tool',
    created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    action: 'transfer_requested',
    employee_id: 'former',
    details: {transfer_id: 'transfer', from: 'admin', to: 'former'}
  }));
  const state = window.fixture = {
    employee: {...({admin:account,worker,foreman}[options.role||'admin']), active:!options.inactive}, session: !options.signedOut, userId:'test', failNames: true, historyPages: [], removed: [],
    uploaded: [], cardWrites: [], uploadAttempts:0, failUploadAt: 0, loseWriteResponse: false,
    failCatalog:false, failService:false, serviceEvents:[], reads:[], signed:[], brokenPicture:options.pictures, failQr:options.failQr, rpcs:[],
    tools:[tool,...Array.from({length:inventory},(_,i)=>({...tool,id:'extra'+i,inventory_number:i+2,name:'Дрель '+i})),
      ...(options.extraTools||[]).map((fields,i)=>({...tool,id:'custom'+i,inventory_number:inventory+i+2,...fields}))],
    transfers:[
      {id:'transfer',tool_id:tool.id,notes:'Тестовое примечание',status:'confirmed',created_at:'2026-11-01T10:00:00Z'},
      ...Array.from({length:options.closed||0},(_,i)=>({id:'closed'+i,tool_id:tool.id,sender_id:'admin',
        recipient_id:'worker',status:'confirmed',created_at:'2026-11-03T10:00:00Z'})),
      ...(options.pending?Array.from({length:options.pendingCount||1},(_,i)=>({id:i?'pending'+i:'pending',
        tool_id:tool.id,sender_id:'admin',recipient_id:i?'foreman':'worker',
        status:options.openEnum||'pending',created_at:'2026-11-02T10:00:00Z'})):[])
    ]
  };
  const ok = data => ({data});
  const data = table => ({
    employees:state.employee?[state.employee]:[], tools:state.tools, tool_history:movements, tool_service_events:state.serviceEvents,
    transfers:state.transfers
  })[table];
  function query(table) {
    const filters=[];
    let fields, limit=Infinity;
    const rows=()=>data(table).filter(row=>filters.every(filter=>filter(row)));
    let invalidEnum=false;
    const read=async(kind,from=0,to=Infinity)=>{
      state.reads.push({table,kind,fields,from});
      if(table==='tools'&&kind==='list'&&state.failLabels)return {error:{message:'Нет данных'}};
      if(table==='tools'&&kind==='range'&&state.failCatalog)return {error:{message:'Не удалось обновить каталог'}};
      if(table==='tool_service_events'&&state.failService)return {error:{message:'Сервисный журнал недоступен'}};
      if(invalidEnum)return {error:{code:'22P02',message:'invalid enum input'}};
      if(table==='tool_service_events'&&window.fixtureServiceEvents)state.serviceEvents=await window.fixtureServiceEvents();
      return ok(structuredClone(rows().slice(from,Math.min(to+1,limit,kind==='range'?from+(options.allPageCap||(table==='transfers'?options.pageCap:null)||500):Infinity))));
    };
    return {
      select(value){fields=value;return this;},
      order(){return this;},
      eq(key,value){
        if(table==='transfers'&&key==='status'&&options.openEnum&&value!==options.openEnum)invalidEnum=true;
        if(table!=='employees')filters.push(row=>row[key]===value);
        return this;
      },
      is(key,value){filters.push(row=>(row[key]??null)===value);return this;},
      in(key,values){
        if(table==='transfers'&&key==='status'&&options.openEnum&&values.some(value=>value!==options.openEnum))invalidEnum=true;
        filters.push(row=>values.includes(row[key]));return this;
      },
      not(key,operator,value){filters.push(row=>!value.slice(1,-1).split(',').includes(row[key]));return this;},
      limit(value){limit=value;return this;},
      async maybeSingle(){
        if(table==='tools'&&state.failQr)return {error:{message:'Связь прервана'}};
        const result=await read('single');
        const row=result.data?.[0];
        if(this.payload&&row){
          state.cardWrites.push(this.payload);
          Object.assign(rows()[0],this.payload);
        }
        return result.error?result:ok(row||null);
      },
      range(from,to){
        if(table==='tool_history')state.historyPages.push(from);
        return read('range',from,to);
      },
      then(resolve,reject){
        if(table==='tool_service_events'&&this.payload){
          const event={...this.payload,id:'event'+state.serviceEvents.length,created_at:new Date().toISOString()};
          if(window.fixtureServiceEvents)return window.fixtureServiceEvents(event).then(()=>ok(null)).then(resolve,reject);
          state.serviceEvents.unshift(event);
          return Promise.resolve(ok(null)).then(resolve,reject);
        }
        return read('list').then(resolve,reject);
      },
      update(payload){this.payload=payload;return this;},
      insert(payload){this.payload=payload;return this;},
      single(){
        state.cardWrites.push(this.payload);
        const row={...this.payload,id:'created',inventory_number:state.tools.length+1,
          created_at:new Date().toISOString(),holder_id:null};
        state.tools.push(row);
        return Promise.resolve(state.loseWriteResponse?{error:new Error('test response lost')}:ok(structuredClone(row)));
      }
    };
  }
  window.supabase = {createClient: () => ({
    auth: {
      getSession: async () => ok({session: state.session ? {user: {id: state.userId}} : null}),
      onAuthStateChange: handler => { window.authChanged=handler; },
      signInWithPassword: async () => {
        state.session=true;
        window.authChanged?.('SIGNED_IN',{user:{id:state.userId}});
        return ok({});
      },
      signOut: async () => { state.session = false; return ok(null); }
    },
    from: query,
    rpc: async (name,args) => {
      if (name === 'get_employees') {
        if (state.holdDirectory) await new Promise(resolve => { state.releaseDirectory = resolve; });
        return ok([account,worker,foreman].map(person=>({...person,active:person.id!==state.inactiveRecipient})));
      }
      if(name.endsWith('_tool_transfer')){
        state.rpcs.push({name,args});
        if(state.holdWrite)await new Promise(resolve=>{state.releaseWrite=resolve});
        if(state.rejectWrite)return {error:{message:'Конфликт на сервере'},status:409};
        if(name==='request_tool_transfer'){
          state.transfers.unshift({id:'new',tool_id:args.p_tool_id,sender_id:state.employee.id,
            recipient_id:args.p_recipient_id,notes:args.p_notes,status:'pending'});
        }else{
          const item=state.transfers.find(transfer=>transfer.id===args.p_transfer_id);
          item.status=name==='cancel_tool_transfer'?'cancelled':args.p_accept?'confirmed':'rejected';
          if(args.p_accept)tool.holder_id=item.recipient_id;
        }
        return state.loseWriteResponse?{error:{message:'response lost'}}:ok(null);
      }
      return state.failNames ? {error: new Error('test failure')} : ok([{id: 'former', name: 'Бывший сотрудник'}]);
    },
    storage: {from: () => ({
      upload: async path => {
        if (state.failUploadAt === ++state.uploadAttempts) return {error: new Error('Вторая загрузка не удалась')};
        state.uploaded.push(path);
        return ok({path});
      },
      createSignedUrl:async path=>{
        state.signed.push(path);
        if(path==='fixture/tool.jpg'&&state.brokenPicture)return {error:{message:'test first picture failure'}};
        return ok({signedUrl:'/icon-180.png'});
      },
      remove: async paths => { state.removed.push(...paths); return ok([]); }
    })}
  })};
}

const types = {html:'text/html; charset=utf-8', js:'text/javascript', png:'image/png', webmanifest:'application/manifest+json'};
async function newPage(browser, device, options={}) {
  const page=await browser.newPage({...device,serviceWorkers:'block'});
  await installRoutes(page,options);
  return page;
}

async function installRoutes(page,options){
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === sdkUrl) {
      return route.fulfill({contentType: types.js, body: '(' + fakeSupabase.toString() + ')(' + JSON.stringify(options) + ')' });
    }
    if (url.origin === 'https://cdn.jsdelivr.net' && url.pathname === '/npm/qrcode-generator@1.4.4/qrcode.js') {
      return route.fulfill({contentType: types.js, headers:{'access-control-allow-origin':'*'}, body: qr});
    }
    const name = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    if (url.origin !== origin || !files.has(name)) return route.abort();
    return route.fulfill({contentType: types[name.split('.').at(-1)], body: name==='index.html'?mockMarkup:files.get(name)});
  });
}

const engines = [
  {engine: chromium, device: 'Desktop Chrome', executablePath: process.env.CHROMIUM_PATH},
  {engine: chromium, device: 'Pixel 7', executablePath: process.env.CHROMIUM_PATH}
];
engines.push(process.env.TEST_WEBKIT === '1'
  ? {engine: webkit, device: 'iPhone 12'}
  : {engine: chromium, device: 'iPhone 12', executablePath: process.env.CHROMIUM_PATH});

for (const {engine, device, executablePath} of engines) {
  test(engine.name() + ' / ' + device + ' · catalog refreshes service state after a write in another session', async () => {
    const browser = await engine.launch({executablePath});
    try {
      const reader = await newPage(browser, devices[device]);
      const writer = await newPage(browser, devices[device], {role:'worker'});
      const serviceEvents = [];
      const pageErrors = [];
      for (const page of [reader, writer]) {
        page.on('pageerror', error => pageErrors.push(error.message));
        await page.exposeFunction('fixtureServiceEvents', event => {
          if (event) serviceEvents.unshift(event);
          return serviceEvents;
        });
        await page.goto(origin);
      }

      const cards = reader.locator('#cards');
      const stateFilter = reader.locator('#stateFilter');
      const maintenanceFilter = reader.locator('#maintenanceFilter');
      const search = reader.locator('#search');
      const back = reader.getByRole('button', {name:'Назад', exact:true});
      await expect(cards).toContainText('Исправен');
      await stateFilter.selectOption('working');
      await maintenanceFilter.selectOption('unset');
      await search.fill('Лазер');

      await openTool(writer);
      await writer.getByRole('button', {name:'Состояние и ремонт'}).click();
      await writer.getByLabel('Новое состояние').selectOption('broken');
      await writer.getByLabel('Описание / результат ремонта').fill('Нужен ремонт');
      await writer.getByRole('button', {name:'Сохранить запись'}).click();
      await expect(writer.getByText('Нужен ремонт', {exact:true})).toBeVisible();
      assert.equal(serviceEvents[0].employee_id, 'worker');

      await openTool(reader);
      await expect(reader.locator('#serviceStatus')).toContainText('Требует ремонта');
      await back.click();
      await expect(cards).toContainText('Нет инструментов');
      await expect(stateFilter).toHaveValue('working');
      await expect(maintenanceFilter).toHaveValue('unset');
      await expect(search).toHaveValue('Лазер');
      await stateFilter.selectOption('problem');
      await expect(cards).toContainText('Требует ремонта');
      assert.deepEqual(await reader.evaluate(() => fixture.reads.filter(r => r.table === 'tools' &&
        r.kind === 'range').map(r => r.from)), [0, 1]);

      await openTool(reader);
      await reader.evaluate(() => { fixture.failService = true; });
      await back.click();
      await expect(reader.getByText('Не удалось обновить состояния. Показаны ранее загруженные состояния.',
        {exact:true})).toBeVisible();
      await expect(cards).toContainText('Требует ремонта');
      await reader.evaluate(() => { fixture.failService = false; });
      await reader.getByRole('button', {name:'Повторить загрузку состояний'}).click();
      await expect(reader.locator('#stateRetry')).toBeEmpty();
      await expect(cards).toContainText('Требует ремонта');
      await expect(stateFilter).toHaveValue('problem');
      assert.ok(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(pageErrors, []);
    } finally { await browser.close(); }
  });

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
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(await page.evaluate(() => fixture.historyPages), [0, 500, 501]);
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

const openTool=page=>page.getByRole('button',{name:'Открыть',exact:true}).first().click();
const transfersPage=page=>page.getByRole('button',{name:'Передачи',exact:false}).first().click();

async function withPage(options,body){
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try{await body(await newPage(browser,devices['Desktop Chrome'],options))}
  finally{await browser.close()}
}

test('photo upload retries only the failed slot, then saves both paths',()=>withPage({},async page=>{
  await page.goto(origin);
  await page.getByRole('button',{name:'Добавить инструмент'}).click();
  await page.evaluate(()=>{fixture.failUploadAt=1});
  const photo={name:'synthetic.png',mimeType:'image/png',buffer:files.get('icon-180.png')};
  await page.locator('#photogal').setInputFiles(photo);
  await page.locator('#labelgal').setInputFiles(photo);
  const save=page.getByRole('button',{name:'Сохранить черновик'});
  await save.click();
  await expect(page.locator('#msg')).toContainText('Повторите сохранение');
  assert.deepEqual(await page.evaluate(()=>[fixture.uploadAttempts,fixture.uploaded.length,fixture.cardWrites.length]),[2,1,0]);
  await save.click();
  await expect(page.locator('#msg')).toContainText('Сохранено');
  const result=await page.evaluate(()=>fixture);
  assert.equal(result.uploadAttempts,3);
  assert.deepEqual([result.cardWrites[0].photo_path,result.cardWrites[0].label_photo_path].sort(),result.uploaded.sort());
  assert.deepEqual(result.removed,[]);
  await page.locator('#cards article').last().getByRole('button',{name:'Открыть'}).click();
  await expect(page.locator('#pics img')).toHaveCount(2);
  assert.deepEqual(await page.evaluate(()=>fixture.signed.sort()),result.uploaded.sort());
  await page.getByRole('button',{name:'Редактировать'}).click();
  await page.locator('#name').fill('Новая дрель');
  await page.locator('#serial_note').fill('Стёрт');
  await page.getByRole('button',{name:'Завершить регистрацию'}).click();
  await expect(page.locator('#msg')).toContainText('Сохранено: VE-000002');
  const saved=await page.evaluate(()=>fixture.tools.at(-1));
  assert.equal(saved.registration_status,'complete');
  assert.deepEqual([saved.photo_path,saved.label_photo_path].sort(),result.uploaded.sort());
}));

test('interrupted card write keeps uploaded photo and blocks repeats after reload',()=>withPage({},async page=>{
  await page.goto(origin);
  await page.getByRole('button',{name:'Добавить инструмент'}).click();
  await page.evaluate(()=>{fixture.loseWriteResponse=true});
  await page.locator('#photogal').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:files.get('icon-180.png')});
  await page.getByRole('button',{name:'Сохранить черновик'}).click();
  await expect(page.locator('#msg')).toContainText('Результат операции не подтверждён');
  const result=await page.evaluate(()=>fixture);
  assert.equal(result.cardWrites[0].photo_path,result.uploaded[0]);
  assert.deepEqual(result.removed,[]);
  await page.reload();
  await expect(page.getByRole('button',{name:'Результат проверен'})).toBeVisible();
  await page.getByRole('button',{name:'Добавить инструмент'}).click();
  await page.locator('#photogal').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer:files.get('icon-180.png')});
  await page.getByRole('button',{name:'Сохранить черновик'}).click();
  await expect(page.locator('#msg')).toContainText('Сначала проверьте');
  assert.equal(await page.evaluate(()=>fixture.uploadAttempts),0);
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Результат проверен'}).click();
  await expect(page.locator('#writeRecovery')).toBeHidden();
}));

test('photo reads are independent and retry only the failed picture',()=>withPage({pictures:true},async page=>{
  await page.goto(origin);
  await openTool(page);
  await expect(page.getByAltText('Фото заводского номера')).toBeVisible();
  await page.evaluate(()=>{fixture.brokenPicture=false});
  await page.getByRole('button',{name:'Повторить · Фото инструмента'}).click();
  await expect(page.getByAltText('Фото инструмента',{exact:true})).toBeVisible();
  const signed=await page.evaluate(()=>fixture.signed);
  assert.equal(signed.filter(path=>path==='fixture/tool.jpg').length,2);
  assert.equal(signed.filter(path=>path==='fixture/label.jpg').length,1);
}));

test('an unfinished write blocks the same operation in another tab',async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try{
    const context=await browser.newContext({...devices['Desktop Chrome'],serviceWorkers:'block'});
    const first=await context.newPage();
    const second=await context.newPage();
    for(const page of [first,second])await installRoutes(page,{role:'worker',pending:true});
    for(const page of [first,second]){
      await page.goto(origin);
      await transfersPage(page);
    }
    await first.evaluate(()=>{fixture.holdWrite=true});
    await first.getByRole('button',{name:'Получил'}).click();
    await first.waitForFunction(()=>Boolean(fixture.releaseWrite));
    await second.getByRole('button',{name:'Получил'}).click();
    await expect(second.locator('#msg')).toContainText('Сначала проверьте');
    assert.equal(await second.evaluate(()=>fixture.rpcs.length),0);
    await first.evaluate(()=>fixture.releaseWrite());
    await expect(first.getByText('Открытые запросы · 0')).toBeVisible();
    await expect(second.locator('#writeRecovery')).toBeHidden();
  }finally{await browser.close()}
});

test('server rejection leaves the transfer open and clears the local guard',()=>withPage({role:'worker',pending:true},async page=>{
  await page.goto(origin);
  await transfersPage(page);
  await page.evaluate(()=>{fixture.rejectWrite=true});
  await page.getByRole('button',{name:'Получил'}).click();
  await expect(page.locator('#msg')).toContainText('Конфликт на сервере');
  await expect(page.locator('#writeRecovery')).toBeHidden();
  await expect(page.getByText('Открытые запросы · 1')).toBeVisible();
}));

test('old active transfers survive closed limit and active pagination, including a single-value enum',()=>withPage({
  role:'worker',closed:151,pending:true,pendingCount:501,openEnum:'requested',pageCap:200
},async page=>{
  await page.goto(origin);
  await transfersPage(page);
  await expect(page.getByText('Открытые запросы · 501')).toBeVisible();
  await expect(page.getByRole('button',{name:'Получил'})).toHaveCount(1);
  await expect(page.getByRole('button',{name:'Отменить запрос'})).toHaveCount(0);
  await expect(page.locator('#view article')).toHaveCount(651);
  assert.ok(await page.evaluate(()=>fixture.reads.some(read=>read.table==='transfers'&&read.from===400)));
}));

test('request requires recipient, rejects an existing open request and sends at most once while busy',()=>withPage({},async page=>{
  await page.goto(origin);
  await openTool(page);
  await page.getByRole('button',{name:'Передать инструмент'}).click();
  const submit=page.getByRole('button',{name:'Отправить на подтверждение'});
  await submit.click();
  await expect(page.locator('#msg')).toContainText('Выбери получателя');
  await page.locator('#transferRecipient').selectOption('worker');
  await page.evaluate(()=>Promise.all([sendTransfer('tool'),sendTransfer('tool')]));
  await expect(page.getByText('Открытые запросы · 1')).toBeVisible();
  await page.getByRole('button',{name:'Инструменты'}).click();
  await openTool(page);
  await page.getByRole('button',{name:'Передать инструмент'}).click();
  await page.locator('#transferRecipient').selectOption('worker');
  await submit.click();
  await expect(page.locator('#msg')).toContainText('уже есть открытый запрос');
  assert.deepEqual(await page.evaluate(()=>fixture.rpcs),[{name:'request_tool_transfer',
    args:{p_tool_id:'tool',p_recipient_id:'worker',p_notes:null}}]);
  assert.equal(await page.evaluate(()=>fixture.tools[0].holder_id),'admin');
}));

for(const [action,role,name,args,end] of [
  ['Получил','worker','answer_tool_transfer',{p_transfer_id:'pending',p_accept:true},'confirmed'],
  ['Отклонить','worker','answer_tool_transfer',{p_transfer_id:'pending',p_accept:false},'rejected'],
  ['Отменить запрос','admin','cancel_tool_transfer',{p_transfer_id:'pending'},'cancelled']
]){
  test(action+' calls the expected RPC for the appropriate role',()=>withPage({role,pending:true},async page=>{
    await page.goto(origin);
    await transfersPage(page);
    await page.getByRole('button',{name:action}).click();
    await expect(page.getByText('Открытые запросы · 0')).toBeVisible();
    assert.deepEqual(await page.evaluate(()=>fixture.rpcs),[{name,args}]);
    assert.deepEqual(await page.evaluate(()=>[fixture.transfers.find(t=>t.id==='pending').status,fixture.tools[0].holder_id]),
      [end,end==='confirmed'?'worker':'admin']);
  }));
}

test('foreman does not receive another employee’s controls; inactive profile sees login',async()=>{
  await withPage({role:'foreman',pending:true},async page=>{
    await page.goto(origin);
    await openTool(page);
    await expect(page.getByRole('button',{name:'Передать инструмент'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'Добавить'})).toHaveCount(0);
    await transfersPage(page);
    await expect(page.getByText('Открытые запросы · 1')).toBeVisible();
    await expect(page.getByRole('button',{name:'Получил'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'Отменить запрос'})).toHaveCount(0);
  });
  await withPage({inactive:true},async page=>{
    await page.goto(origin);
    await expect(page.getByText('Учётная запись не активна или не имеет доступа.')).toBeVisible();
    await expect(page.locator('#nav')).toBeHidden();
  });
});

test('offline transfer actions are not sent and retry is manual after reconnect',()=>withPage({role:'worker',pending:true},async page=>{
  await page.goto(origin);
  await transfersPage(page);
  await page.context().setOffline(true);
  await expect(page.locator('#connection')).toContainText('Нет сети');
  await page.getByRole('button',{name:'Получил'}).click();
  await expect(page.locator('#msg')).toContainText('Операция не отправлена');
  await page.context().setOffline(false);
  await expect(page.locator('#connection')).toBeHidden();
  assert.equal(await page.evaluate(()=>fixture.rpcs.length),0);
  await page.getByRole('button',{name:'Получил'}).click();
  await expect(page.getByText('Открытые запросы · 0')).toBeVisible();
}));

test('QR queries only its card, supports retry, and catalog limits rendered results',()=>withPage({inventory:125,failQr:true},async page=>{
  await page.goto(origin+'/?tool=VE-000001');
  await expect(page.locator('#msg')).toContainText('Связь прервана');
  await page.evaluate(()=>{fixture.failQr=false});
  await page.getByRole('button',{name:'Повторить загрузку'}).click();
  await expect(page.getByRole('heading',{name:'Лазер'})).toBeVisible();
  assert.deepEqual(await page.evaluate(()=>fixture.reads.filter(r=>r.table==='tools').map(r=>r.kind)),['single']);
  await page.getByRole('button',{name:'Назад',exact:true}).click();
  await expect(page.locator('#cards article')).toHaveCount(60);
  await page.getByRole('button',{name:'Показать ещё'}).click();
  await expect(page.locator('#cards article')).toHaveCount(120);
  await page.locator('#search').fill('Дрель 123');
  await expect(page.locator('#cards article')).toHaveCount(1);
}));

test('a refresh failure keeps the last catalog in memory and allows a retry',()=>withPage({},async page=>{
  await page.goto(origin);
  await expect(page.getByRole('heading',{name:'Инструменты · 1'})).toBeVisible();
  await page.evaluate(()=>{fixture.failCatalog=true});
  await page.getByRole('button',{name:'Инструменты'}).click();
  await expect(page.locator('#msg')).toContainText('Показаны ранее загруженные данные');
  await expect(page.locator('#cards article')).toHaveCount(1);
  await page.evaluate(()=>{fixture.failCatalog=false});
  await page.getByRole('button',{name:'Повторить загрузку'}).click();
  await expect(page.getByRole('button',{name:'Повторить загрузку'})).toHaveCount(0);
  await expect(page.locator('#cards article')).toHaveCount(1);
}));

test('editing a registered card with Enter keeps its registration and rejects stale field edits',()=>withPage({},async page=>{
  await page.goto(origin);
  await openTool(page);
  await page.getByRole('button',{name:'Редактировать'}).click();
  await expect(page.getByRole('button',{name:'Сохранить черновик'})).toHaveCount(0);
  await expect(page.locator('#photopreview')).toBeHidden();
  const model=page.getByLabel('Модель',{exact:true});
  await model.fill('Новая модель');
  await page.evaluate(()=>{fixture.tools[0].category='Из другой вкладки'});
  await model.press('Enter');
  await expect(page.locator('#msg')).toContainText('Сохранено');
  assert.deepEqual(await page.evaluate(()=>fixture.cardWrites),[{model:'Новая модель'}]);
  assert.deepEqual(await page.evaluate(()=>[fixture.tools[0].registration_status,fixture.tools[0].category]),
    ['complete','Из другой вкладки']);

  await openTool(page);
  await page.getByRole('button',{name:'Редактировать'}).click();
  await model.fill('Моя правка');
  await page.evaluate(()=>{fixture.tools[0].model='Другая правка'});
  await page.getByRole('button',{name:'Сохранить изменения'}).click();
  await expect(page.locator('#msg')).toContainText('Карточка изменилась');
  assert.equal(await page.evaluate(()=>fixture.tools[0].model),'Другая правка');
  await expect(page.locator('#writeRecovery')).toBeHidden();
}));

test('service retry and save refresh the cached catalog with its filter intact',()=>withPage({},async page=>{
  await page.goto(origin);
  await page.locator('#maintenanceFilter').selectOption('unset');
  await openTool(page);
  await page.evaluate(()=>{fixture.failService=true});
  await page.getByRole('button',{name:'Состояние и ремонт'}).click();
  await expect(page.getByRole('button',{name:'Повторить загрузку'})).toBeVisible();
  await page.evaluate(()=>{fixture.failService=false});
  await page.getByRole('button',{name:'Повторить загрузку'}).click();
  await page.getByLabel('Новое состояние').selectOption('broken');
  await page.getByLabel('Описание / результат ремонта').fill('Нужна проверка');
  await page.getByRole('button',{name:'Сохранить запись'}).click();
  await expect(page.getByText('Нужна проверка',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Назад',exact:true}).click();
  await page.getByRole('button',{name:'Назад',exact:true}).click();
  await expect(page.locator('#maintenanceFilter')).toHaveValue('unset');
  await expect(page.locator('#cards')).toContainText('Требует ремонта');
}));

test('annual inspection recognizes Russian, Estonian and English names and categories',()=>withPage({
  extraTools:[
    {name:'Пресс‑клещи'},
    {name:'Мультилазер'},
    {name:'Laser'},
    {name:'PRESS JAWS'},
    {name:'Ristlaser'},
    {name:'Presslõuad'},
    {name:'Комплект RU', category:'Лазерные уровни'},
    {name:'Насадка RU', category:'Пресс клещи'},
    {name:'Kit EN', category:'Laser levels'},
    {name:'Attachment EN', category:'Press-jaws'},
    {name:'Komplekt ET', category:'Laserloodid'},
    {name:'Tarvik ET', category:'Presslõuad'},
    {name:'Компрессор', category:'Оборудование'},
    {name:'Compressor jaws'},
    {name:'Назначенная проверка', category:'Press Jaws', service_due:'2000-01-01'},
    {name:'Назначенное ТО без категории', service_due:'2000-01-01'}
  ]
},async page=>{
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin);
  const cards = page.locator('#cards');
  await page.locator('#maintenanceFilter').selectOption('unset');
  await expect(cards.getByRole('heading', {level:3})).toHaveText([
    'Лазер', 'Пресс‑клещи', 'Мультилазер', 'Laser', 'PRESS JAWS', 'Ristlaser', 'Presslõuad', 'Комплект RU',
    'Насадка RU', 'Kit EN', 'Attachment EN', 'Komplekt ET', 'Tarvik ET'
  ]);
  await page.locator('#maintenanceFilter').selectOption('overdue');
  await expect(cards.getByRole('heading', {level:3})).toHaveText([
    'Назначенная проверка', 'Назначенное ТО без категории'
  ]);
  await page.locator('#maintenanceFilter').selectOption('unset');
  await cards.locator('article').filter({has:page.getByRole('heading',{name:'Presslõuad',exact:true})})
    .getByRole('button',{name:'Открыть',exact:true}).click();
  await expect(page.locator('#cardMaintenance')).toHaveText('Назначьте дату ежегодной проверки');
  assert.deepEqual(pageErrors, []);
}));

test('a server page cap keeps all tools visible and old bookmarks open the current QR entry point',()=>withPage({
  inventory:5,allPageCap:2
},async page=>{
  await page.goto(origin+'/index%20(1).html?tool=VE-000001');
  await expect(page).toHaveURL(origin+'/');
  await expect(page.getByRole('heading',{name:'Лазер',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Назад',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Инструменты · 6'})).toBeVisible();
  assert.deepEqual(await page.evaluate(()=>fixture.reads.filter(r=>r.table==='tools'&&r.kind==='range').map(r=>r.from)),
    [0,2,4,6]);
}));

test('manifest and Apple touch icon reference valid PNG assets of the declared size', () => {
  const manifest = JSON.parse(files.get('manifest.webmanifest'));
  const apple = files.get('index.html').toString().match(/rel="apple-touch-icon" sizes="([^"]+)" href="([^"]+)"/);
  for (const {src, sizes} of [...manifest.icons, {src: apple[2], sizes: apple[1]}]) {
    const png = files.get(src);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), sizes);
  }
});

test('changing accounts clears the old profile, photos and editor, even during a session refresh',()=>withPage({},async page=>{
  await page.goto(origin);
  await openTool(page);
  await page.getByRole('button',{name:'Редактировать'}).click();
  await page.evaluate(()=>window.authChanged('TOKEN_REFRESHED',{user:{id:'test'}}));
  await expect(page.locator('#name')).toHaveValue('Лазер');
  await page.evaluate(()=>window.authChanged('SIGNED_IN',{user:{id:'another'}}));
  await expect(page.locator('#nav')).toBeHidden();
  assert.deepEqual(await page.evaluate(()=>[profile,tools.length,fullCards.size,employees.size,editorSnapshot]),[null,0,0,0,null]);
}));

test('deactivation after login stops uploads and card writes',()=>withPage({},async page=>{
  await page.goto(origin);
  await page.getByRole('button',{name:'Добавить инструмент'}).click();
  await page.locator('#photogal').setInputFiles({name:'image.png',mimeType:'image/png',buffer:files.get('icon-180.png')});
  await page.evaluate(()=>{fixture.employee.active=false});
  await page.getByRole('button',{name:'Сохранить черновик'}).click();
  await expect(page.locator('#nav')).toBeHidden();
  assert.deepEqual(await page.evaluate(()=>[fixture.uploadAttempts,fixture.cardWrites.length]),[0,0]);
}));

test('concurrent edits cannot complete a draft without a serial or invalidate warranty dates',()=>withPage({
  extraTools:[{name:'Дрель',registration_status:'draft',purchase_date:'2026-01-01',warranty_until:'2027-01-01'}]
},async page=>{
  await page.goto(origin);
  const edit=async()=>{
    await page.locator('#cards article').last().getByRole('button',{name:'Открыть'}).click();
    await page.getByRole('button',{name:'Редактировать'}).click();
  };
  await edit();
  await page.evaluate(()=>{fixture.tools[1].serial_number=null});
  await page.getByRole('button',{name:'Завершить регистрацию'}).click();
  await expect(page.locator('#msg')).toContainText('Карточка изменилась');
  await page.getByRole('button',{name:'Инструменты'}).click();
  await edit();
  await page.getByText('Покупка, гарантия и обслуживание').click();
  await page.locator('#warranty_until').fill('2026-05-01');
  await page.evaluate(()=>{fixture.tools[1].purchase_date='2026-06-01'});
  await page.getByRole('button',{name:'Сохранить черновик'}).click();
  await expect(page.locator('#msg')).toContainText('Карточка изменилась');
  assert.deepEqual(await page.evaluate(()=>fixture.cardWrites),[]);
}));

test('unidentified incoming tool requires a successful refresh before confirmation',()=>withPage({
  role:'worker',pending:true
},async page=>{
  await page.goto(origin);
  await expect(page.locator('#cards article')).toHaveCount(1);
  await page.evaluate(()=>{fixture.failLabels=true});
  await transfersPage(page);
  await expect(page.getByText('Открытые запросы · 1')).toBeVisible();
  await expect(page.getByRole('button',{name:'Получил'})).toHaveCount(0);
  await page.evaluate(()=>{fixture.failLabels=false});
  await page.getByRole('button',{name:'Обновить'}).click();
  await expect(page.getByRole('button',{name:'Получил'})).toBeVisible();
}));

test('worker accepts a tool and requests its return to the admin, who confirms',()=>withPage({
  role:'worker',pending:true
},async page=>{
  await page.goto(origin);
  await transfersPage(page);
  await page.getByRole('button',{name:'Получил'}).click();
  await expect(page.locator('#msg')).toContainText('Получение подтверждено');
  await page.getByRole('button',{name:'Инструменты'}).click();
  await openTool(page);
  await page.evaluate(()=>{fixture.inactiveRecipient='foreman'});
  await page.getByRole('button',{name:'Передать инструмент'}).click();
  await expect(page.locator('#transferRecipient option')).toHaveCount(2);
  await page.locator('#transferRecipient').selectOption('admin');
  await page.getByRole('button',{name:'Отправить на подтверждение'}).click();
  await expect(page.getByText('Открытые запросы · 1')).toBeVisible();
  assert.equal(await page.evaluate(()=>fixture.tools[0].holder_id),'worker');
  await page.getByRole('button',{name:'Профиль'}).click();
  await page.getByRole('button',{name:'Выйти'}).click();
  await page.evaluate(()=>{fixture.employee={id:'admin',name:'Администратор',role:'admin',active:true};fixture.userId='admin-user'});
  await page.locator('#email').fill('admin@example.test');
  await page.locator('#password').fill('test');
  await page.getByRole('button',{name:'Войти'}).click();
  await transfersPage(page);
  await page.getByRole('button',{name:'Получил'}).click();
  await expect(page.getByText('Открытые запросы · 0')).toBeVisible();
  assert.equal(await page.evaluate(()=>fixture.tools[0].holder_id),'admin');
}));

for(const {engine,device,executablePath} of engines.filter(entry=>entry.device==='iPhone 12')){
  test(engine.name()+' / iPhone · QR login, narrow layout, visible validation and Hilti round trip',async()=>{
    const browser=await engine.launch({executablePath});
    try{
      const page=await newPage(browser,devices[device],{signedOut:true,extraTools:[{name:'Л'.repeat(90)}]});
      await page.setViewportSize({width:320,height:568});
      const fits=async()=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
        [...document.querySelectorAll('nav button')].every(b=>b.scrollWidth<=b.clientWidth)),true);
      await page.goto(origin+'/?tool=VE-000002');
      await expect(page.locator('#email')).toBeVisible();
      assert.equal(await page.evaluate(()=>fixture.reads.length),0);
      await page.locator('#email').fill('test@example.test');
      await page.locator('#password').fill('test');
      await page.getByRole('button',{name:'Войти'}).click();
      await expect(page.getByRole('heading',{name:'VE-000002'})).toBeVisible();
      await fits();
      await page.getByRole('button',{name:'Редактировать'}).click();
      await page.locator('#name').fill('');
      await page.getByRole('button',{name:'Сохранить изменения'}).click();
      await expect(page.locator('#msg')).toContainText('Для завершения');
      await expect(page.locator('#msg')).toBeInViewport();
      await page.getByRole('button',{name:'Назад',exact:true}).click();
      await page.getByRole('button',{name:'Состояние и ремонт'}).click();
      page.on('dialog',dialog=>dialog.accept());
      await page.getByRole('button',{name:'Сдать в сервис Hilti'}).click();
      await expect(page.getByRole('button',{name:'Сдать в сервис Hilti'})).toBeDisabled();
      await page.getByRole('button',{name:'Забрал из сервиса'}).click();
      await expect(page.getByRole('button',{name:'Забрал из сервиса'})).toBeDisabled();
      assert.deepEqual(await page.evaluate(()=>fixture.serviceEvents.map(e=>[e.tool_id,e.status])),[['custom0','working'],['custom0','service']]);
      await page.getByRole('button',{name:'Назад',exact:true}).click();
      await page.getByText('История инструмента',{exact:true}).click();
      await expect(page.locator('.timeline')).toContainText('Сдан в Hilti');
      await expect(page.locator('.timeline')).toContainText('Забран из сервиса, исправен');
      await fits();
    }finally{await browser.close()}
  });
}

test('partial legacy dates preserve history, Tallinn summer time and the 30-day reminder',()=>withPage({
  extraTools:[{name:'Лазер 2',service_due:'2026-07-31',created_at:null},{name:'Лазер 3',service_due:'2026-08-01'}]
},async page=>{
  await page.clock.setFixedTime(new Date('2026-06-30T21:05:00Z'));
  await page.goto(origin);
  await page.locator('#maintenanceFilter').selectOption('soon');
  await expect(page.locator('#cards article')).toHaveCount(1);
  await page.evaluate(()=>{
    fixture.failNames=false;
    fixture.serviceEvents=[
      {id:'a',tool_id:'custom0',status:'working',created_at:'2026-06-30T21:01:02Z',notes:'Осмотр'},
      {id:'b',tool_id:'custom0',status:'broken',created_at:'invalid',notes:'Старая запись'}
    ];
  });
  await openTool(page);
  await page.getByText('История инструмента',{exact:true}).click();
  await expect(page.locator('.timeline li')).toHaveCount(3);
  await expect(page.locator('.timeline time').first()).toContainText(/01\.07\.2026.*00:01:02/);
  await expect(page.locator('.timeline')).toContainText('Старая запись');
  await expect(page.locator('.timeline')).not.toContainText('1970');
  await page.getByRole('button',{name:'Состояние и ремонт'}).click();
  await expect(page.locator('#view')).toContainText('Дата неизвестна');
}));

test('a repeated page cannot leave the catalog loading indefinitely',()=>withPage({},async page=>{
  await page.goto(origin);
  await expect(page.locator('#cards article')).toHaveCount(1);
  const result=await page.evaluate(async()=>{
    let calls=0;
    try{
      await allRows(()=>({range:async()=>({data:++calls<=3?[{id:'one'}]:[]})}));
      return 'unexpected success';
    }catch{return calls}
  });
  assert.equal(result,2);
}));

test('discarding an unreadable replacement preserves existing photos and unsaved edits',()=>withPage({pictures:true},async page=>{
  await page.goto(origin);
  await openTool(page);
  await page.getByRole('button',{name:'Редактировать'}).click();
  await page.locator('#model').fill('Сохранить правку');
  await page.locator('#photogal').setInputFiles({name:'broken.jpg',mimeType:'image/jpeg',buffer:Buffer.from('bad')});
  const save=page.getByRole('button',{name:'Сохранить изменения'});
  await save.click();
  await expect(page.locator('#photoupload')).toContainText('замените');
  await page.getByRole('button',{name:'Отменить выбор · Фото инструмента'}).click();
  await save.click();
  await expect(page.locator('#msg')).toContainText('Сохранено');
  const data=await page.evaluate(()=>fixture);
  assert.deepEqual(data.cardWrites,[{model:'Сохранить правку'}]);
  assert.deepEqual([data.tools[0].photo_path,data.tools[0].label_photo_path],['fixture/tool.jpg','fixture/label.jpg']);
  assert.equal(data.uploadAttempts,0);
  assert.deepEqual(data.removed,[]);
}));
