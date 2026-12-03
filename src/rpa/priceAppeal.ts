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

function todoPanel(page: Page) {
  return page.locator('.auxo-drawer-open').filter({ hasText: '已报名商品待办处理' });
}

function productRow(page: Page, productId: string) {
  return todoPanel(page).locator('tr[data-row-key]:not([data-row-key*="_"])')
    .filter({ hasText: new RegExp(`ID\\s*[:：]\\s*${productId}(?!\\d)`) });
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
}

const successNoticeText = /申诉.*(?:已提交|成功|已受理)|提交成功/;
const acceptedStateText = /议价申诉中，待审核|议价申诉成功/;
function notices(page: Page) {
  return page.locator('[role="alert"], [role="status"], .auxo-message-notice-content').filter({ visible: true });
}

async function querySubmittedRecord(page: Page, productId: string, recordKey: string, timeout: number) {
  const panel = todoPanel(page);
  if (await panel.count()) {
    await panel.getByRole('button', { name: '关闭', exact: true }).click({ timeout });
    await panel.waitFor({ state: 'hidden', timeout });
  }
  const previousAccepted = (await page.locator(`tr[data-row-key="${recordKey}"]`)
    .filter({ visible: true }).allTextContents()).some(text => acceptedStateText.test(text));
  const query = page.locator('.auxo-input-tag').filter({
    has: page.locator('input.auxo-input-tag-input')
  }).filter({ visible: true });
  const clear = query.locator('.auxo-input-tag-footer-clear');
  if (await clear.isVisible()) await clear.click({ timeout });
  const input = query.locator('input.auxo-input-tag-input');
  await input.fill(productId, { timeout });
  await input.press('Enter', { timeout });
  return !previousAccepted;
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
  let rejected = false;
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
    const recordKey = await row.getAttribute('data-row-key');
    if (!recordKey || !/^\d+$/.test(recordKey)) throw new Error('未读到当前商品的议价记录编号');
    const footer = todoPanel(page).locator(`tr[data-row-key="footer_${recordKey}"]`);
    const expectedCount = Number((await footer.innerText({ timeout })).match(/全部需改价SKU\s*[（(]\s*(\d+)\s*[）)]/i)?.[1]);
    if (!expectedCount) throw new Error('未读到需申诉的SKU数量');
    step('打开申诉表单');
    await footer.getByRole('button', { name: '申诉', exact: true }).click({ timeout });
    const appeal = appealPanel(page);
    const selectAll = appeal.getByRole('row', { name: 'SKU规格 价格 价格参考', exact: true }).getByRole('checkbox');
    step('等待SKU加载并全选');
    // check waits for the disabled loading placeholder to become actionable.
    await selectAll.check({ timeout });
    if (!new RegExp(`(?:^|\\s)ID\\s*[:：]\\s*${productId}(?!\\d)`).test(await appeal.innerText())) {
      throw new Error('申诉表单的商品ID不一致');
    }
    await appeal.getByText(new RegExp(`已选\\s*${expectedCount}\\s*个\\s*SKU`, 'i'))
      .waitFor({ state: 'visible', timeout: Math.min(timeout, 5000) })
      .catch(() => { throw new Error(`SKU勾选数量未确认：应选择${expectedCount}个，请核对页面勾选状态`); });
    const skuBoxes = appeal.getByRole('cell').getByRole('checkbox');
    const checked = await skuBoxes.evaluateAll(boxes => boxes.map(box => (box as HTMLInputElement).checked));
    skuCount = checked.length;
    const selected = Number((await appeal.innerText()).match(/已选\s*(\d+)\s*个\s*SKU/i)?.[1]);
    if (skuCount !== expectedCount || selected !== skuCount) throw new Error(`SKU未全选：需申诉${expectedCount}个，已选${selected}个`);
    if (checked.some(value => value !== true)) throw new Error('SKU仍有未勾选项，已停止本条提交');
    step('选择申诉理由');
    if (!PRICE_APPEAL_REASONS.some(value => value === reason)) throw new Error('申诉理由无效');
    const reasonSelect = appeal.getByRole('combobox');
    if (await reasonSelect.evaluate(element => element.tagName === 'SELECT')) {
      await reasonSelect.selectOption({ label: '对议价价格存疑' }, { timeout });
    } else {
      const detailReason = appeal.getByRole('radio', { name: reason, exact: true });
      for (let attempt = 0; attempt < 2; attempt++) {
        if (await detailReason.isVisible()) break;
        // The combobox input is transparent; click its visible control instead.
        if (await reasonSelect.getAttribute('aria-expanded') !== 'true') {
          await appeal.locator('.auxo-select-selector').click({ timeout });
        }
        await page.locator('.auxo-select-item-option[title="对议价价格存疑"]')
          .filter({ visible: true }).click({ timeout });
        try {
          await detailReason.waitFor({ state: 'visible', timeout: Math.min(timeout, 1500) });
          break;
        } catch (caught) {
          if (attempt) throw caught;
        }
      }
    }
    await appeal.getByRole('radio', { name: reason, exact: true }).check({ timeout });
    // Do not let a previous product's lingering success toast confirm this one.
    await notices(page).filter({ hasText: successNoticeText }).first()
      .waitFor({ state: 'hidden', timeout });
    const previousAlerts = new Set(await notices(page).allTextContents());
    step('提交申诉');
    submitted = true;
    // A click can time out after the server received it. Verify acceptance
    // below before deciding the outcome, and never automatically click again.
    await appeal.getByRole('button', { name: '提交申诉', exact: true }).click({ timeout }).catch(() => undefined);
    // After sending, finish confirming the in-flight submission even if stopped.
    stage = '确认提交结果';
    options.onStep?.('已提交，等待平台确认受理', productId);
    const deadline = Date.now() + (options.timeout ?? 30_000);
    let successNotified = false;
    let queried = false;
    let queryReady = true;
    while (Date.now() < deadline) {
      const currentRow = queried
        ? page.locator(`tr[data-row-key="${recordKey}"]`).filter({ visible: true })
          .filter({ hasText: new RegExp(`ID\\s*[:：]\\s*${productId}(?!\\d)`) })
        : row;
      const accepted = (await currentRow.allTextContents()).some(text => acceptedStateText.test(text));
      const loading = queried && await page.locator('.auxo-spin-spinning').filter({ visible: true }).count() > 0;
      // The exact old record must become absent/nonaccepted first. A spinner in
      // another module is not evidence that these query results refreshed.
      if (!queryReady && !accepted) queryReady = true;
      if (accepted && queryReady && !loading) {
        return { productId, title, skuCount, status: 'success', message: '申诉已提交，平台已受理；审核结果以抖店为准' };
      }
      const alerts = await notices(page).allTextContents();
      const error = alerts.find(text => !previousAlerts.has(text) && /失败|错误|次数|不能为空|请选择|频繁|异常|上限|已过期|不足/.test(text));
      if (error) {
        // Network/server errors do not prove that the platform rejected the request.
        rejected = /申诉次数.*(?:用完|上限)|不能为空|请选择|(?:申诉|提交).*(?:不支持|不允许|已过期)/.test(error);
        throw new Error(error.trim());
      }
      successNotified ||= alerts.some(text => !previousAlerts.has(text) && successNoticeText.test(text));
      const formClosed = !await appeal.count();
      if (successNotified && formClosed) {
        return { productId, title, skuCount, status: 'success', message: '申诉已提交，平台提示提交成功；审核结果以抖店为准' };
      }
      if (formClosed && !queried) {
        // Closing and the list update can land between two locator reads.
        if ((await row.allTextContents()).some(text => acceptedStateText.test(text))) continue;
        options.onStep?.('集中列表未更新，查询本次议价记录', productId);
        // Finish confirming an in-flight request even when stop was requested.
        queryReady = await querySubmittedRecord(page, productId, recordKey, timeout);
        queried = true;
      }
      await page.waitForTimeout(50);
    }
    throw new Error('提交后未确认受理，请在抖店核对本条；不会自动重复提交');
  } catch (caught) {
    const detail = caught instanceof Error && /locator\.|timeout|waiting for|strict mode violation/i.test(caught.message)
      ? '页面控件未在规定时间内就绪，请检查活动页面和网络'
      : formatAutomationError(caught, '页面操作未完成');
    throw Object.assign(new Error(`${stage}失败：${detail}${submitted ? '（已发送提交，请先核对本条状态）' : ''}`), {
      submitted, unconfirmed: submitted && !rejected
    });
  }
}

async function readProductRows(page: Page) {
  return todoPanel(page).locator('tr[data-row-key]').evaluateAll(rows => rows.flatMap(row => {
    const text = (row as HTMLElement).innerText;
    const id = text.match(/(?:^|\s)ID\s*[:：]\s*(\d+)/)?.[1];
    const key = row.getAttribute('data-row-key');
    if (!id || !key || !/^\d+$/.test(key)) return [];
    const footer = row.parentElement?.querySelector(`tr[data-row-key="footer_${key}"]`);
    const pending = !/议价申诉中|议价申诉成功/.test(text) &&
      Array.from(footer?.querySelectorAll('button') ?? []).some(button => button.textContent?.trim() === '申诉' && !button.disabled);
    return [{ id, key, pending }];
  }));
}

async function waitTodoRows(page: Page, options: RunOptions, previousKeys?: string, completedKey?: string) {
  const deadline = Date.now() + (options.timeout ?? 20_000);
  let emptySince = 0;
  while (Date.now() < deadline) {
    checkStopped(options.signal);
    const panel = todoPanel(page);
    if (!await panel.count()) throw new Error('集中待办弹窗已关闭，已停止申诉');
    const rows = await readProductRows(page);
    const loading = await panel.locator('.auxo-spin-spinning, .auxo-skeleton').count();
    const refreshed = !completedKey || !rows.some(row => row.key === completedKey && row.pending);
    if (!loading && refreshed && rows.length && rows.map(row => row.key).join(',') !== previousKeys) return;
    if (!loading && !rows.length && /暂无数据|暂无商品/.test(await panel.innerText())) {
      if (/高价商品待改价\s*0(?:\D|$)/.test(await panel.getByRole('tab', { name: /^高价商品待改价/ }).innerText())) return;
      emptySince ||= Date.now();
      if (Date.now() - emptySince >= (completedKey ? 200 : 1000)) return;
    } else emptySince = 0;
    await page.waitForTimeout(50);
  }
  throw new Error(completedKey
    ? '本条已受理，但集中待办列表未及时刷新，已停止后续申诉；请核对页面后再继续'
    : '集中待办商品未在规定时间内加载完成');
}

async function openTodoPanel(page: Page, options: RunOptions) {
  checkStopped(options.signal);
  if (!await todoPanel(page).count()) {
    if (/待改价\s*0(?:\D|$)/.test(await page.getByRole('tab', { name: /^已报名/ }).innerText())) {
      options.onStep?.('当前活动没有待改价任务');
      return false;
    }
    options.onStep?.('从商品高价卡片打开集中待办');
    for (let attempt = 0; attempt < 2; attempt++) {
      checkStopped(options.signal);
      if (!await todoPanel(page).count()) {
        const slide = page.locator('.slick-slide:not(.slick-cloned)')
          .filter({ has: page.getByText('商品高价', { exact: true }) });
        if (await slide.count() === 1 && await slide.getAttribute('aria-hidden') === 'true') {
          const index = await slide.getAttribute('data-index');
          const dots = slide.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," slick-slider ")][1]')
            .locator('.slick-dots button');
          if (index !== null && /^\d+$/.test(index) && await dots.count() > Number(index)) {
            await dots.nth(Number(index)).click({ timeout: 5000 });
          }
        }
        await page.locator('.slick-slide[aria-hidden="false"]').getByText('商品高价', { exact: true })
          .locator('xpath=ancestor::div[.//button[normalize-space(.)="去改价"]][1]')
          .getByRole('button', { name: '去改价', exact: true }).filter({ visible: true }).click({ timeout: 20_000 });
      }
      try {
        await todoPanel(page).waitFor({ state: 'visible', timeout: attempt ? 15_000 : 2000 });
        break;
      } catch (caught) {
        if (attempt) throw caught;
      }
    }
  }
  const highPrice = todoPanel(page).getByRole('tab', { name: /^高价商品待改价/ });
  await highPrice.waitFor({ state: 'visible', timeout: 15_000 });
  if (await highPrice.getAttribute('aria-selected') !== 'true') await highPrice.click();
  await waitTodoRows(page, options);
  return true;
}

export async function runPriceAppealsPage(page: Page, input: PriceAppealInput, options: RunOptions = {}) {
  checkStopped(options.signal);
  options.onStep?.('进入活动已报名列表');
  const applied = page.getByRole('tab', { name: /^已报名/ });
  await applied.waitFor({ state: 'visible', timeout: 15_000 });
  if (await applied.getAttribute('aria-selected') !== 'true') await applied.click();
  if (!await openTodoPanel(page, options)) return;
  const processed = new Set<string>();
  while (true) {
    checkStopped(options.signal);
    const rows = await readProductRows(page);
    const target = rows.find(row => row.pending && !processed.has(row.key));
    if (target) {
      processed.add(target.key);
      let result: PriceAppealResult;
      try {
        result = await appealPriceProduct(page, target.id, input.reason, options);
      } catch (caught) {
        result = { productId: target.id, title: '', skuCount: 0, status: 'failed', message: formatAutomationError(caught) };
        if (options.signal?.aborted) {
          if (caught instanceof Error && 'submitted' in caught && caught.submitted) options.onResult?.(result);
          throw caught;
        }
        if (caught instanceof Error && 'unconfirmed' in caught && caught.unconfirmed) {
          options.onResult?.(result);
          throw caught;
        }
      }
      options.onResult?.(result);
      // Do not move to another product if stale drawers cannot be closed.
      await closeAppealDrawers(page);
      if (result.status === 'success') {
        checkStopped(options.signal);
        if (!await todoPanel(page).count()) {
          if (!await openTodoPanel(page, options)) break;
        } else await waitTodoRows(page, options, undefined, target.key);
      }
      continue;
    }
    const next = todoPanel(page).getByRole('listitem', { name: '下一页', exact: true }).getByRole('button');
    if (!await next.count() || !await next.isEnabled()) break;
    options.onStep?.('当前页已处理，读取下一页');
    await next.click();
    await waitTodoRows(page, options, rows.map(row => row.key).join(','));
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
