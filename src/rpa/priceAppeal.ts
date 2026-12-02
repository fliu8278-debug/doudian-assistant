import type { Page } from 'playwright';
import type { ShopAuthStorage } from '../db/shops';
import { PRICE_APPEAL_REASONS, type PriceAppealInput, type PriceAppealResult } from '../shared/priceAppeal';
import { openDoudianShopPage } from './doudianSession';
import { formatAutomationError } from './errorMessage';

type RunOptions = {
  signal?: AbortSignal;
  timeout?: number;
  onStep?: (message: string, productId?: string) => void;
  onResult?: (result: PriceAppealResult) => void;
};

export function validatePriceAppealInput(input: PriceAppealInput): PriceAppealInput {
  if (!input.shopId?.trim()) throw new Error('请选择店铺');
  let url: URL;
  try { url = new URL(input.campaignUrl); } catch { throw new Error('请输入有效的抖店活动详情链接'); }
  if (url.protocol !== 'https:' || url.host !== 'fxg.jinritemai.com' ||
      url.pathname !== '/ffa/merchant/parent-campaign-detail' ||
      !/^\d+$/.test(url.searchParams.get('id') ?? '') || url.username || url.password) {
    throw new Error('请输入抖店活动详情链接（含活动ID）');
  }
  if (!PRICE_APPEAL_REASONS.some(reason => reason === input.reason)) throw new Error('请选择有效的申诉理由');
  // Keep only the activity identity; tracking parameters are not needed to run.
  url.search = new URLSearchParams({ id: url.searchParams.get('id')!, applyTab: 'applied', appliedTab: 'applied' }).toString();
  return { shopId: input.shopId.trim(), campaignUrl: url.href, reason: input.reason };
}

function checkStopped(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('申诉议价任务已停止');
}

function productRow(page: Page, productId: string) {
  return page.getByRole('row').filter({ hasText: new RegExp(`ID\\s*[:：]\\s*${productId}(?!\\d)`) });
}

function appealPanel(page: Page) {
  return page.locator('.auxo-drawer-open').filter({ hasText: '选择申诉SKU' });
}

async function closeAppealDrawers(page: Page) {
  const appeal = appealPanel(page);
  if (await appeal.count()) {
    await appeal.getByRole('button', { name: '取消', exact: true }).click({ timeout: 3000 });
    await appeal.waitFor({ state: 'hidden', timeout: 5000 });
  }
  const manual = page.locator('.auxo-drawer-open').filter({ hasText: '手动改价' });
  if (await manual.count()) {
    await manual.getByRole('button', { name: 'Close', exact: true }).click({ timeout: 3000 });
    await manual.waitFor({ state: 'hidden', timeout: 5000 });
  }
}

/** Submits exactly once. Closing a drawer alone is never treated as acceptance. */
export async function appealPriceProduct(
  page: Page, productId: string, reason: string, options: RunOptions = {}
): Promise<PriceAppealResult> {
  const timeout = options.timeout ?? 15_000;
  const row = productRow(page, productId);
  let title = '';
  let skuCount = 0;
  let stage = '打开商品议价';
  let submitted = false;
  const step = (message: string) => {
    checkStopped(options.signal);
    stage = message;
    options.onStep?.(message, productId);
    checkStopped(options.signal);
  };
  try {
    step('打开商品议价');
    const rowText = await row.innerText({ timeout });
    title = rowText.split(/\r?\n/).find(line => line.trim() && !/^(主品|ID\s*[:：])/.test(line.trim()))?.trim() ?? productId;
    if (/议价申诉中|议价申诉成功/.test(rowText)) {
      return { productId, title, skuCount, status: 'skipped', message: '该商品已经申诉，已跳过' };
    }
    await row.getByRole('button', { name: '立即改价', exact: true }).click({ timeout });
    const manual = page.locator('.auxo-drawer-open').filter({ hasText: '手动改价' });
    await manual.getByText(/^需改价SKU\s*\d+$/).waitFor({ state: 'visible', timeout });
    if (!(await manual.innerText()).includes(productId)) throw new Error('打开的议价商品与当前商品ID不一致');
    const expectedCount = Number((await manual.innerText()).match(/需改价SKU\s*(\d+)/)?.[1]);
    if (!expectedCount) throw new Error('未读到需申诉的SKU数量');
    step('打开申诉表单');
    await manual.getByRole('button', { name: '申诉', exact: true }).click({ timeout });
    const appeal = appealPanel(page);
    const selectAll = appeal.getByRole('row', { name: 'SKU规格 价格 价格参考', exact: true }).getByRole('checkbox');
    step('等待SKU加载并全选');
    // check waits for the disabled loading placeholder to become actionable.
    await selectAll.check({ timeout });
    if (!(await appeal.innerText()).includes(productId)) throw new Error('申诉表单的商品ID不一致');
    await appeal.getByText(new RegExp(`已选\\s*${expectedCount}\\s*个\\s*SKU`, 'i'))
      .waitFor({ state: 'visible', timeout: Math.min(timeout, 5000) })
      .catch(() => { throw new Error(`SKU勾选数量未确认：应选择${expectedCount}个，请核对页面勾选状态`); });
    const skuBoxes = appeal.getByRole('cell').getByRole('checkbox');
    skuCount = await skuBoxes.count();
    const selected = Number((await appeal.innerText()).match(/已选\s*(\d+)\s*个\s*SKU/i)?.[1]);
    if (skuCount !== expectedCount || selected !== skuCount) throw new Error(`SKU未全选：需申诉${expectedCount}个，已选${selected}个`);
    for (const checkbox of await skuBoxes.all()) {
      if (!await checkbox.isChecked()) throw new Error('SKU仍有未勾选项，已停止本条提交');
    }
    step('选择申诉理由');
    if (!PRICE_APPEAL_REASONS.some(value => value === reason)) throw new Error('申诉理由无效');
    const reasonSelect = appeal.getByRole('combobox');
    if (await reasonSelect.evaluate(element => element.tagName === 'SELECT')) {
      await reasonSelect.selectOption({ label: '对议价价格存疑' }, { timeout });
    } else {
      await reasonSelect.click({ timeout });
      await page.getByText('对议价价格存疑', { exact: true }).filter({ visible: true }).click({ timeout });
    }
    await appeal.getByRole('radio', { name: reason, exact: true }).check({ timeout });
    const previousAlerts = new Set(await page.getByRole('alert').allTextContents());
    step('提交申诉');
    submitted = true;
    // A click can time out after the server received it. Verify acceptance
    // below before deciding the outcome, and never automatically click again.
    await appeal.getByRole('button', { name: '提交申诉', exact: true }).click({ timeout }).catch(() => undefined);
    // After sending, finish confirming the in-flight submission even if stopped.
    stage = '确认提交结果';
    options.onStep?.('已提交，等待平台确认受理', productId);
    const deadline = Date.now() + (options.timeout ?? 30_000);
    while (Date.now() < deadline) {
      if (await row.count() === 1 && /议价申诉中，待审核|议价申诉成功/.test(await row.innerText())) {
        return { productId, title, skuCount, status: 'success', message: '申诉已提交，平台已受理；审核结果以抖店为准' };
      }
      const alerts = await page.getByRole('alert').allTextContents();
      const error = alerts.find(text => !previousAlerts.has(text) && /失败|错误|次数|不能为空|请选择|频繁|异常|上限|已过期|不足/.test(text));
      if (error) throw new Error(error.trim());
      await page.waitForTimeout(200);
    }
    throw new Error('提交后未确认受理，请在抖店核对本条；不会自动重复提交');
  } catch (caught) {
    const detail = caught instanceof Error && /locator\.|timeout|waiting for|strict mode violation/i.test(caught.message)
      ? '页面控件未在规定时间内就绪，请检查活动页面和网络'
      : formatAutomationError(caught, '页面操作未完成');
    throw Object.assign(new Error(`${stage}失败：${detail}${submitted ? '（已发送提交，请先核对本条状态）' : ''}`), { submitted });
  }
}

async function readProductRows(page: Page) {
  return page.getByRole('row').evaluateAll(rows => rows.flatMap(row => {
    const text = (row as HTMLElement).innerText;
    const id = text.match(/ID\s*[:：]\s*(\d+)/)?.[1];
    if (!id) return [];
    const pending = text.includes('待改价') && !/议价申诉中|议价申诉成功/.test(text) &&
      Array.from(row.querySelectorAll('button')).some(button => button.textContent?.trim() === '立即改价' && !button.disabled);
    return [{ id, pending }];
  }));
}

export async function runPriceAppealsPage(page: Page, input: PriceAppealInput, options: RunOptions = {}) {
  checkStopped(options.signal);
  options.onStep?.('进入活动已报名列表');
  const applied = page.getByRole('tab', { name: /^已报名/ });
  await applied.waitFor({ state: 'visible', timeout: 15_000 });
  if (await applied.getAttribute('aria-selected') !== 'true') await applied.click();
  await page.waitForFunction(() => {
    const text = document.body.innerText;
    return /ID\s*[:：]\s*\d+/.test(text) || /暂无数据|暂无商品/.test(text);
  }, undefined, { timeout: 20_000 });
  const processed = new Set<string>();
  while (true) {
    checkStopped(options.signal);
    const rows = await readProductRows(page);
    const target = rows.find(row => row.pending && !processed.has(row.id));
    if (target) {
      processed.add(target.id);
      let result: PriceAppealResult;
      try {
        result = await appealPriceProduct(page, target.id, input.reason, options);
      } catch (caught) {
        result = { productId: target.id, title: '', skuCount: 0, status: 'failed', message: formatAutomationError(caught) };
        if (options.signal?.aborted) {
          if (caught instanceof Error && 'submitted' in caught && caught.submitted) options.onResult?.(result);
          throw caught;
        }
      }
      options.onResult?.(result);
      // Do not move to another product if stale drawers cannot be closed.
      await closeAppealDrawers(page);
      continue;
    }
    const next = page.getByRole('listitem', { name: '下一页', exact: true }).getByRole('button');
    if (!await next.count() || !await next.isEnabled()) break;
    const previousFirstId = rows[0]?.id;
    options.onStep?.('当前页已处理，读取下一页');
    await next.click();
    await page.waitForFunction(previous => {
      const rows = Array.from(document.querySelectorAll('tr'));
      const firstId = rows.map(row => row.innerText.match(/ID\s*[:：]\s*(\d+)/)?.[1]).find(Boolean);
      return Boolean(firstId && firstId !== previous);
    }, previousFirstId, { timeout: 20_000 });
  }
}

export async function runPriceAppeals(profile: ShopAuthStorage, input: PriceAppealInput, options: RunOptions = {}) {
  const valid = validatePriceAppealInput(input);
  checkStopped(options.signal);
  const { page } = await openDoudianShopPage(profile, valid.campaignUrl, { headless: false, newPage: true });
  if (/\/login(?:\/|$)/.test(new URL(page.url()).pathname)) throw new Error('店铺登录已过期，请在店铺浏览器重新登录并保存');
  // Keep the result tab open; the shared shop browser must not be closed.
  await runPriceAppealsPage(page, valid, options);
}
