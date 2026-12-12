import { chromium, type APIResponse, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runMerchantRightsPage } from './merchantRights';
import { runMerchantRights } from './merchantRights';
import * as shopSession from './doudianSession';
import type { MerchantRightsProgress, MerchantRightsResult } from '../shared/merchantRights';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

it.each([
  { name: '首页有请登录链接仍可搜图，两款复用一个首页', login: 'link' },
  { name: '首页登录框只提示一次，登录后继续', login: 'home' },
  { name: '结果页登录后继续原搜索', login: 'search' },
  { name: '详情页延迟跳登录，扫码后回首页再恢复原商品', login: 'detail' },
  { name: '详情登录后返回原链接，重新打开参数', login: 'params' },
  { name: '详情登录后返回错误商品，暂停且不申诉', login: 'wrong' },
  { name: '点击搜索时弹出登录框，验证后继续查原图', login: 'click' },
  { name: '点击搜同款时跳登录，验证后重开上传面板', login: 'upload' },
  { name: '搜索登录回到首页，重新搜原商品一次', login: 'searchHome' },
  { name: '等待登录时停止，不推进商品进度', login: 'stop' },
  { name: '关闭登录页时保留当前商品', login: 'close' },
  { name: '满额不查款', used: 400, blockedSearch: false, hiddenParams: false, existingFirstPage: false },
  { name: '同页两个规格只剩一个名额，不全选也不超额', used: 399, partial: true, blockedSearch: false, hiddenParams: false, existingFirstPage: false },
  { name: '最后一份额度用完，次日继续同款未做的规格', used: 399, blockedSearch: false, hiddenParams: false, existingFirstPage: false },
  { name: '最后一款最后一份额度，保存下一页', used: 399, blockedSearch: false, hiddenParams: false, existingFirstPage: true },
  { name: '斐乐只选本品牌旗舰店，11 位去尾后搜索', blockedSearch: false, hiddenParams: false, existingFirstPage: false, fila: true },
  { name: '正常搜图', blockedSearch: false, hiddenParams: false, existingFirstPage: false },
  { name: '搜索按钮阻塞后继续下一款', blockedSearch: true, hiddenParams: false, existingFirstPage: false },
  { name: '隐藏的重复参数不影响读取可见款号', blockedSearch: false, hiddenParams: true, existingFirstPage: false },
  { name: '不筛选，跳过第一页已有同款后处理第二页待申诉SKU', blockedSearch: false, hiddenParams: false, existingFirstPage: true }
])('完整本地流程：$name，连续SKU页、多款号跳过且关闭自建查款页', async ({ blockedSearch = false, hiddenParams = false, existingFirstPage = false, fila = false, used = 26, partial = false, login = '' }) => {
  const expectedStyle = fila ? 'F12M421101' : '896209';
  const context = await browser.newContext();
  context.setDefaultTimeout(1000);
  const page = await context.newPage();
  page.setDefaultTimeout(2000);
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const results: MerchantRightsResult[] = [];
  const managementQueries: string[] = [];
  let searchCount = 0;
  const homes = new Set<Page>();
  function expectHomeKept() {
    const home = [...homes][0];
    expect(home?.isClosed()).toBe(false);
    expect(context.pages()).toEqual([page, home]);
    expect(shopSession.findReusablePage([home], page.url())).toBeUndefined();
    expect(shopSession.findReusablePage([page], shopSession.TAOBAO_HOME)).toBeUndefined();
  }
  let challenged = false;
  const controller = new AbortController();
  const prompts: string[] = [];
  const progress: MerchantRightsProgress[] = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    let html = '';
    if (url.hostname === 'fxg.jinritemai.com' && url.pathname.includes('/rights')) {
      html = `<div class="taskCard-test">上架品牌同款<button onclick="document.querySelector('#list').hidden=false">去完成</button></div>
      <div id="list" hidden><input placeholder="请输入商品名称" value="小冰熊" oninput="window.searchChanges.push(this.value)"><div role="region" aria-label="商品列表"><article><img src="https://p11.byteimg.com/a.png">斯凯奇小冰熊鞋<button onclick="openSku(0)">查看SKU</button></article><article><img src="https://p11.byteimg.com/b.png">斯凯奇多款号鞋<button onclick="openSku(1)">查看SKU</button></article></div><ul><li title="下一页"><button disabled>right</button></li></ul></div><div id="sku"></div><div id="modal"></div><div id="filter"></div>
      <span>可批量申诉该商品下无同款SKU，今日申诉额度：<b id="used">${used}</b> / 400</span>
      <script>
      window.sent=[];window.searchChanges=[];window.filterCount=0;let product=0,number=1;const statuses={};
      function openSku(p){product=p;number=1;document.querySelector('#list').hidden=true;render()}
      function render(){const id=number===1?'100':'101';const spec=number===1?'36/荔枝气泡冰/OFWT':'39/荔枝气泡冰/OFWT';const existing=${existingFirstPage}&&number===1;
      document.querySelector('#sku').innerHTML='<button onclick="back()">返回商品详情</button><select role="combobox" aria-label="SKU同款状态" onchange="window.filterCount++"><option value="">有无同款</option><option>无同款</option></select><section><img src="https://p11.byteimg.com/a.png"></section><div role="region" aria-label="SKU列表" aria-busy="false"><article aria-label="SKU '+id+'">'+spec+'<br>'+(existing?'有同款可售':'无同款')+'<br>'+(statuses[product+':'+id]||'未申诉')+'<input type="checkbox" aria-label="选择 SKU '+id+'" '+(existing||statuses[product+':'+id]?'disabled':'')+'></article></div><input type="checkbox" aria-label="全选当前页可申诉SKU"><button onclick="batch()">批量申诉</button><ul data-testid="sku-pagination"><li title="1" class="'+(number===1?'aurora-pagination-item-active':'')+'" onclick="number=1;render()">1</li><li title="2" class="'+(number===2?'aurora-pagination-item-active':'')+'" onclick="number=2;render()">2</li><li title="下一页"><button aria-label="right" '+(number===2?'disabled':'')+' onclick="number=2;render()">right</button></li></ul>'}

      function back(){document.querySelector('#sku').innerHTML='';document.querySelector('#list').hidden=false}
      function batch(){const id=number===1?'100':'101';const spec=number===1?'36/荔枝气泡冰/OFWT':'39/荔枝气泡冰/OFWT';document.querySelector('#modal').innerHTML='<div role="group" aria-label="SKU '+id+'">'+spec+'<button role="combobox" aria-label="SKU '+id+' 同款商品" onclick="searchProduct()">请选择商品</button><select role="combobox" aria-label="SKU '+id+' 同款规格"><option value="">请选择</option><option>荔枝气泡冰/OFWT(乳白色)/${existingFirstPage ? '39' : '36'}</option></select></div><div id="search"></div><button id="send">提交申诉</button><button id="cancel">取 消</button>';document.querySelector('#send').onclick=()=>submitSku(id);document.querySelector('#cancel').onclick=()=>document.querySelector('#modal').innerHTML=''}
      function searchProduct(){document.querySelector('#search').innerHTML='<input aria-label="搜索商品名称/商品ID"><div id="option" hidden class="aurora-select-item-option">本店小冰熊 20001</div>';document.querySelector('#search input').oninput=()=>document.querySelector('#option').hidden=false;document.querySelector('#option').onclick=()=>document.querySelector('#search').innerHTML=''}
      function submitSku(id){window.sent.push(id);statuses[product+':'+id]='申诉中';number=1;document.querySelector('#modal').innerHTML='';render()}
      </script>`;
    } else if (url.hostname === 'www.taobao.com') {
      homes.add(route.request().frame().page());
      // Taobao has a hidden file input. Upload must not depend on opening an OS chooser.
      html = `<button onclick="document.querySelector('#upload').hidden=false">搜同款</button><div id="upload" hidden><button disabled>上传图片</button><input id="image-search-custom-file-input" type="file" style="display:none" onchange="document.querySelector('#ready').hidden=false"><div id="ready" hidden class="image-search-success-wrapper-active"><button ${blockedSearch ? 'disabled' : ''} onclick="window.open('https://s.taobao.com/search')">搜索</button></div></div>`;
      if (login === 'link') html += '<a>亲，请登录</a>';
      if (login === 'upload' && !challenged) {
        challenged = true;
        html += `<script>document.querySelector('button').onclick=()=>location.href='https://login.taobao.com/'</script>`;
      }
      if (login === 'click' && !challenged) {
        challenged = true;
        html += `<dialog>扫码登录</dialog><script>document.querySelector('#ready button').onclick=()=>document.querySelector('dialog').showModal()</script>`;
      }
      if (login === 'home' && !challenged) {
        challenged = true;
        html += '<dialog open><iframe src="https://login.taobao.com/"></iframe></dialog>';
      }
    } else if (url.hostname === 'login.taobao.com') {
      html = '<p>扫码登录</p>';
    } else if (url.hostname === 's.taobao.com') {
      if (['search', 'searchHome'].includes(login) && !challenged) {
        challenged = true;
        return route.fulfill({ status: 302, headers: { location: 'https://login.taobao.com/' } });
      }
      searchCount++;
      html = `<a id="item_id_123" href="https://detail.tmall.com/item.htm?id=${searchCount}">斯凯奇小冰熊 skechers官方旗舰店</a><a id="item_id_456" href="https://detail.tmall.com/item.htm?id=${searchCount + 10}">FILA官方旗舰店</a>`;
    } else if (url.hostname === 'detail.tmall.com') {
      html = `${hiddenParams ? '<div hidden><button>参数</button><p>货号</p><p>111111</p></div>' : ''}<button>参数</button><p>${fila ? '货号（产品型号）' : '货号'}</p><p>${({ '1': '896209', '2': '117685/118330', '11': 'F12M421101A', '12': 'F12M421101A/F12M421101B' } as Record<string, string>)[url.searchParams.get('id')!]}</p><div class="skuOptionsArea">荔枝气泡冰/OFWT(乳白色)</div>`;
      if (login === 'params') html = `<button onclick="document.querySelector('section').hidden=false">参数</button><section hidden>${html}</section>`;
      if (['detail', 'params', 'wrong', 'stop', 'close'].includes(login) && !challenged) {
        challenged = true;
        html = '<button>参数</button><script>setTimeout(()=>location.href="https://login.taobao.com/",100)</script>';
      }
    } else if (url.hostname === 'fxg.jinritemai.com' && url.pathname === '/ffa/g/list') {
      managementQueries.push(url.href);
      html = `<button role="tab" aria-selected="true">售卖中</button><input placeholder="请输入货号"><button onclick="history.replaceState({},'',location.pathname+'?sov_category_property_artnumber='+document.querySelector('input').value);document.querySelector('#rows').hidden=false">查询</button><table id="rows" hidden><tr><td></td><td>本店小冰熊<br>ID：20001<br>货号：${expectedStyle}</td><td>399</td><td>100</td><td>84<br>好评</td></tr><tr><td></td><td>另一个链接<br>ID：20002<br>货号：${expectedStyle}</td><td>399</td><td>100</td><td>3</td></tr></table>`;
    } else { await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('image') }); return; }
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
  });
  // The original signed image download is the only non-browser HTTP boundary.
  vi.spyOn(page.request, 'get').mockResolvedValue({ ok: () => true, body: async () => Buffer.from('image') } as APIResponse);
  try {
    await page.goto('https://fxg.jinritemai.com/ffa/growth-merchant/rights');
    if (login === 'link') {
      const manual = await context.newPage();
      await manual.goto('https://www.taobao.com/?from=login');
    }
    if (used >= 399) {
      const checkpoints: MerchantRightsProgress[] = [];
      const input = { shopId: 'fixture-shop', brand: 'skechers' } as const;
      const run = (progress?: MerchantRightsProgress) => runMerchantRightsPage(page, input, {
        progress, onCheckpoint: p => checkpoints.push(p), onResult: r => results.push(r)
      });
      if (partial) await page.evaluate(() => {
        const open = document.querySelector('#list article button')!;
        open.addEventListener('click', () => {
          document.querySelector('[aria-label="SKU列表"]')!.insertAdjacentHTML('beforeend',
            '<article aria-label="SKU 102">37/乳白色<br>无同款<br>未申诉<input type="checkbox" aria-label="选择 SKU 102"></article>');
          document.querySelector('[aria-label="全选当前页可申诉SKU"]')!.addEventListener('change', () => { document.body.dataset.all = 'true'; });
          document.querySelector('#sku button[onclick="batch()"]')!.addEventListener('click', () => {
            document.body.dataset.selected = Array.from(document.querySelectorAll('article input:checked')).map(el => el.getAttribute('aria-label')).join(',');
          });
        });
      });
      if (existingFirstPage) await page.evaluate(() => {
        document.querySelector('#list article:last-child')!.remove();
        document.querySelector('#list ul')!.outerHTML = '<ul class="aurora-pagination"><li title="40" class="aurora-pagination-item-active">40</li><li title="下一页"><button>right</button></li></ul>';
      });
      await expect(run()).rejects.toThrow('400/400');
      if (used === 399) expectHomeKept();
      expect(searchCount).toBe(400 - used);
      expect(results.map(r => r.status)).toEqual(used === 400 ? [] : ['success']);
      expect(checkpoints.at(-1)).toMatchObject({ page: existingFirstPage ? 41 : 1, index: 0 });
      if (partial) {
        expect(await page.locator('body').getAttribute('data-selected')).toBe('选择 SKU 100');
        expect(await page.locator('body').getAttribute('data-all')).toBeNull();
        expect(checkpoints.at(-1)?.handledSkuIds).toEqual(['100']);
        return;
      }
      if (used === 399 && !existingFirstPage) {
        expect(checkpoints.at(-1)?.handledSkuIds).toEqual(['100']);
        await page.locator('#used').evaluate(e => { e.textContent = '0'; });
        searchCount = 0;
        await run(checkpoints.at(-1));
        expect(results[1]).toMatchObject({ sku: '39/荔枝气泡冰/OFWT', status: 'skipped' });
        expect(await page.evaluate(() => (window as unknown as { sent: string[] }).sent)).toEqual(['100']);
      }
      if (used === 400) expect(context.pages()).toEqual([page]);
      else {
        expectHomeKept();
        expect(homes.size).toBe(1);
      }
      return;
    }
    const run = runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: fila ? 'fila' : 'skechers' }, {
      signal: controller.signal, onCheckpoint: p => progress.push(p), onResult: r => results.push(r),
      onStep: message => {
        if (!message.includes('登录')) return;
        prompts.push(message);
        if (login === 'stop' || login === 'link') controller.abort();
        if (prompts.length !== 1) return;
        const current = context.pages().at(-1)!;
        if (login === 'close') void current.close();
        else {
          const target = login === 'search' ? 'https://s.taobao.com/search' :
            login === 'params' || login === 'wrong' ? 'https://detail.tmall.com/item.htm?id=' + (login === 'params' ? '1' : '2') : 'https://www.taobao.com/';
          setTimeout(() => void current.goto(target).catch(() => {}), 750);
        }
      }
    });
    if (['stop', 'close', 'wrong'].includes(login)) {
      await expect(run).rejects.toThrow(login === 'stop' ? '已停止' : '已暂停');
      expect(progress.at(-1)).toEqual(progress[0]);
      expect(progress[0]).toMatchObject({ index: 0, productTitle: expect.stringContaining('斯凯奇小冰熊鞋') });
      expect(results).toEqual([]);
      expect(searchCount).toBe(1);
      expectHomeKept();
      return;
    }
    await run;
    expect(prompts).toHaveLength(login && login !== 'link' ? 1 : 0);
    if (login !== 'detail' && login !== 'searchHome') expect(homes.size).toBe(1);
    expect(pageErrors).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { filterCount: number }).filterCount)).toBe(0);
    if (blockedSearch) {
      expect(results).toMatchObject([
        { status: 'failed', message: expect.stringContaining('淘宝搜图未打开结果页') },
        { status: 'failed', message: expect.stringContaining('淘宝搜图未打开结果页') }
      ]);
      expect(searchCount).toBe(0);
      expectHomeKept();
      expect(browser.isConnected()).toBe(true);
      return;
    }
    expect(results).toMatchObject(existingFirstPage ? [
      { style: expectedStyle, sku: '39/荔枝气泡冰/OFWT', status: 'success' },
      { status: 'skipped', message: expect.stringContaining('多个款号') }
    ] : [
      { style: expectedStyle, sku: '36/荔枝气泡冰/OFWT', status: 'success' },
      { style: expectedStyle, sku: '39/荔枝气泡冰/OFWT', status: 'skipped' },
      { status: 'skipped', message: expect.stringContaining('多个款号') }
    ]);
    expect(await page.evaluate(() => (window as unknown as { sent: string[] }).sent)).toEqual([existingFirstPage ? '101' : '100']);
    expect(await page.getByPlaceholder('请输入商品名称', { exact: true }).inputValue()).toBe('');
    expect(await page.evaluate(() => (window as unknown as { searchChanges: string[] }).searchChanges)).toEqual(['']);
    expect(managementQueries).toHaveLength(1);
    expectHomeKept();
  } finally { await context.close(); }
}, 25_000);

it('全部SKU本月已申诉时不等待不存在的全选框，不搜图、不重提，返回商品列表', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(300);
  const results: MerchantRightsResult[] = [];
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  const download = vi.spyOn(page.request, 'get').mockResolvedValue({ ok: () => true, body: async () => Buffer.from('image') } as APIResponse);
  try {
    await page.setContent(`<div class="taskCard-test">上架品牌同款<button onclick="this.dataset.clicked='true'">去完成</button></div>
      <div role="region" aria-label="商品列表"><article><img src="https://p11.byteimg.com/a.png"><p>斯凯奇小冰熊鞋</p><button onclick="document.querySelector('#sku').hidden=false">查看SKU</button></article></div>
      <div id="sku" hidden><button onclick="document.querySelector('#sku').hidden=true">返回商品详情</button><section><img src="https://p11.byteimg.com/a.png"></section>
      <div role="region" aria-label="SKU列表"><article aria-label="SKU 100">36/荔枝气泡冰/OFWT 无同款 申诉成功<input type="checkbox" disabled></article></div>
      <p>该商品下的所有无同款SKU本月已申诉，每个SKU每月限1次</p><button disabled>批量申诉</button></div>`, { waitUntil: 'domcontentloaded' });
    await runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, { onResult: r => results.push(r) });
    expect(results).toMatchObject([{ status: 'skipped', message: expect.stringContaining('本月已申诉') }]);
    expect(download).not.toHaveBeenCalled();
    expect(context.pages()).toEqual([page]);
    expect(await page.getByRole('button', { name: '返回商品详情', exact: true }).isVisible()).toBe(false);
    expect(await page.getByRole('button', { name: '去完成', exact: true }).getAttribute('data-clicked')).toBeNull();
  } finally { await context.close(); }
});

it.each([false, true])('每页五个商品逐个检查后才翻页，翻页共用缩略图：%s', async repeatedImages => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(500);
  const titles = ['斯凯奇登山鞋', '斯凯奇纵云跑步鞋', '斯凯奇单肩包', '斯凯奇健步鞋', '斯凯奇羽绒服', '下一页斯凯奇休闲鞋', '下一页斯凯奇长裤', '下一页斯凯奇卫衣', '下一页斯凯奇背包', '下一页斯凯奇外套'];
  const results: MerchantRightsResult[] = [];
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  try {
    await page.setContent(`<div role="region" aria-label="商品列表"></div><ul class="aurora-pagination"></ul><div id="sku"></div><script>
      const titles=${JSON.stringify(titles)};window.events=[];
      function render(n){
        const items=n===1?titles.slice(0,5):titles.slice(5);
        document.querySelector('[aria-label="商品列表"]').innerHTML=items.map((title,i)=>'<article><img src="https://p11.byteimg.com/'+(${repeatedImages}?1:n)+'-'+i+'.png"><p>'+title+'</p><button onclick="openSku('+titles.indexOf(title)+')">查看SKU</button></article>').join('');
        document.querySelector('ul').innerHTML='<li class="aurora-pagination-item-active" title="'+n+'">'+n+'</li><li title="下一页"><button '+(n===2?'disabled':'')+' onclick="nextPage()">right</button></li>';
      }
      function nextPage(){window.events.push('翻页');render(2)}
      function back(){document.getElementById('sku').replaceChildren()}
      function openSku(i){window.events.push(titles[i]);document.querySelector('#sku').innerHTML='<button onclick="back()">返回商品详情</button><div role="region" aria-label="SKU列表"><article aria-label="SKU '+i+'">均码/黑色 无同款 申诉中</article></div>'}
      render(1);
      </script>`, { waitUntil: 'domcontentloaded' });
    await runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, { onResult: r => results.push(r) });
    expect(await page.evaluate(() => (window as unknown as { events: string[] }).events)).toEqual([...titles.slice(0, 5), '翻页', ...titles.slice(5)]);
    expect(results.map(r => r.title)).toEqual(titles);
    expect(new Set(results.map(r => r.id)).size).toBe(titles.length);
    expect(results.every(r => r.status === 'skipped' && r.message.includes('已申诉'))).toBe(true);
    expect(context.pages()).toEqual([page]);
  } finally { await context.close(); }
});

it('不操作筛选，检查全部SKU页均无可申诉项后跳过，不搜索淘宝', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(300);
  const results: MerchantRightsResult[] = [];
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  const download = vi.spyOn(page.request, 'get').mockResolvedValue({ ok: () => true, body: async () => Buffer.from('image') } as APIResponse);
  try {
    await page.setContent(`<div role="region" aria-label="商品列表"><article><img src="https://p11.byteimg.com/a.png"><p>斯凯奇鞋</p><button onclick="document.querySelector('#sku').hidden=false">查看SKU</button></article></div>
      <div id="sku" hidden><button onclick="document.querySelector('#sku').hidden=true">返回商品详情</button>
      <select role="combobox" aria-label="SKU同款状态" onchange="window.filters++"><option value="">有无同款</option><option>无同款</option></select>
      <div id="rows" role="region" aria-label="SKU列表"></div><ul data-testid="sku-pagination"></ul></div>
      <script>window.visited=[];window.filters=0;function render(n){window.visited.push(n);document.querySelector('#rows').innerHTML='<article aria-label="SKU '+n+'">'+(35+n)+'/白色 有同款可售<input type="checkbox" disabled></article>';document.querySelector('ul').innerHTML='<li class="aurora-pagination-item-active" title="'+n+'">'+n+'</li><li title="2" onclick="render(2)">2</li><li><button aria-label="right" '+(n===2?'disabled':'')+' onclick="render(2)">right</button></li>'}render(1)</script>`, { waitUntil: 'domcontentloaded' });
    await runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, { onResult: r => results.push(r) });
    expect(results).toMatchObject([{ status: 'skipped', message: expect.stringContaining('无同款') }]);
    expect(download).not.toHaveBeenCalled();
    expect(await page.evaluate(() => (window as unknown as { visited: number[] }).visited)).toEqual([1, 2]);
    expect(await page.evaluate(() => (window as unknown as { filters: number }).filters)).toBe(0);
    expect(context.pages()).toEqual([page]);
  } finally { await context.close(); }
});


it('一款里任意SKU已申诉就整款跳过，未申诉的也不补做，直接下一款', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(300);
  const results: MerchantRightsResult[] = [];
  const checkpoints: Array<{ page: number; index: number; productId: string }> = [];
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  const download = vi.spyOn(page.request, 'get').mockResolvedValue({ ok: () => true, body: async () => Buffer.from('image') } as APIResponse);
  try {
    await page.setContent(`<div role="region" aria-label="商品列表"><article><img src="https://p11.byteimg.com/a.png"><p>第一款鞋</p><button onclick="openSku('第一款鞋')">查看SKU</button></article><article><img src="https://p11.byteimg.com/b.png"><p>第二款鞋</p><button onclick="openSku('第二款鞋')">查看SKU</button></article></div><div id="sku"></div>
    <script>window.opened=[];function back(){document.getElementById('sku').replaceChildren()}function openSku(name){window.opened.push(name);document.querySelector('#sku').innerHTML='<button onclick="back()">返回商品详情</button><div role="region" aria-label="SKU列表"><article aria-label="SKU 100">36/乳白色 无同款 未申诉<input type="checkbox"></article><article aria-label="SKU 101">37/乳白色 无同款 申诉中<input type="checkbox" disabled></article></div>'}</script>`, { waitUntil: 'domcontentloaded' });
    const controller = new AbortController();
    await expect(runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, {
      signal: controller.signal, onCheckpoint: p => checkpoints.push(p),
      onStep: message => { if (message.startsWith('读取商品：')) { controller.abort(); throw new Error('中断本条测试'); } }
    })).rejects.toThrow('中断本条测试');
    expect(checkpoints.at(-1)).toMatchObject({ page: 1, index: 0 });
    await runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, { progress: checkpoints.at(-1), onCheckpoint: p => checkpoints.push(p), onResult: r => results.push(r) });
    expect(results).toMatchObject([{ title: '第一款鞋', status: 'skipped', message: expect.stringContaining('整款跳过') }, { title: '第二款鞋', status: 'skipped', message: expect.stringContaining('整款跳过') }]);
    expect(download).not.toHaveBeenCalled();
    expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual(['第一款鞋', '第二款鞋']);
    expect(context.pages()).toEqual([page]);
    expect(checkpoints.at(-1)).toMatchObject({ page: 1, index: 2, productId: '' });
  } finally { await context.close(); }
});

it('手动指定第 40 页时等商品列表刷新，从第一款开始，超出范围不处理任何款', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const checkpoints: MerchantRightsProgress[] = [];
  const input = { shopId: 'fixture-shop', brand: 'fila' } as const;
  try {
    await page.setContent(`<div role="region" aria-label="商品列表"><article>旧商品<button>查看SKU</button></article></div>
      <ul class="aurora-pagination"><li title="1" class="aurora-pagination-item-active">1</li>
      <li title="40" onclick="go(this)">40</li><li title="下一页"><button disabled>right</button></li></ul><div id="sku"></div>
      <script>
      function go(item) {
        document.querySelector('li').className='';item.className='aurora-pagination-item-active';
        setTimeout(()=>document.querySelector('[aria-label="商品列表"]').innerHTML=['第一款','第二款'].map(name=>'<article><p>'+name+'</p><button onclick="openSku()">查看SKU</button></article>').join(''),200);
      }
      function openSku(){document.getElementById('sku').innerHTML='<button onclick="this.parentNode.replaceChildren()">返回商品详情</button><div role="region" aria-label="SKU列表"><article aria-label="SKU 1">XL/黑色 无同款 申诉中</article></div>'}
      </script>`);
    const results: string[] = [];
    const options = { progress: { page: 1, index: 0, productId: 'old' },
      onCheckpoint: (p: MerchantRightsProgress) => checkpoints.push(p), onResult: (r: MerchantRightsResult) => results.push(r.title) };
    await expect(runMerchantRightsPage(page, { ...input, startPage: 41 }, options)).rejects.toThrow('共 40 页');
    expect(checkpoints).toEqual([]);
    await runMerchantRightsPage(page, { ...input, startPage: 40 }, options);
    expect(checkpoints[0]).toMatchObject({ page: 40, index: 0, productTitle: '第一款' });
    expect(results).toEqual(['第一款', '第二款']);
  } finally { await context.close(); }
});

it.each([4, 9, 41])('恢复第%s页下一款位置，按商品标识定位，不重做第一页或同页前面的商品', async targetPage => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(500);
  const results: MerchantRightsResult[] = [];
  const saved: unknown[] = [];
  const { createHash } = await import('node:crypto');
  const productId = createHash('sha256').update('https://p11.byteimg.com/next.png').digest('hex').slice(0, 16);
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  try {
    await page.setContent(`<div role="region" aria-label="商品列表" aria-busy="true" style="min-height:20px"></div><ul class="aurora-pagination"></ul><div id="sku"></div><script>
      function back(){document.getElementById('sku').replaceChildren()}
      function openSku(){document.querySelector('#sku').innerHTML='<button onclick="back()">返回商品详情</button><div role="region" aria-label="SKU列表"><article aria-label="SKU 1">XL/黑色 无同款 申诉中</article></div>'}
      function render(n){window.number=n;const items=n===1?[['第一页服装','old']]:[['新插入服装','inserted'],['已做过服装','done'],['下一款服装','next'],['后续服装','after']];document.querySelector('[aria-label="商品列表"]').innerHTML=items.map(([name,id])=>'<article><img src="https://p11.byteimg.com/'+id+'.png"><p>'+name+'</p><button onclick="openSku()">查看SKU</button></article>').join('');
      const nums=n===1?[1,4,47]:[1,n,n+3,47];document.querySelector('ul').innerHTML=[...new Set(nums)].map(i=>'<li title="'+i+'" class="aurora-pagination-item '+(i===n?'aurora-pagination-item-active':'')+'" onclick="render('+i+')">'+i+'</li>').join('')+(n<41?'<li class="aurora-pagination-jump-next" title="向后 5 页" onclick="render('+(n+5)+')">•••</li>':'')+'<li title="下一页"><button disabled>right</button></li>';document.querySelector('[aria-label="商品列表"]').setAttribute('aria-busy','false')}setTimeout(()=>render(1),150);
      </script>`, { waitUntil: 'domcontentloaded' });
    await runMerchantRightsPage(page, { shopId: 'fixture-shop', brand: 'skechers' }, {
      progress: targetPage === 41 ? { page: 41, index: 0, productId: '' } :
        { page: targetPage, index: 1, productId: targetPage === 9 ? 'old-thumbnail-id' : productId, productTitle: '下一款服装' },
      onCheckpoint: p => saved.push(p), onResult: r => results.push(r)
    });
    expect(results.map(r => r.title)).toEqual(targetPage === 41 ? ['新插入服装', '已做过服装', '下一款服装', '后续服装'] : ['下一款服装', '后续服装']);
    expect(await page.evaluate(() => (window as unknown as { number: number }).number)).toBe(targetPage);
    expect(saved.at(-1)).toMatchObject({ page: targetPage, index: 4, productId: '' });
  } finally { await context.close(); }
});

it('连续启动商家权益复用同一页，退出遗留SKU弹层后继续，结束不关闭页面', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(500);
  await context.route('**/*', route => route.fulfill({ status: 200, body: '' }));
  const profile = { shopId: 'fixture-shop', profilePath: 'test', cookiePath: 'test', status: 'active' as const, lastCheckedAt: null };
  const open = vi.spyOn(shopSession, 'openDoudianShopPage').mockResolvedValue({ page, reused: true });
  try {
    await page.setContent(`<div role="region" aria-label="商品列表"><article><img src="https://p11.byteimg.com/a.png"><p>测试鞋</p><button onclick="document.querySelector('#sku').hidden=false">查看SKU</button></article></div>
      <div id="sku"><button onclick="document.querySelector('#sku').hidden=true">返回商品详情</button><div role="region" aria-label="SKU列表"><article aria-label="SKU 1">36/白色 无同款 申诉成功</article></div></div>`, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 2; i++) await runMerchantRights(profile, { shopId: 'fixture-shop', brand: 'skechers' });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls.every(call => call[2]?.newPage !== true)).toBe(true);
    expect(context.pages()).toEqual([page]);
    expect(page.isClosed()).toBe(false);
    expect(await page.getByRole('button', { name: '返回商品详情', exact: true }).isVisible()).toBe(false);
  } finally { open.mockRestore(); await context.close(); }
});
