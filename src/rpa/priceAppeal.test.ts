import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
async function fixture(options: {
  rejected?: boolean; unconfirmed?: boolean; incomplete?: boolean; paged?: boolean;
  selectionDelay?: number; todoOpen?: boolean; removeAccepted?: boolean;
  successToast?: boolean; earlySuccessToast?: boolean; noTasks?: boolean; productCount?: number;
  refillDelay?: number; networkError?: boolean;
  staleTodo?: boolean; historicalOnly?: boolean; customSelect?: boolean; ignoredEntry?: boolean;
  queryDelay?: number; unrelatedSpinner?: boolean;
  carouselHidden?: boolean; overstatedSelection?: boolean;
} = {}) {
  const page = await browser.newPage();
  await page.setContent(`
    <button role="tab" aria-selected="true">已报名 待改价${options.noTasks ? 0 : 2}</button>
    <div class="slick-slider">
    <div class="slick-slide slick-cloned" aria-hidden="true"><div>商品高价<button id="cloned-open">去改价</button></div></div>
    <div class="slick-slide" data-index="1" aria-hidden="${options.carouselHidden ? 'true' : 'false'}" ${options.carouselHidden ? 'style="display:none"' : ''}>
      ${options.noTasks ? '' : '<div><span>商品高价</span><button id="open-todo">去改价</button></div>'}
      <div>商品专属权益<button id="other-open">去改价</button></div>
    </div>
    <div class="slick-dots"><button id="other-slide">1</button><button id="target-slide">2</button></div>
    </div>
    <div class="auxo-input-tag">
      <input class="auxo-input-tag-input" aria-label="商品查询">
      <button class="auxo-input-tag-footer-clear">清空查询</button>
    </div>
    <table><tbody id="background-products"><tr><td>背景商品<br>ID: 100000000001</td><td>待改价<button id="background-appeal">立即改价</button></td></tr></tbody></table>
    <ul><li aria-label="下一页"><button id="background-next" disabled>right</button></li></ul>
    <div id="todo-host"></div>
    <div id="drawers"></div>
    <script>
      const options = ${JSON.stringify(options)};
      let pageNumber = 1;
      let activeId = '';
      let confirming = false;
      let entryClicks = 0;
      const accepted = new Set();
      const submitted = [];
      window.submitted = submitted;
      window.trace = [];
      window.wrongClicks = 0;
      document.querySelector('#target-slide').onclick = () => {
        window.trace.push('select-high-price-slide');
        const slide = document.querySelector('.slick-slide:not(.slick-cloned)');
        slide.setAttribute('aria-hidden', 'false');
        slide.style.display = '';
      };
      document.querySelector('#other-slide').onclick = () => { window.wrongClicks++; };
      for (const id of ['cloned-open','other-open','background-appeal','background-next']) {
        document.getElementById(id).onclick = () => { window.wrongClicks++; };
      }
      document.querySelector('.auxo-input-tag-footer-clear').onclick = () => {
        document.querySelector('.auxo-input-tag-input').value = '';
      };
      document.querySelector('.auxo-input-tag-input').onkeydown = event => {
        if (event.key !== 'Enter') return;
        const id = event.target.value;
        if (options.unrelatedSpinner) {
          const spinner = document.createElement('div');
          spinner.className = 'auxo-spin-spinning';
          spinner.textContent = '其他模块加载中';
          document.body.append(spinner);
          setTimeout(() => spinner.remove(), 160);
        }
        setTimeout(() => {
          window.trace.push('query:' + id);
          document.querySelector('#background-products').innerHTML =
            '<tr data-row-key="9' + id + '"><td>当前商品<br>ID: ' + id + '</td><td>' +
            (accepted.has(id) && !options.historicalOnly ? '议价申诉中，待审核' : '报名异常') +
            '</td></tr><tr data-row-key="8' + id + '"><td>历史商品<br>ID: ' + id + '</td><td>议价申诉成功</td></tr>';
        }, options.queryDelay || 0);
      };
      function openTodo() {
        window.trace.push('open-todo');
        document.querySelector('#todo-host').innerHTML =
          '<div id="todo" class="auxo-drawer-open"><h2>已报名商品待办处理</h2><button id="close-todo">关闭</button>' +
          '<button role="tab" aria-selected="true">高价商品待改价 ' + (options.noTasks ? 0 : 2) + '</button>' +
          '<table><tbody id="products"></tbody></table><ul><li aria-label="下一页"><button id="next">right</button></li></ul></div>';
        document.querySelector('#next').onclick = () => { window.trace.push('next'); pageNumber++; render(); };
        document.querySelector('#close-todo').onclick = () => { document.querySelector('#todo-host').innerHTML = ''; };
        document.querySelector('#products').onclick = event => {
          if (!event.target.dataset.id) return;
          if (confirming) throw new Error('上一条尚未确认就打开了下一条');
          activeId = event.target.dataset.id;
          window.trace.push('appeal:' + activeId);
          openAppeal();
        };
        render();
      }
      const opener = document.getElementById('open-todo');
      if (opener) opener.onclick = () => {
        entryClicks++;
        if (!options.ignoredEntry || entryClicks > 1) openTodo();
      };
      function render() {
        const allIds = Array.from({length: options.noTasks ? 0 : options.productCount || 2}, (_,i) => String(100000000001+i));
        const pendingIds = options.removeAccepted ? allIds.filter(id => !accepted.has(id)) : allIds;
        const ids = options.paged ? pendingIds.slice(pageNumber-1,pageNumber) : pendingIds;
        document.querySelector('#todo [role="tab"]').textContent = '高价商品待改价 ' + pendingIds.filter(id => !accepted.has(id)).length;
        document.querySelector('#products').innerHTML = ids.length ? ids.map(id =>
          '<tr data-row-key="9' + id + '"><td>测试商品' + (id.endsWith('1') ? '216704' : '232619') + '<br>ID: ' + id + '</td>' +
          '<td>' + (accepted.has(id) ? '议价申诉中，待审核' : '报名成功') + '</td></tr>' +
          '<tr data-row-key="9' + id + '_sku"><td>颜色/40<br>SKUID: 3439042508314626</td></tr>' +
          '<tr data-row-key="footer_9' + id + '"><td>全部需改价SKU ( 2 )' +
          (accepted.has(id) ? '' : '<button class="unsafe">同意建议价</button><button class="unsafe">去手动改价</button><button data-id="' + id + '">申诉</button>') +
          '</td></tr>').join('') : '<tr><td>暂无数据</td></tr>';
        document.querySelectorAll('.unsafe').forEach(button => { button.onclick = () => { window.wrongClicks++; }; });
        document.querySelector('#next').disabled = !options.paged || pageNumber >= pendingIds.length;
      }
      function openAppeal() {
          document.querySelector('#drawers').innerHTML =
            '<div class="auxo-drawer-open"><h2>议价申诉</h2><p>ID: ' + activeId + '</p>' +
            '<h3>选择申诉SKU</h3><table><thead><tr><th><input type="checkbox" id="all" disabled></th><th>SKU规格</th><th>价格</th><th>价格参考</th></tr></thead><tbody id="skus"></tbody></table>' +
            (options.customSelect
              ? '<div class="auxo-select-selector" id="reason-open">请选择原因<input role="combobox" style="opacity:0;pointer-events:none"></div><div id="reason-options" hidden><div class="auxo-select-item-option" title="对议价价格存疑"><div class="auxo-select-item-option-content" style="pointer-events:none">对议价价格存疑</div></div></div>'
              : '<select aria-label="申诉原因"><option value="">请选择</option><option>对议价价格存疑</option></select>') +
            '<label id="reason-detail"' + (options.customSelect ? ' hidden' : '') + '><input type="radio" name="reason">已经和全网做了对比，是最低价</label>' +
            '<p id="selected">已选 0 个SKU</p><button id="submit">提交申诉</button><button id="cancel">取消</button></div>';
          document.querySelector('#cancel').onclick = () => { document.querySelector('#drawers').lastElementChild.remove(); };
          if (options.customSelect) {
            document.querySelector('#reason-open').onclick = () => { document.querySelector('#reason-options').hidden = false; };
            document.querySelector('.auxo-select-item-option').onclick = () => {
              document.querySelector('#reason-options').hidden = true;
              document.querySelector('#reason-detail').hidden = false;
            };
          }
          setTimeout(() => {
            document.querySelector('#skus').innerHTML = '<tr><td><input type="checkbox"></td><td>颜色/40</td></tr><tr><td><input type="checkbox"></td><td>颜色/41</td></tr>';
            document.querySelector('#all').disabled = false;
            document.querySelector('#all').onchange = event => {
              document.querySelectorAll('#skus input').forEach((input,index) => { input.checked = !(options.incomplete || options.overstatedSelection) || index === 0; });
              setTimeout(() => {
                document.querySelector('#selected').textContent = '已选 ' + (options.incomplete ? 1 : 2) + ' 个SKU';
              }, options.selectionDelay || 0);
            };
          }, 60);
          document.querySelector('#submit').onclick = () => {
            submitted.push(activeId);
            window.trace.push('submit:' + activeId);
            confirming = true;
            if ((options.rejected || options.networkError) && activeId.endsWith('1')) {
              confirming = false;
              const alert = document.createElement('div');
              alert.setAttribute('role','alert');
              alert.textContent = options.networkError ? '网络异常，请稍后重试' : '申诉次数已用完';
              document.querySelector('#drawers').lastElementChild.append(alert);
              return;
            }
            function showSuccess() {
              const alert = document.createElement('div');
              alert.setAttribute('role','alert');
              alert.textContent = '申诉提交成功';
              document.body.append(alert);
              setTimeout(() => alert.remove(), 100);
            }
            if (options.earlySuccessToast) setTimeout(showSuccess, 10);
            setTimeout(() => {
              if (!options.unconfirmed) accepted.add(activeId);
              confirming = false;
              window.trace.push('confirm:' + activeId);
              document.querySelector('#drawers').innerHTML = '';
              if (options.successToast && !options.unconfirmed) {
                showSuccess();
              }
              if (!options.staleTodo) {
                if (options.refillDelay) setTimeout(render, options.refillDelay);
                else render();
              }
            }, options.earlySuccessToast ? 250 : 70);
          };
      }
      if (options.todoOpen !== false) openTodo();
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
      expect(await page.locator('#todo').getByRole('row').filter({ hasText: '100000000001' }).innerText()).toContain('议价申诉中，待审核');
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

  it('一次读取全部SKU勾选状态，不逐个跨浏览器查询', async () => {
    const page = await fixture();
    const checked = vi.spyOn(Object.getPrototypeOf(page.locator('input')), 'isChecked');
    try {
      expect(await appealPriceProduct(page, '100000000001', input.reason))
        .toMatchObject({ status: 'success', skuCount: 2 });
      expect(checked).not.toHaveBeenCalled();
    } finally { checked.mockRestore(); await page.close(); }
  });

  it('页面数量显示全选但实际有漏选时仍阻止提交', async () => {
    const page = await fixture({ overstatedSelection: true });
    try {
      await expect(appealPriceProduct(page, '100000000001', input.reason))
        .rejects.toThrow('未勾选');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual([]);
    } finally { await page.close(); }
  });

  it('按目标轮播页码切换商品高价，不等待自动轮播', async () => {
    const page = await fixture({ carouselHidden: true, todoOpen: false });
    let run: Promise<void> | undefined;
    try {
      run = runPriceAppealsPage(page, input);
      const finished = await Promise.race([
        run.then(() => true),
        new Promise<false>(resolve => setTimeout(() => resolve(false), 3000))
      ]);
      expect(finished).toBe(true);
      const trace = await page.evaluate(() => (window as unknown as { trace: string[] }).trace);
      expect(trace.indexOf('select-high-price-slide')).toBeLessThan(trace.indexOf('open-todo'));
      expect(await page.evaluate(() => (window as unknown as { wrongClicks: number }).wrongClicks)).toBe(0);
    } finally {
      await page.close();
      await run?.catch(() => undefined);
    }
  });

  it('点击原因选项本身并等待具体理由就绪后提交', async () => {
    const page = await fixture({ customSelect: true });
    try {
      expect(await appealPriceProduct(page, '100000000001', input.reason, { timeout: 700 }))
        .toMatchObject({ status: 'success', skuCount: 2 });
    } finally { await page.close(); }
  });

  it('集中列表不更新时按同记录查询受理，再重新打开集中列表继续下一条', async () => {
    const page = await fixture({ staleTodo: true, removeAccepted: true, todoOpen: false });
    const results: string[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 2000, onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002']);
      const trace = await page.evaluate(() => (window as unknown as { trace: string[] }).trace);
      expect(trace.indexOf('query:100000000001')).toBeGreaterThan(trace.indexOf('submit:100000000001'));
      expect(trace.indexOf('appeal:100000000002')).toBeGreaterThan(trace.indexOf('query:100000000001'));
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(results);
    } finally { await page.close(); }
  });

  it('同商品历史记录成功不能把本次未确认的记录判为成功', async () => {
    const page = await fixture({ staleTodo: true, historicalOnly: true });
    try {
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 700 }))
        .rejects.toThrow('未确认受理');
      expect(await page.evaluate(() => (window as unknown as { trace: string[] }).trace))
        .toContain('query:100000000001');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted))
        .toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it.each([false, true])('新查询返回前的同记录旧成功状态不能确认本次提交（其他模块加载：%s）', async unrelatedSpinner => {
    const page = await fixture({ staleTodo: true, historicalOnly: true, unconfirmed: true, queryDelay: 500, unrelatedSpinner });
    try {
      await page.locator('#background-products').evaluate(element => {
        element.innerHTML = '<tr data-row-key="9100000000001"><td>ID: 100000000001</td><td>议价申诉成功</td></tr>';
      });
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 900 }))
        .rejects.toThrow('未确认受理');
      expect(await page.evaluate(() => (window as unknown as { trace: string[] }).trace))
        .toContain('query:100000000001');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted))
        .toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it('入口第一次点击未打开时，只重试入口，不重复提交', async () => {
    const page = await fixture({ todoOpen: false, ignoredEntry: true });
    const results: string[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 700, onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002']);
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(results);
    } finally { await page.close(); }
  }, 20000);

  it('从集中列表直接申诉，不点击同意建议价或手动改价', async () => {
    const page = await fixture();
    try {
      const result = await appealPriceProduct(page, '100000000001', input.reason, { timeout: 800 });
      expect(result).toMatchObject({ status: 'success', skuCount: 2 });
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(['100000000001']);
      expect(await page.evaluate(() => (window as unknown as { wrongClicks: number }).wrongClicks)).toBe(0);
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
      expect(await page.evaluate(() => (window as unknown as { trace: string[] }).trace)).toContain('next');
    } finally { await page.close(); }
  });

  it('从商品高价卡片进入集中弹窗，并逐条确认后再申诉下一条', async () => {
    const page = await fixture({ todoOpen: false });
    const results: string[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 400, onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002']);
      expect(await page.evaluate(() => (window as unknown as { wrongClicks: number }).wrongClicks)).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { trace: string[] }).trace)).toEqual([
        'open-todo', 'appeal:100000000001', 'submit:100000000001', 'confirm:100000000001',
        'appeal:100000000002', 'submit:100000000002', 'confirm:100000000002'
      ]);
    } finally { await page.close(); }
  });

  it('集中待办商品提交后移除并补位时，不漏掉后续商品', async () => {
    const page = await fixture({ paged: true, removeAccepted: true, successToast: true, productCount: 4 });
    const results: string[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 600, onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002', '100000000003', '100000000004']);
      expect(await page.evaluate(() => (window as unknown as { wrongClicks: number }).wrongClicks)).toBe(0);
    } finally { await page.close(); }
  });

  it('集中列表没有待改价任务时不扫描背景商品', async () => {
    const page = await fixture({ todoOpen: false, noTasks: true });
    const results: unknown[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 400, onResult: result => results.push(result) });
      expect(results).toEqual([]);
      expect(await page.evaluate(() => (window as unknown as { wrongClicks: number }).wrongClicks)).toBe(0);
    } finally { await page.close(); }
  });

  it('成功提示后集中列表延迟移除补位时，等刷新后再处理，不提前翻页漏商品', async () => {
    const page = await fixture({
      paged: true, removeAccepted: true, successToast: true, productCount: 4, refillDelay: 250
    });
    const results: string[] = [];
    try {
      await runPriceAppealsPage(page, input, { timeout: 1000, onResult: result => results.push(result.productId) });
      expect(results).toEqual(['100000000001', '100000000002', '100000000003', '100000000004']);
    } finally { await page.close(); }
  });

  it('提交后网络异常不代表平台明确拒绝，记录本条并停止，不能开始下一条', async () => {
    const page = await fixture({ networkError: true });
    const results: Array<{ productId: string; status: string }> = [];
    try {
      await expect(runPriceAppealsPage(page, input, { timeout: 600, onResult: result => results.push(result) }))
        .rejects.toThrow('网络异常');
      expect(results).toEqual([expect.objectContaining({ productId: '100000000001', status: 'failed' })]);
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted))
        .toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it('本次成功提示先出现、表单稍后关闭时仍能确认受理', async () => {
    const page = await fixture({ removeAccepted: true, earlySuccessToast: true });
    try {
      expect(await appealPriceProduct(page, '100000000001', input.reason, { timeout: 600 }))
        .toMatchObject({ status: 'success' });
    } finally { await page.close(); }
  });

  it('上条遗留的成功提示不能把本条未确认提交判为成功', async () => {
    const page = await fixture({ unconfirmed: true });
    try {
      await page.evaluate(() => {
        const alert = document.createElement('div');
        alert.setAttribute('role', 'alert');
        alert.textContent = '申诉提交成功';
        document.body.append(alert);
        setTimeout(() => alert.remove(), 500);
      });
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 800 }))
        .rejects.toThrow('未确认受理');
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted))
        .toEqual(['100000000001']);
    } finally { await page.close(); }
  });

  it('没有读到当前商品页脚SKU数量时不打开申诉', async () => {
    const page = await fixture();
    try {
      await page.locator('tr[data-row-key="footer_9100000000001"]').evaluate(row => {
        row.firstChild!.textContent = '数量暂未加载';
      });
      await expect(appealPriceProduct(page, '100000000001', input.reason, { timeout: 500 }))
        .rejects.toThrow('SKU数量');
      expect(await page.evaluate(() => (window as unknown as { trace: string[] }).trace))
        .toEqual(['open-todo']);
    } finally { await page.close(); }
  });

  it('集中申诉提交未确认时记录本条并停止，不开始下一条', async () => {
    const page = await fixture({ unconfirmed: true });
    const results: Array<{ productId: string; status: string }> = [];
    try {
      await expect(runPriceAppealsPage(page, input, { timeout: 400, onResult: result => results.push(result) })).rejects.toThrow('未确认受理');
      expect(results).toEqual([expect.objectContaining({ productId: '100000000001', status: 'failed' })]);
      expect(await page.evaluate(() => (window as unknown as { submitted: string[] }).submitted)).toEqual(['100000000001']);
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
