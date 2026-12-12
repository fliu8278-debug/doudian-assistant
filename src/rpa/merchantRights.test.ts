import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { matchMerchantSpec } from '../shared/merchantRights';
import { closeMerchantObstructions, submitMerchantSkuBatch } from './merchantRights';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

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
