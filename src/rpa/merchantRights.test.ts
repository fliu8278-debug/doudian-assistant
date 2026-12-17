import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { matchMerchantSpec } from '../shared/merchantRights';
import { closeMerchantObstructions, matchCurrentAppeal, submitMerchantSkuBatch } from './merchantRights';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

it('自动匹配等选完商品才填，尊重手动清空，换款或重开弹窗后继续，永不提交', async () => {
  const page = await browser.newPage();
  const poll = () => matchCurrentAppeal([page], { autoFill: true, submit: true });
  try {
    expect(await poll()).toEqual([]);
    await page.setContent(`<div role="dialog">批量申诉
      <div role="group" aria-label="SKU 31"><div>37/黑色/BBK</div>
        <select id="product" aria-label="SKU 31 同款商品"><option value="">请选择</option>
          <option>斯凯奇女鞋</option><option>SKECHERS运动鞋</option></select>
        <select id="spec" aria-label="SKU 31 同款规格"><option value="">请选择</option>
          <option>全黑/BBK/37</option><option>全黑/BBK/38</option></select></div>
      <button onclick="document.body.dataset.sent='1'">确认申诉</button></div>
      <article aria-label="SKU 31">未申诉</article>`);
    const product = page.locator('#product');
    const spec = page.locator('#spec');
    expect(await poll()).toEqual([]);
    await product.selectOption('斯凯奇女鞋');
    await spec.evaluate(e => e.setAttribute('disabled', ''));
    expect(await poll()).toEqual([]);
    await spec.evaluate(e => e.removeAttribute('disabled'));
    expect((await poll())[0].status).toBe('matched');
    expect(await spec.inputValue()).toBe('全黑/BBK/37');
    await spec.selectOption('');
    expect(await poll()).toEqual([]);
    expect(await spec.inputValue()).toBe('');
    await product.selectOption('SKECHERS运动鞋');
    expect((await poll())[0].status).toBe('matched');
    await page.getByRole('dialog').evaluate(e => e.setAttribute('hidden', ''));
    expect(await poll()).toEqual([]);
    await page.locator('[role="dialog"]').evaluate(e => e.removeAttribute('hidden'));
    await spec.selectOption('');
    expect((await poll())[0].status).toBe('matched');
    expect(await page.locator('body').getAttribute('data-sent')).toBeNull();
  } finally { await page.close(); }
});

it('等用户选完所有商品才填空规格，人工已选规格有冲突时保留且整批不提交', async () => {
  const page = await browser.newPage();
  try {
    const rows = ['19码 内长11.5cm/斐乐白', '20码 内长12.0cm/斐乐白', '18码/浪漫紫', '19码/浪漫紫', '19码/斐乐白'];
    await page.setContent(`<div role="dialog"><h2>批量申诉</h2>${rows.map((spec, i) => `
      <div role="group" aria-label="SKU ${i}"><span>${spec}</span><div>无同款</div>
        <select aria-label="SKU ${i} 同款商品"><option value="${i === 4 ? '' : i}">${i === 4 ? '请选择同款商品' : '斐乐童鞋'}</option><option value="chosen">FILAKIDS童鞋</option></select>
        <select aria-label="SKU ${i} 同款规格"><option value="">请选择同款规格</option>
          <option>斐乐白/19</option><option ${i === 2 ? 'selected' : ''}>手动选择/18</option>
          <option>浪漫紫/19</option><option>浪漫紫/19码</option></select>
      </div>`).join('')}<button>确认申诉</button><button>取消</button></div>
      <script>document.addEventListener('click',e=>{if(e.target.closest('button'))document.body.dataset.clicked='1'})</script>`);
    const products = page.locator('select[aria-label$="同款商品"]');
    expect(await matchCurrentAppeal([page], { autoFill: true })).toEqual([]);
    await expect(matchCurrentAppeal([page], { waitMs: 0 })).rejects.toThrow('尚未全部选好');
    const running = matchCurrentAppeal([page]);
    await page.waitForTimeout(400);
    expect(await page.locator('select[aria-label$="同款规格"]').first().inputValue()).toBe('');
    await products.last().selectOption('chosen');
    const before = await products.evaluateAll(es => es.map(e => (e as HTMLSelectElement).value));
    const result = await running;
    expect(result.map(r => r.status)).toEqual(['matched', 'unmatched', 'failed', 'unmatched', 'matched']);
    expect(await products.evaluateAll(es => es.map(e => (e as HTMLSelectElement).value))).toEqual(before);
    expect(await page.locator('select[aria-label$="同款规格"]').evaluateAll(es => es.map(e => (e as HTMLSelectElement).value)))
      .toEqual(['斐乐白/19', '', '手动选择/18', '', '斐乐白/19']);
    expect((await matchCurrentAppeal([page]))[0].status).toBe('kept');
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    expect(await page.locator('body').getAttribute('data-clicked')).toBeNull();
  } finally { await page.close(); }
});

it('手动匹配只读取唯一打开的批量申诉弹窗，按斯凯奇色号和鞋码填虚拟下拉', async () => {
  const page = await browser.newPage();
  const other = await browser.newPage();
  try {
    await expect(matchCurrentAppeal([page])).rejects.toThrow('批量申诉');
    const html = `<div role="dialog" aria-label="商品SKU详情"><button>批量申诉</button></div>
      <div role="dialog"><h2>批量申诉</h2>
      <div role="group" aria-label="SKU 12"><span>37/黑糖泡芙/BBK/女款</span>
      <div class="aurora-select"><input role="combobox" aria-label="SKU 12 同款商品"><span class="aurora-select-content-value" title="SKECHERS女款运动鞋">女款运动鞋</span></div>
      <div class="aurora-select"><input id="spec" role="combobox" aria-label="SKU 12 同款规格"><span class="aurora-select-selection-placeholder">请选择同款规格</span></div></div>
      <button aria-label="提交申诉" onclick="document.querySelector('article').textContent='申诉中'">确认申诉</button></div><article aria-label="SKU 12">未申诉</article><div id="opt" role="option" aria-label="碳黑色/BBK/37"></div>
      <script>const spec=document.querySelector('#spec');spec.onclick=()=>spec.setAttribute('aria-activedescendant','opt');
      spec.onkeydown=e=>{if(e.key==='Enter'){spec.nextElementSibling.className='aurora-select-selection-item';spec.nextElementSibling.textContent='碳黑色/BBK/37'}}</script>`;
    await page.setContent(html);
    await other.setContent(html);
    await expect(matchCurrentAppeal([page,other])).rejects.toThrow('多个');
    expect(await page.locator('#spec + span').innerText()).toBe('请选择同款规格');
    expect((await matchCurrentAppeal([page]))[0].status).toBe('submitted');
    expect(await page.locator('#spec + span').innerText()).toBe('碳黑色/BBK/37');
    await expect(matchCurrentAppeal([page])).rejects.toThrow('申诉状态已变化');
  } finally { await page.close(); await other.close(); }
});

it('按每行本店商品标题区分品牌，复现 217081 的五条规格和斐乐童鞋，只确认一次并逐项验收', async () => {
  const page = await browser.newPage();
  try {
    const pairs = [
      ['44/男款加绒/炭灰色/CHAR', '炭灰色/CHAR/44'],
      ['43/男款加绒/炭灰色/CHAR', '炭灰色/CHAR/43'],
      ['44.5/男款加绒/海军蓝色/灰色/NVGY', '海军蓝色/NVGY/44.5'],
      ['40/男款加绒/灰褐色/TPE', '灰褐色/TPE/40'],
      ['44.5/男款加绒/灰褐色/TPE', '灰褐色/TPE/44.5'],
      ['36码（内里加绒）/岩灰/大地黄-FW', '岩灰/大地黄-FW/36']
    ];
    await page.setContent(`<div role="dialog">批量申诉
      ${pairs.map(([sku], i) => `<div role="group" aria-label="SKU ${i}"><div>${sku}</div>
        <select aria-label="SKU ${i} 同款商品"><option>${i === 5 ? 'FILAKIDS童鞋' : '斯凯奇男士冬季加绒闪步鞋217081'}</option></select>
        <select aria-label="SKU ${i} 同款规格"><option value="">请选择同款规格</option>
          <option>海军蓝色/NVGY/44</option><option>错误配色-FW/36</option>
          ${pairs.map(([,target]) => `<option>${target}</option>`).join('')}</select></div>`).join('')}
      <button aria-label="提交申诉">确认申诉</button></div>
      ${pairs.map((_,i) => `<article aria-label="SKU ${i}">无同款 未申诉</article>`).join('')}
      <script>document.querySelector('button').onclick=()=>{
        document.body.dataset.sent=(document.body.dataset.sent||'')+'1';
        document.querySelectorAll('article').forEach(e=>e.textContent='申诉中');
      }</script>`);
    const preview = await matchCurrentAppeal([page], { submit: false });
    expect(preview.every(row => row.status === 'matched')).toBe(true);
    expect(await page.locator('body').getAttribute('data-sent')).toBeNull();
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    expect((await matchCurrentAppeal([page], { submit: false })).every(row => row.status === 'kept')).toBe(true);
    expect(await page.locator('body').getAttribute('data-sent')).toBeNull();
    const rows = await matchCurrentAppeal([page], { submit: true, timeout: 800 });
    expect(rows.map(r => r.brand)).toEqual([...Array(5).fill('skechers'), 'fila']);
    expect(rows.every(r => r.status === 'submitted')).toBe(true);
    expect(await page.locator('select[aria-label$="同款规格"]').evaluateAll(es => es.map(e => (e as HTMLSelectElement).value)))
      .toEqual(pairs.map(([,target]) => target));
    expect(await page.locator('body').getAttribute('data-sent')).toBe('1');
  } finally { await page.close(); }
});

it('九条中 BKCC 46 留空，只提交其余八条一次，额度和回查也只计算八条', async () => {
  const page = await browser.newPage();
  try {
    const labels = ['黑色/炭灰色/BKCC/46', '炭灰色/CHAR/39.5', '海军蓝色/NVGY/45', '海军蓝色/NVGY/42.5',
      '全黑色/BBK/45.5', '海军蓝色/NVGY/43.5', '炭灰色/CHAR/44.5', '炭灰色/CHAR/42.5', '全黑色/BBK/39.5'];
    await page.setContent(`<div>今日申诉额度：392/400</div><div role="dialog">商品SKU详情<button>批量申诉</button>
      ${labels.map((_, i) => `<article aria-label="SKU ${i}">未申诉</article>`).join('')}</div>
      <div role="dialog">批量申诉${labels.map((label, i) => {
        const split = label.lastIndexOf('/');
        return `<div role="group" aria-label="SKU ${i}"><div>${label.slice(split + 1)}/男款加绒/${label.slice(0,split)}</div>
          <select aria-label="SKU ${i} 同款商品"><option>斯凯奇男士冬季加绒闪步鞋217081</option></select>
          <select class="spec" aria-label="SKU ${i} 同款规格"><option value="">请选择</option>
          <option>黑灰色/BKCC/45.5</option>${labels.slice(1).map(o => `<option ${i===1 && o===label?'selected':''}>${o}</option>`).join('')}</select></div>`;
      }).join('')}<button aria-label="提交申诉" id="submit">确认申诉</button></div>
      <script>document.querySelector('#submit').onclick=()=>{
        document.body.dataset.sent=(document.body.dataset.sent||'')+'1';
        document.querySelectorAll('.spec').forEach((e,i)=>{if(e.value)document.querySelectorAll('article')[i].textContent='申诉中'});
      }</script>`);
    const preview = await matchCurrentAppeal([page], { submit: false });
    expect(preview.map(r => r.status)).toEqual(['unmatched', 'kept', ...Array(7).fill('matched')]);
    expect(await page.locator('body').getAttribute('data-sent')).toBeNull();
    const rows = await matchCurrentAppeal([page], { submit: true, timeout: 1500 });
    expect(rows.map(r => r.status)).toEqual(['unmatched', ...Array(8).fill('submitted')]);
    expect(await page.locator('.spec').evaluateAll(es => es.map(e => (e as HTMLSelectElement).value))).toEqual(['', ...labels.slice(1)]);
    expect(await page.locator('article').first().innerText()).toBe('未申诉');
    expect(await page.locator('body').getAttribute('data-sent')).toBe('1');
  } finally { await page.close(); }
});

it('商品尚未选定时可以停止，搜索框文字和占位符都不能启动匹配', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog">批量申诉<div role="group" aria-label="SKU 1">
      <div>44/炭灰色/CHAR</div>
      <div class="aurora-select"><input role="combobox" value="斯凯奇" aria-label="SKU 1 同款商品"></div>
      <select aria-label="SKU 1 同款规格"><option value="">请选择同款规格</option><option>炭灰色/CHAR/44</option></select>
      </div><button onclick="document.body.remove()">确认申诉</button></div>`);
    const controller = new AbortController();
    const running = matchCurrentAppeal([page], { signal: controller.signal });
    await page.waitForTimeout(450);
    controller.abort();
    await expect(running).rejects.toThrow('已停止');
    expect(await page.locator('select').inputValue()).toBe('');
  } finally { await page.close(); }
});

it('不使用店铺默认品牌、不按斯凯奇中文名猜色号、不把两个品牌混在一起', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog">批量申诉
      ${['品牌运动鞋', '斐乐斯凯奇', '斯凯奇男鞋', '斐乐童鞋'].map((title,i) => `
        <div role="group" aria-label="SKU ${i}"><div>44/炭灰色/CHAR</div>
        <select aria-label="SKU ${i} 同款商品"><option>${title}</option></select>
        <select aria-label="SKU ${i} 同款规格"><option value="">请选择</option><option>${i === 2 ? '炭灰色/44' : '深灰色/CHAR/44'}</option></select></div>`).join('')}
      <button onclick="document.body.remove()">确认申诉</button></div>`);
    const rows = await matchCurrentAppeal([page]);
    expect(rows.map(r => r.status)).toEqual(['failed', 'failed', 'unmatched', 'unmatched']);
    expect(await page.locator('select[aria-label$="同款规格"]').evaluateAll(es => es.map(e => (e as HTMLSelectElement).value)))
      .toEqual(['', '', '', '']);
  } finally { await page.close(); }
});

async function fixture(mode: 'accepted' | 'unconfirmed' | 'rejected' = 'accepted') {
  const page = await browser.newPage();
  await page.setContent(`<div id="ad"><button id="dismiss">知道了</button><p>商品质量分优化预警</p></div>
    <div role="region" aria-label="SKU列表"><article aria-label="SKU 100">36/荔枝气泡冰/OFWT 未申诉</article><article aria-label="SKU 101">39/荔枝气泡冰/OFWT 未申诉</article></div>
    <div role="dialog" id="appeal"><h2>批量申诉</h2><div role="group" aria-label="SKU 100">36/荔枝气泡冰/OFWT
    <select role="combobox" aria-label="SKU 100 同款规格"><option value="">请选择</option><option>荔枝气泡冰/OFWT(乳白色)/36</option></select></div>
    <div role="group" aria-label="SKU 101">39/荔枝气泡冰/OFWT<select role="combobox" aria-label="SKU 101 同款规格"><option value="">请选择</option><option>荔枝气泡冰/OFWT(乳白色)/39.5</option></select></div>
    <button id="submit">提交申诉</button><button id="cancel">取 消</button></div>
    <script>window.sent=0; document.querySelector('#dismiss').onclick=()=>document.querySelector('#ad').remove();document.querySelector('#cancel').onclick=()=>document.querySelector('#appeal').remove();document.querySelector('#submit').onclick=()=>{window.sent++;${mode === 'rejected' ? "document.querySelector('#appeal').insertAdjacentHTML('beforeend','<div role=alert>今日申诉额度不足</div>');" : `document.querySelector('#appeal').remove();${mode === 'accepted' ? "setTimeout(()=>document.querySelector('article').textContent='36/荔枝气泡冰/OFWT 申诉中',80);" : ''}`}}</script>`);
  return page;
}

it('只按批量申诉表格的两列选择框定位，读取省略显示的完整配色，忽略其他弹窗', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog">其他窗口<select><option>保留</option></select></div>
      <div class="aurora-modal-content">批量申诉<table><thead><tr><th>SKU信息</th><th>本店同款商品</th><th>本店同款规格</th></tr></thead>
      <tbody><tr><td><span title="19码 内长11.5cm/斐乐白/深蓝">19码 内长11.5cm/斐乐白...</span><div>无同款</div></td>
      <td><select><option>斐乐童鞋</option></select></td>
      <td><select id="target"><option value="">请选择同款规格</option><option>斐乐白/19</option><option>斐乐白/深蓝/19</option></select></td>
      </tr></tbody></table><button>确认申诉</button></div>`);
    const rows = await matchCurrentAppeal([page]);
    expect(rows[0]).toMatchObject({ status: 'matched', sku: '19码 内长11.5cm/斐乐白/深蓝' });
    expect(await page.locator('#target').inputValue()).toBe('斐乐白/深蓝/19');
  } finally { await page.close(); }
});

it('关闭营销遮挡而保留任务弹窗；部分规格缺失时只提交精确匹配且等待状态受理', async () => {
  const page = await fixture();
  try {
    await closeMerchantObstructions(page);
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    expect(await page.getByText('商品质量分优化预警').count()).toBe(0);
    const results = await submitMerchantSkuBatch(page, [
      { id: '100', spec: '36/荔枝气泡冰/OFWT' }, { id: '101', spec: '39/荔枝气泡冰/OFWT' }
    ], { productId: 'p1', title: '小冰熊', style: '896209' }, { timeout: 500 });
    expect(results.map(r => r.status)).toEqual(['success', 'skipped']);
    expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(1);
  } finally { await page.close(); }
});

it.each([
  ...[
    ['36码', '36(36码/内长22.5cm)'],
    ['36码 内长22.5cm', '36'],
    ['36码', '36码（内里加绒）']
  ].map(([from, to]) => ({
    brand: 'fila' as const, spec: from + '/岩灰/大地黄-FW', target: '岩灰/大地黄-FW/' + to,
    others: ['斐乐白-WT/36(36码/内长22.5cm)', '岩灰/大地黄-FW/40(40码/内长25cm)']
  })),
  {
    brand: 'skechers' as const, spec: '37/黑糖泡芙/BBK/女款', target: '碳黑色/BBK(女款)/37',
    others: ['黑糖泡芙/GRY(女款)/37', '碳黑色/BBK(男款)/37', '碳黑色/BBK(女款)/37.5']
  }
])('虚拟下拉从 $spec 选中 $target 并回读', async ({ brand, spec, target, others }) => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<article aria-label="SKU 100">${spec} 未申诉</article>
      <div><input role="combobox" aria-label="SKU 100 同款规格"><span></span></div>
      <div id="mirror"></div><button id="send">提交申诉</button><button>取 消</button>
      <script>
        const choices=${JSON.stringify([...others, target])};
        const combo=document.querySelector('input');
        let index;
        function show(n) {
          index=n%choices.length;
          combo.setAttribute('aria-activedescendant','opt'+index);
          document.querySelector('#mirror').innerHTML='<div role="option" id="opt'+index+'" aria-label="'+choices[index]+'"></div>';
        }
        combo.onclick=()=>show(0);
        combo.onkeydown=e=>{
          if(e.key==='ArrowDown')show(index+1);
          if(e.key==='Enter')document.querySelector('span').textContent=choices[index];
        };
        document.querySelector('#send').onclick=()=>document.querySelector('article').textContent='申诉中';
      </script>`);
    const results = await submitMerchantSkuBatch(page, [{ id: '100', spec }],
      { productId: 'shoe', title: '测试鞋', style: 'test' }, { brand, timeout: 500 });
    expect(await page.locator('span').textContent()).toBe(target);
    expect(results[0].status).toBe('success');
  } finally { await page.close(); }
});

it('提交前平台额度变满时暂停，不点击提交', async () => {
  const page = await fixture();
  try {
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<span>今日申诉额度：400/400</span>'));
    await expect(submitMerchantSkuBatch(page, [{ id: '100', spec: '36/荔枝气泡冰/OFWT' }],
      { productId: 'p1', title: '小冰熊', style: '896209' })).rejects.toThrow('400/400');
    expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(0);
  } finally { await page.close(); }
});

it('弹窗关闭但没有受理不能算成功、不能自动再次提交', async () => {
  const page = await fixture('unconfirmed');
  try {
    const results = await submitMerchantSkuBatch(page, [{ id: '100', spec: '36/荔枝气泡冰/OFWT' }],
      { productId: 'p1', title: '小冰熊', style: '896209' }, { timeout: 180 });
    expect(results[0]).toMatchObject({ status: 'failed', message: expect.stringContaining('未确认') });
    expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(1);
  } finally { await page.close(); }
});

it('明确拒绝保留中文失败原因，停止信号到达后不再发新提交', async () => {
  const page = await fixture('rejected');
  try {
    const results = await submitMerchantSkuBatch(page, [{ id: '100', spec: '36/荔枝气泡冰/OFWT' }],
      { productId: 'p1', title: '小冰熊', style: '896209' }, { timeout: 300 });
    expect(results[0]).toMatchObject({ status: 'failed', message: expect.stringContaining('额度不足') });
    const controller = new AbortController(); controller.abort();
    await expect(submitMerchantSkuBatch(page, [], { productId: 'p1', title: '', style: '' }, { signal: controller.signal })).rejects.toThrow('停止');
    expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(1);
  } finally { await page.close(); }
});

it('同一颜色代码但不同中文颜色不能混选', () => {
  expect(matchMerchantSpec('42.5/男款-椰乳大理石奶茶(黑色/灰色)/BKGY', ['大灰熊/BKGY/42.5'])).toBeNull();
});

it('批次打开后SKU已经申诉过时不再选择规格或发送提交', async () => {
  const page = await fixture();
  try {
    await page.getByRole('article', { name: 'SKU 100', exact: true }).evaluate(e => { e.textContent = '36/荔枝气泡冰/OFWT 无同款 申诉成功'; });
    await expect(submitMerchantSkuBatch(page, [{ id: '100', spec: '36/荔枝气泡冰/OFWT' }],
      { productId: 'p1', title: '小冰熊', style: '896209' })).rejects.toThrow('整款跳过');
    expect(await page.evaluate(() => (window as unknown as { sent: number }).sent)).toBe(0);
  } finally { await page.close(); }
});

it('提交后回到第一页时重新定位原SKU页，避免把已受理判为失败', async () => {
  const page = await fixture();
  try {
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('afterbegin', '<ul data-testid="sku-pagination"><li title="1">1</li><li title="2" class="aurora-pagination-item-active">2</li></ul>');
      const pager = document.querySelector('ul')!;
      const list = document.querySelector('[aria-label="SKU列表"]')!;
      pager.querySelector('[title="2"]')!.addEventListener('click', () => {
        pager.querySelector('[title="1"]')!.className = '';
        pager.querySelector('[title="2"]')!.className = 'aurora-pagination-item-active';
        list.innerHTML = '<article aria-label="SKU 100">36/荔枝气泡冰/OFWT 申诉中</article>';
      });
      document.querySelector('#submit')!.addEventListener('click', () => {
        pager.querySelector('[title="2"]')!.className = '';
        pager.querySelector('[title="1"]')!.className = 'aurora-pagination-item-active';
        list.innerHTML = '<article aria-label="SKU 999">另一个款 未申诉</article>';
      });
    });
    const results = await submitMerchantSkuBatch(page, [{ id: '100', spec: '36/荔枝气泡冰/OFWT' }],
      { productId: 'p1', title: '小冰熊', style: '896209' }, { timeout: 300 });
    expect(results[0].status).toBe('success');
  } finally { await page.close(); }
});
