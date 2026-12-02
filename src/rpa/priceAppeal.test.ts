import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  appealPriceProduct,
  runPriceAppealsPage,
  validatePriceAppealInput
} from './priceAppeal';

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

// These fixtures reproduce observable transitions, including delayed SKU loading,
// rejection, pagination and a closed drawer without an accepted submission.
async function fixture(options: { rejected?: boolean; unconfirmed?: boolean; incomplete?: boolean; paged?: boolean; selectionDelay?: number } = {}) {
  const page = await browser.newPage();
  await page.setContent(`
    <button role="tab" aria-selected="true">已报名 待改价2</button>
    <table><tbody id="products"></tbody></table>
    <ul><li aria-label="下一页"><button id="next">right</button></li></ul>
    <div id="drawers"></div>
    <script>
      const options = ${JSON.stringify(options)};
      let pageNumber = 1;
      let activeId = '';
      const accepted = new Set();
      const submitted = [];
      window.submitted = submitted;
      function render() {
        const ids = options.paged ? (pageNumber === 1 ? ['100000000001'] : ['100000000002']) : ['100000000001','100000000002'];
        document.querySelector('#products').innerHTML = ids.map((id, index) =>
          '<tr><td>测试商品' + (id.endsWith('1') ? '216704' : '232619') + '<br>ID: ' + id + '</td><td>' +
          (accepted.has(id) ? '议价申诉中，待审核' : '商品议价中 待改价 <button data-id="' + id + '">立即改价</button>') +
          '</td></tr>').join('');
        document.querySelector('#next').disabled = !options.paged || pageNumber === 2;
      }
      render();
      document.querySelector('#next').onclick = () => { pageNumber = 2; render(); };
      document.querySelector('#products').onclick = event => {
        if (!event.target.dataset.id) return;
        activeId = event.target.dataset.id;
        document.querySelector('#drawers').innerHTML =
          '<div class="auxo-drawer-open"><h2>手动改价</h2><p>ID: ' + activeId + '</p>' +
          '<label><input type="radio" checked>需改价SKU 2</label>' +
          '<button id="appeal">申诉</button><button aria-label="Close" id="close-manual">×</button></div>';
        document.querySelector('#close-manual').onclick = () => { document.querySelector('#drawers').innerHTML = ''; };
        document.querySelector('#appeal').onclick = () => {
          document.querySelector('#drawers').insertAdjacentHTML('beforeend',
            '<div class="auxo-drawer-open"><h2>议价申诉</h2><p>ID: ' + activeId + '</p>' +
            '<h3>选择申诉SKU</h3><table><thead><tr><th><input type="checkbox" id="all" disabled></th><th>SKU规格</th><th>价格</th><th>价格参考</th></tr></thead><tbody id="skus"></tbody></table>' +
            '<select aria-label="申诉原因"><option value="">请选择</option><option>对议价价格存疑</option></select>' +
            '<label><input type="radio" name="reason">已经和全网做了对比，是最低价</label>' +
            '<p id="selected">已选 0 个SKU</p><button id="submit">提交申诉</button><button id="cancel">取消</button></div>');
          document.querySelector('#cancel').onclick = () => { document.querySelector('#drawers').lastElementChild.remove(); };
          setTimeout(() => {
            document.querySelector('#skus').innerHTML = '<tr><td><input type="checkbox"></td><td>颜色/40</td></tr><tr><td><input type="checkbox"></td><td>颜色/41</td></tr>';
            document.querySelector('#all').disabled = false;
            document.querySelector('#all').onchange = event => {
              document.querySelectorAll('#skus input').forEach((input,index) => { input.checked = !options.incomplete || index === 0; });
              setTimeout(() => {
                document.querySelector('#selected').textContent = '已选 ' + (options.incomplete ? 1 : 2) + ' 个SKU';
              }, options.selectionDelay || 0);
            };
          }, 60);
          document.querySelector('#submit').onclick = () => {
            submitted.push(activeId);
            if (options.rejected && activeId.endsWith('1')) {
              const alert = document.createElement('div');
              alert.setAttribute('role','alert');
              alert.textContent = '申诉次数已用完';
              document.querySelector('#drawers').lastElementChild.append(alert);
              return;
            }
            setTimeout(() => {
              if (!options.unconfirmed) accepted.add(activeId);
              document.querySelector('#drawers').innerHTML = '';
              render();
            }, 70);
          };
        };
      };
    </script>
  `);
  return page;
}

const input = { shopId: 'test-shop', campaignUrl: 'https://fxg.jinritemai.com/ffa/merchant/parent-campaign-detail?id=7390938114841329970', reason: '已经和全网做了对比，是最低价' };

describe('议价申诉', () => {
  it('只接受抖店活动详情入口，阻止任意网址和未知申诉理由', () => {
    expect(validatePriceAppealInput(input)).toMatchObject({
      ...input, campaignUrl: `${input.campaignUrl}&applyTab=applied&appliedTab=applied`
    });
    expect(() => validatePriceAppealInput({ ...input, campaignUrl: 'https://example.com/?id=123' })).toThrow('活动');
    expect(() => validatePriceAppealInput({ ...input, reason: '任意文字' })).toThrow('理由');
  });

  it('等待SKU加载，全选后提交，并等待对应商品行确认受理', async () => {
    const page = await fixture();
    try {
      const result = await appealPriceProduct(page, '100000000001', input.reason);
      expect(result).toMatchObject({ productId: '100000000001', status: 'success', skuCount: 2 });
      expect(await page.getByRole('row').filter({ hasText: '100000000001' }).innerText()).toContain('议价申诉中，待审核');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it('全选后数量不一致时不发送申诉', async () => {
    const page = await fixture({ incomplete: true });
    try {
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 250 })).rejects.toThrow('SKU');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual([]);
    } finally { await page.close(); }
  });

  it('等待可见SKU标签，不等待尺寸为零的内部radio', async () => {
    const page = await fixture();
    try {
      await page.addStyleTag({ content: 'input[type="radio"]:not([name]) { position:absolute; width:0; height:0; margin:0; padding:0; border:0; opacity:0; }' });
      const result = await appealPriceProduct(page, '100000000001', input.reason, { timeout: 800 });
      expect(result).toMatchObject({ status: 'success', skuCount: 2 });
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it('勾选数延迟刷新时等待页面确认，不把已勾选误判失败', async () => {
    const page = await fixture({ selectionDelay: 300 });
    try {
      expect(await appealPriceProduct(page, '100000000001', input.reason)).toMatchObject({ status: 'success', skuCount: 2 });
    } finally { await page.close(); }
  });

  it('提交后只关闭弹窗不代表受理，也不会自动再点一次', async () => {
    const page = await fixture({ unconfirmed: true });
    try {
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 250 })).rejects.toThrow('未确认');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toHaveLength(1);
    } finally { await page.close(); }
  });

  it('一条被拒绝后清理弹窗继续下一条，并保留中文失败原因', async () => {
    const page = await fixture({ rejected: true });
    const results: Array<{ productId: string; status: string; message: string }> = [];
    try {
      await runPriceAppealsPage(page, input, { onResult: result => results.push(result) });
      expect(results).toMatchObject([
        { productId: '100000000001', status: 'failed', message: expect.stringContaining('申诉次数已用完') },
        { productId: '100000000002', status: 'success' }
      ]);
      expect(page.isClosed()).toBe(false);
    } finally { await page.close(); }
  });

  it('逐页处理且不会重复申诉已有记录的商品', async () => {
    const page = await fixture({ paged: true });
    try {
      const results: string[] = [];
      await runPriceAppealsPage(page, input, { onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002']);
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(results);
    } finally { await page.close(); }
  });

  it('已停止的任务不能发送提交请求', async () => {
    const page = await fixture();
    try {
      await expect(appealPriceProduct(page, '100000000001', input.reason, { signal: AbortSignal.abort() })).rejects.toThrow('停止');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual([]);
    } finally { await page.close(); }
  });

  it('发送提交后收到停止请求，先确认在途结果再退出', async () => {
    const page = await fixture();
    const controller = new AbortController();
    try {
      const result = await appealPriceProduct(page, '100000000001', input.reason, {
        signal: controller.signal,
        onStep: message => { if (message.includes('等待平台确认')) controller.abort(); }
      });
      expect(controller.signal.aborted).toBe(true);
      expect(result.status).toBe('success');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toHaveLength(1);
    } finally { await page.close(); }
  });

  it('提交后停止且未确认受理时，仍保留当前商品和失败原因', async () => {
    const page = await fixture({ unconfirmed: true });
    const controller = new AbortController();
    const results: Array<{ productId: string; status: string; message: string }> = [];
    try {
      await expect(runPriceAppealsPage(page, input, {
        signal: controller.signal, timeout: 800,
        onStep: message => { if (message.includes('等待平台确认')) controller.abort(); },
        onResult: result => results.push(result)
      })).rejects.toThrow('未确认受理');
      expect(results).toMatchObject([{
        productId: '100000000001', status: 'failed',
        message: expect.stringContaining('已发送提交，请先核对本条状态')
      }]);
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(['100000000001']);
    } finally { await page.close(); }
  });
});
