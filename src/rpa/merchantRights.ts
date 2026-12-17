import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Locator, Page } from 'playwright';
import type { ShopAuthStorage } from '../db/shops';
import { findReusablePage, openDoudianShopPage, TAOBAO_HOME } from './doudianSession';
import { formatAutomationError } from './errorMessage';
import { brandFromProductTitle, extractStyleNumbers, matchMerchantSpec, matchSelectedProductSpec, MERCHANT_BRANDS, MERCHANT_RIGHTS_URL, NO_APPEAL_DIALOG, MerchantRightsPause, validateMerchantRightsInput,
  type ManualSpecResult, type MerchantRightsInput, type MerchantRightsOptions, type MerchantRightsResult } from '../shared/merchantRights';

type Sku = { id: string; spec: string };
type Product = { productId: string; title: string; style: string };
type BatchOptions = MerchantRightsOptions & { timeout?: number; referenceColors?: string[]; productGender?: string; brand?: MerchantRightsInput['brand'] };
const STOP = '商家权益任务已停止';
const FULL = '今日申诉额度已满（400/400），已暂停。明天点击开始即可续做。';

async function remainingAppeals(page: Page) {
  const text = (await page.getByText(/今日申诉额度/).filter({ visible: true }).allInnerTexts()).join(' ');
  const quota = text.match(/今日申诉额度\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/);
  if (!quota) return undefined;
  if (Number(quota[2]) !== 400) throw new MerchantRightsPause('今日申诉额度上限与预期的 400 不一致，已暂停，请核对抖店页面。');
  return Math.max(0, 400 - Number(quota[1]));
}

async function selectSkus(page: Page, pending: Sku[], targets: Sku[]) {
  if (targets.length === pending.length) {
    await page.getByRole('checkbox', { name: '全选当前页可申诉SKU', exact: true }).check();
    return;
  }
  const ids = new Set(targets.map(s => s.id));
  for (const sku of pending) {
    const box = page.getByRole('checkbox', { name: `选择 SKU ${sku.id}`, exact: true });
    const wanted = ids.has(sku.id);
    if (await box.isChecked() !== wanted) await box.press('Space');
    if (await box.isChecked() !== wanted) throw new MerchantRightsPause('未能按剩余额度勾选规格，已暂停，请核对后继续。');
  }
}
class ProductAlreadyAppealed extends Error {
  constructor() { super('发现已申诉SKU，该商品已做过，整款跳过'); }
}

function productIdentifier(image: string, title: string) {
  return createHash('sha256').update(JSON.stringify([title, image.split('?')[0]])).digest('hex').slice(0, 16);
}

async function hasPreviousAppeal(page: Page, handled = new Set<string>()) {
  const rows = await page.getByRole('region', { name: 'SKU列表', exact: true }).getByRole('article').evaluateAll(es => es.map(e => ({
    id: e.getAttribute('aria-label')?.replace(/^SKU /, '') ?? '', text: (e as HTMLElement).innerText
  })));
  return rows.some(row => !handled.has(row.id) && /申诉中|申诉成功|申诉失败|申诉驳回|已申诉/.test(row.text));
}

function checkStopped(signal?: AbortSignal) { if (signal?.aborted) throw new Error(STOP); }
function result(product: Product, sku: Sku, status: MerchantRightsResult['status'], message: string): MerchantRightsResult {
  return { id: `${product.productId}:${sku.id}`, title: product.title, style: product.style, sku: sku.spec, status, message };
}

/** Close only recognized promotional overlays, never the SKU or appeal dialog. */
export async function closeMerchantObstructions(page: Page) {
  for (const selector of ['[class*="index_module_closeBtn__"]', '[class*="redPacket"] [class*="close"]']) {
    for (const button of await page.locator(selector).all()) {
      if (await button.isVisible()) await button.click({ timeout: 1500 });
    }
  }
  const notices = page.getByRole('button', { name: '知道了', exact: true });
  for (const button of await notices.all()) {
    if (await button.isVisible()) await button.click({ timeout: 1500 });
  }
  // Some Taobao red-packet dialogs expose only an image as their close control.
  const redPacket = page.locator('div').filter({ hasText: /^百亿补贴红包[\s\S]*开心收下$/ });
  if (await redPacket.count() === 1 && await redPacket.isVisible()) {
    const close = redPacket.getByRole('img', { name: /关闭|close/i });
    if (await close.count() === 1) await close.click({ timeout: 1500 });
  }
}

async function focusedSpec(page: Page, combo: Locator) {
  const id = await combo.getAttribute('aria-activedescendant', { timeout: 1500 });
  if (!id) throw new Error('未读到规格下拉焦点，请检查当前页面');
  const mirror = page.locator(`[id=${JSON.stringify(id)}]`);
  const label = await mirror.count() ? await mirror.getAttribute('aria-label', { timeout: 1500 }) : '';
  if (label) return { id, name: label };
  const active = page.locator('.aurora-select-item-option-active:visible');
  const name = await active.count() === 1 ? (await active.innerText({ timeout: 1500 })).split('\n')[0].trim() : '';
  if (!name) throw new Error('未读到规格选项文字');
  return { id, name };
}

async function readSpecOptions(page: Page, combo: Locator, signal?: AbortSignal) {
  if (await combo.evaluate(e => e.tagName === 'SELECT')) {
    return combo.locator('option').allTextContents();
  }
  await combo.click();
  const names: string[] = [];
  const seen = new Set<string>();
  try {
    // Virtualized dropdowns expose a small mirror list. Traverse keyboard focus,
    // verifying labels, rather than assuming all options are in the initial DOM.
    for (let i = 0; i < 500; i++) {
      checkStopped(signal);
      const { id, name } = await focusedSpec(page, combo);
      if (seen.has(id)) return names;
      seen.add(id); names.push(name);
      await combo.press('ArrowDown');
    }
    throw new Error('规格数量超出本次可核对范围，已跳过');
  } finally { await combo.press('Escape'); }
}

async function selectComboOption(page: Page, combo: Locator, target: string, signal?: AbortSignal) {
  if (await combo.evaluate(e => e.tagName === 'SELECT')) {
    await combo.selectOption({ label: target });
    return;
  }
  await combo.click();
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    checkStopped(signal);
    const { id, name } = await focusedSpec(page, combo);
    if (name === target) {
      await combo.press('Enter');
      const selected = await selectedLabel(combo);
      if (selected !== target) throw new Error('下拉选项选择后回读不一致，未提交本条');
      return;
    }
    if (seen.has(id)) break;
    seen.add(id);
    await combo.press('ArrowDown');
  }
  await combo.press('Escape');
  throw new Error('目标规格不在当前下拉中，未提交本条');
}

async function selectedLabel(combo: Locator) {
  const label = await combo.evaluate(e => {
    if (e instanceof HTMLSelectElement) return e.value ? e.selectedOptions[0]?.text.trim() : '';
    const root = e.closest('.aurora-select, .ant-select') ?? e.parentElement;
    const item = root?.querySelector('.aurora-select-content-value, [class*="selection-item"]');
    if (item) return (item.getAttribute('title') || item.textContent || '').trim();
    if (root?.querySelector('[class*="selection-placeholder"]')) return '';
    if (root?.matches('.aurora-select, .ant-select')) return '';
    const text = (e instanceof HTMLInputElement ? e.parentElement?.innerText : e.textContent)?.trim();
    return text || '';
  }, undefined, { timeout: 1500 });
  return label && !/^(请选择|选择同款|选择本店同款)/.test(label) ? label : '';
}

async function manualSpecRows(page: Page, modal: Locator) {
  const fields = modal.locator('[role="combobox"][aria-label$=" 同款商品"], select[aria-label$=" 同款商品"]');
  const ids = await fields.evaluateAll(es => es.map(e => e.getAttribute('aria-label')?.match(/^SKU (\d+) 同款商品$/)?.[1]));
  if (ids.length && ids.every(Boolean) && new Set(ids).size === ids.length) {
    return Promise.all(ids.map(async id => {
      const group = modal.getByRole('group', { name: `SKU ${id}`, exact: true });
      return {
        id: id!,
        source: await group.count() === 1 ? group : page.getByRole('article', { name: `SKU ${id}`, exact: true, includeHidden: true }),
        product: modal.getByRole('combobox', { name: `SKU ${id} 同款商品`, exact: true }),
        spec: modal.getByRole('combobox', { name: `SKU ${id} 同款规格`, exact: true })
      };
    }));
  }
  const text = (await modal.innerText()).replace(/\s/g, '');
  if (ids.length || !/SKU信息本店同款商品本店同款规格/.test(text)) return [];
  const rows = [];
  for (const row of await modal.locator('tr, [role="row"]').all()) {
    const cells = row.locator(':scope > td, :scope > [role="cell"]');
    if (await cells.count() !== 3) continue;
    const product = cells.nth(1).getByRole('combobox');
    const spec = cells.nth(2).getByRole('combobox');
    if (await product.count() !== 1 || await spec.count() !== 1) return [];
    rows.push({ id: String(rows.length + 1), source: cells.first(), product, spec });
  }
  return rows;
}

// Keep only the last filled dialog per tab. Editing a spec by hand must not trigger another pass.
const lastAutoFill = new WeakMap<Page, { dialog: ElementHandle; selection: string }>();

async function forgetAutoFill(page: Page) {
  const previous = lastAutoFill.get(page);
  lastAutoFill.delete(page);
  await previous?.dialog.dispose().catch(() => undefined);
}

export async function matchCurrentAppeal(pages: Page[], options: { autoFill?: boolean; submit?: boolean; waitMs?: number; timeout?: number; signal?: AbortSignal } = {}): Promise<ManualSpecResult[]> {
  const dialogs = [];
  for (const page of pages) {
    // The SKU detail drawer also contains a “批量申诉” button. Only the form owns both fields.
    const forms = (scope: Locator) => scope.filter({ hasText: '批量申诉' })
      .filter({ has: page.getByRole('combobox', { name: / 同款商品$/ }).or(page.getByText('本店同款商品', { exact: true })) })
      .filter({ has: page.getByRole('combobox', { name: / 同款规格$/ }).or(page.getByText('本店同款规格', { exact: true })) });
    const dialog = forms(page.getByRole('dialog')).filter({ hasNot: forms(page.getByRole('dialog')) });
    const found = await dialog.count() ? dialog : forms(page.locator('.aurora-modal-content:visible, .ant-modal-content:visible'));
    const modals = await found.all();
    if (options.autoFill && !modals.length) await forgetAutoFill(page);
    for (const modal of modals) dialogs.push({ page, modal });
  }
  if (!dialogs.length && options.autoFill) return [];
  if (!dialogs.length) throw new Error(NO_APPEAL_DIALOG);
  if (dialogs.length > 1) throw new Error('有多个「批量申诉」弹窗，请只保留要匹配的一个。');
  const { page, modal } = dialogs[0];
  const rows = await manualSpecRows(page, modal);
  if (!rows.length && options.autoFill) return [];
  if (!rows.length) throw new Error('无法确认弹窗中的规格行，请检查商品是否加载完成。');
  if (!options.autoFill) await page.bringToFront();
  const readTitles = () => Promise.all(rows.map(row => selectedLabel(row.product)));
  const selectionKey = (titles: string[]) => JSON.stringify(rows.map(({ id }, i) => [id, titles[i]]));
  if (options.autoFill) {
    const current = await readTitles();
    if (await modal.locator('[role="combobox"][aria-expanded="true"]').count()) return [];
    if (!current.every(Boolean)) { await forgetAutoFill(page); return []; }
    const previous = lastAutoFill.get(page);
    if (previous?.selection === selectionKey(current) && await previous.dialog.isVisible().catch(() => false)) return [];
  }
  const original = await modal.elementHandle({ timeout: 1500 });
  const deadline = Date.now() + (options.waitMs ?? 120_000);
  let titles: string[] = [];
  while (true) {
    checkStopped(options.signal);
    if (!await original.isVisible()) throw new Error('原批量申诉弹窗已关闭，已停止。');
    const current = await readTitles();
    if (current.every(Boolean) && !await modal.locator('[role="combobox"][aria-expanded="true"]').count()
      && (await Promise.all(rows.map(async row => await row.spec.isVisible() && await row.spec.isEnabled({ timeout: 1500 })))).every(Boolean)) {
      if (current.every((title, i) => title === titles[i])) break;
      titles = current;
    } else {
      if (options.autoFill) { await original.dispose(); return []; }
      titles = [];
    }
    if (Date.now() >= deadline) throw new Error('本店同款商品尚未全部选好或规格未加载，未填写、未提交。');
    await delay(300);
  }
  const results: ManualSpecResult[] = [];
  const expected = new Map<string, string>();
  for (const [i, { id, product, spec, source }] of rows.entries()) {
    checkStopped(options.signal);
    if (!await original.isVisible()) throw new Error('批量申诉弹窗已关闭，已停止匹配。');
    const title = titles[i];
    const brand = brandFromProductTitle(title);
    const entry: ManualSpecResult = { id, brand, sku: `SKU ${id}`, status: 'failed', message: '无法读取当前行，请手动核对' };
    results.push(entry);
    try {
      entry.sku = await source.evaluate(e => {
        const first = (e as HTMLElement).innerText.trim().split('\n')[0].replace(/\s*(无同款|未申诉)$/, '').trim();
        const prefix = first.replace(/(?:…|\.{3})$/, '');
        const full = Array.from(e.querySelectorAll('[title]')).map(el => el.getAttribute('title')!)
          .find(title => prefix && title.startsWith(prefix) && title.includes('/'));
        return full || first;
      }, undefined, { timeout: 1500 });
      if (/…|\.{3}/.test(entry.sku)) { entry.message = '规格文字不完整，请手动核对'; continue; }
      if (!brand) { entry.message = '商品标题无法唯一识别斯凯奇或斐乐，请手动核对'; continue; }
      if (await selectedLabel(product) !== title) { entry.message = '本店同款商品已变化'; continue; }
      const existing = await selectedLabel(spec);
      const choices = existing ? [existing] : await readSpecOptions(page, spec, options.signal);
      const target = matchSelectedProductSpec(entry.sku, choices, title, brand);
      if (!target) {
        entry.status = existing ? 'failed' : 'unmatched';
        entry.message = existing ? '已选规格与颜色或尺码不符，保留原选择，本批未提交' : '未找到唯一匹配的颜色和尺码，已留空跳过';
        continue;
      }
      expected.set(id, target);
      if (existing) { entry.status = 'kept'; entry.message = existing; continue; }
      if (!await original.isVisible() || await selectedLabel(product) !== title || await selectedLabel(spec)) {
        entry.message = '本行选择已变化，未覆盖'; continue;
      }
      checkStopped(options.signal);
      await selectComboOption(page, spec, target, options.signal);
      if (await selectedLabel(spec) !== target) { entry.message = '规格回读不一致，请核对'; continue; }
      entry.status = 'matched'; entry.message = target;
    } catch {
      entry.message = '规格读取或选择失败，请手动核对';
    }
  }
  if (options.autoFill) {
    checkStopped(options.signal);
    await forgetAutoFill(page);
    lastAutoFill.set(page, { dialog: original, selection: selectionKey(titles) });
    return results;
  }
  if (options.submit === false || results.some(r => r.status === 'failed')) return results;
  const selected = results.filter(r => r.status === 'matched' || r.status === 'kept').map(r => ({ id: r.id, spec: r.sku }));
  if (!selected.length) return results;
  // A table without platform SKU IDs cannot be verified after submission.
  if (await modal.getByRole('combobox', { name: /^SKU \d+ 同款规格$/ }).count() !== rows.length) return results;
  const button = modal.getByRole('button', { name: /^(提交|确认)申诉$/ });
  const verify = async () => {
    if (!await original.isVisible() || await button.count() !== 1 || !await button.isEnabled()
      || await modal.getByRole('combobox', { name: /^SKU \d+ 同款商品$/ }).count() !== rows.length
      || await modal.locator('[role="combobox"][aria-expanded="true"]').count()
      || await modal.getByRole('combobox', { name: /^SKU \d+ 同款规格$/ }).count() !== rows.length)
      throw new Error('弹窗或提交按钮已变化，未提交。');
    for (const [i, row] of rows.entries()) {
      const article = page.getByRole('article', { name: `SKU ${row.id}`, exact: true, includeHidden: true });
      if (await article.count() !== 1 || !/未申诉/.test(await article.innerText())
        || await selectedLabel(row.product) !== titles[i] || await selectedLabel(row.spec) !== (expected.get(row.id) ?? ''))
        throw new Error('商品、规格或申诉状态已变化，未提交，请核对当前弹窗。');
    }
  };
  const confirmed = await confirmSelectedSkus(page, selected, button, options, verify);
  for (const entry of results) {
    if (entry.status === 'unmatched') continue;
    const outcome = confirmed.get(entry.id)!;
    entry.status = outcome.status === 'success' ? 'submitted' : 'failed';
    entry.message += ' · ' + outcome.message;
  }
  return results;
}

/** Submit once and confirm each selected SKU. A dismissed form is not acceptance. */
export async function submitMerchantSkuBatch(page: Page, skus: Sku[], product: Product, options: BatchOptions = {}) {
  checkStopped(options.signal);
  const results: MerchantRightsResult[] = [];
  const selected: Sku[] = [];
  for (const sku of skus) {
    checkStopped(options.signal);
    const source = page.getByRole('article', { name: `SKU ${sku.id}`, exact: true });
    if (await source.count() === 1 && /申诉中|申诉成功|申诉失败|申诉驳回|已申诉/.test(await source.innerText())) {
      throw new ProductAlreadyAppealed();
    }
    options.onStep?.(`匹配 ${product.style} · ${sku.spec}`);
    const combo = page.getByRole('combobox', { name: `SKU ${sku.id} 同款规格`, exact: true });
    const choices = await readSpecOptions(page, combo, options.signal);
    const match = matchMerchantSpec(sku.spec, choices, options.referenceColors, options.productGender, options.brand);
    if (!match) {
      results.push(result(product, sku, 'skipped', '本店无相同颜色和准确尺码的规格，已跳过'));
      continue;
    }
    await selectComboOption(page, combo, match, options.signal);
    selected.push(sku);
  }
  if (!selected.length) {
    await page.getByRole('button', { name: '取 消', exact: true }).last().click();
    return results;
  }
  const confirmed = await confirmSelectedSkus(page, selected, page.getByRole('button', { name: '提交申诉', exact: true }), options);
  for (const sku of selected) {
    const outcome = confirmed.get(sku.id)!;
    results.push(result(product, sku, outcome.status, outcome.message));
  }
  return skus.map(sku => results.find(item => item.id === `${product.productId}:${sku.id}`)!);
}

async function confirmSelectedSkus(page: Page, selected: Sku[], button: Locator, options: BatchOptions, verify?: () => Promise<void>) {
  checkStopped(options.signal);
  const timeout = options.timeout ?? 30_000;
  const results = new Map<string, { status: 'success' | 'failed'; message: string }>();
  const beforeAlerts = new Set(await page.getByRole('alert').allTextContents());
  const pager = page.getByTestId('sku-pagination');
  const submittedPage = await pager.count() ? Number(await pager.locator('li.aurora-pagination-item-active').getAttribute('title')) : 1;
  const remaining = await remainingAppeals(page);
  if (remaining === 0) throw new MerchantRightsPause(FULL);
  if (remaining !== undefined && selected.length > remaining) {
    throw new MerchantRightsPause(`今日申诉额度仅剩 ${remaining} 个，本批未提交，已暂停。请重新开始以更新额度。`);
  }
  await verify?.();
  checkStopped(options.signal);
  options.onStep?.(`提交共 ${selected.length} 项，等待逐项确认`);
  // No automatic second click: a timeout can occur after the server accepted it.
  await button.click({ timeout }).catch(() => undefined);
  const pending = new Map(selected.map(sku => [sku.id, sku]));
  const deadline = Date.now() + timeout;
  while (pending.size && Date.now() < deadline && !page.isClosed()) {
    const alerts = await page.getByRole('alert').allTextContents();
    const rejection = alerts.find(text => !beforeAlerts.has(text) && /失败|不足|上限|过期|请选择|频繁|错误|额度已满|额度已用完/.test(text));
    if (rejection) {
      for (const sku of pending.values()) results.set(sku.id, { status: 'failed', message: `提交申诉失败：${rejection.trim()}` });
      pending.clear(); break;
    }
    for (const sku of pending.values()) {
      const article = page.getByRole('article', { name: `SKU ${sku.id}`, exact: true });
      if (await article.count() !== 1) continue;
      const text = await article.innerText();
      if (/申诉中|申诉成功/.test(text)) {
        results.set(sku.id, { status: 'success', message: /申诉成功/.test(text) ? '平台显示申诉成功' : '已提交，平台显示申诉中' });
        pending.delete(sku.id);
      } else if (/申诉失败|申诉驳回/.test(text)) {
        results.set(sku.id, { status: 'failed', message: `平台未受理：${text.replace(/\s+/g, ' ')}` });
        pending.delete(sku.id);
      }
    }
    if (pending.size) {
      // Submission may reset pagination. Reopen the submitted page before checking.
      if (!await page.getByRole('button', { name: '提交申诉', exact: true }).isVisible() && await pager.count()) {
        const current = await pager.locator('li.aurora-pagination-item-active').getAttribute('title');
        if (current !== String(submittedPage)) await goSkuPage(page, submittedPage);
      }
      await page.waitForTimeout(150);
    }
  }
  for (const sku of pending.values()) results.set(sku.id, { status: 'failed', message: '未确认平台受理；请核对抖店，本程序不会自动重复提交' });
  return results;
}

async function waitSkuList(page: Page) {
  await page.getByRole('region', { name: 'SKU列表', exact: true }).waitFor();
  await page.waitForFunction(() => {
    const list = document.querySelector('[role="region"][aria-label="SKU列表"]');
    return list && list.getAttribute('aria-busy') !== 'true' &&
      (/无同款|有同款|申诉中|申诉成功|暂无/.test((list as HTMLElement).innerText));
  }, undefined, { timeout: 20_000 });
}

async function readPendingSkus(page: Page): Promise<Sku[]> {
  return page.getByRole('region', { name: 'SKU列表', exact: true }).getByRole('article').evaluateAll(es => es.flatMap(e => {
    const checkbox = e.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    const text = (e as HTMLElement).innerText;
    const id = e.getAttribute('aria-label')?.match(/^SKU (\d+)$/)?.[1];
    return id && checkbox && !checkbox.disabled && /无同款/.test(text) && /未申诉/.test(text) ? [{ id, spec: text.split('\n')[0] }] : [];
  }));
}

async function goSkuPage(page: Page, number: number) {
  const pager = page.getByTestId('sku-pagination');
  if (!await pager.count()) { await waitSkuList(page); return; }
  const current = await pager.locator('li.aurora-pagination-item-active').getAttribute('title');
  if (current !== String(number)) {
    const before = await page.getByRole('region', { name: 'SKU列表', exact: true }).innerText();
    await pager.getByRole('listitem', { name: String(number), exact: true }).click();
    await page.waitForFunction(old => {
      const list = document.querySelector('[role="region"][aria-label="SKU列表"]') as HTMLElement;
      return list && list.getAttribute('aria-busy') !== 'true' && list.innerText !== old;
    }, before, { timeout: 20_000 });
  }
  await waitSkuList(page);
}

async function currentProductPage(page: Page) {
  const active = page.locator('ul.aurora-pagination:visible li.aurora-pagination-item-active');
  return await active.count() ? Number(await active.getAttribute('title')) : 1;
}

async function restoreProductPage(page: Page, requested: number, manual = false) {
  const pager = page.locator('ul.aurora-pagination:visible');
  if (!await pager.count()) {
    if (requested !== 1) throw new Error('未找到商品分页控件，已停止，避免从第一页重复处理');
    return 1;
  }
  const numbers = await pager.locator('li[title]').evaluateAll(es => es.map(e => Number(e.getAttribute('title'))).filter(n => Number.isSafeInteger(n) && n > 0));
  if (!numbers.length) throw new Error('无法读取商品页码，已停止，避免从第一页重复处理');
  const last = Math.max(...numbers);
  if (manual && requested > last) throw new Error(`起始页超出范围，商品列表共 ${last} 页，请重新填写`);
  const target = Math.min(requested, last);
  let current = await currentProductPage(page);
  while (current !== target) {
    const before = manual ? await page.getByRole('region', { name: '商品列表', exact: true }).innerText() : null;
    const direct = pager.locator(`li[title="${target}"]`);
    const jump = pager.locator('li.aurora-pagination-jump-next');
    if (await direct.count()) await direct.click();
    else if (target >= current + 5 && await jump.count()) await jump.click();
    else await pager.locator(`li[title="${target > current ? '下一页' : '上一页'}"]`).click();
    await page.waitForFunction(({ previous, before }) => {
      const pager = Array.from(document.querySelectorAll('ul.aurora-pagination')).find(e => (e as HTMLElement).offsetWidth > 0);
      const active = pager?.querySelector('li.aurora-pagination-item-active');
      const list = document.querySelector('[aria-label="商品列表"]') as HTMLElement | null;
      return active && active.getAttribute('title') !== String(previous) && list && list.getAttribute('aria-busy') !== 'true' &&
        (before === null || list.innerText !== before) &&
        (list.querySelector('article') || /暂无|没有/.test(list.innerText));
    }, { previous: current, before }, { timeout: 20_000 });
    const next = await currentProductPage(page);
    if (next === current || (target > current ? next > target && !await direct.count() : next < target && !await direct.count())) {
      throw new Error('商品页码未能恢复，已停止避免重复处理');
    }
    current = next;
  }
  return current;
}

function allowedReferenceUrl(href: string) {
  const url = new URL(href, 'https://www.taobao.com');
  if (url.protocol !== 'https:' || !['item.taobao.com', 'detail.tmall.com'].includes(url.hostname) || !/^\d+$/.test(url.searchParams.get('id') ?? '')) {
    throw new Error('未找到可核对的淘宝旗舰店商品详情链接');
  }
  return url.href;
}

async function needsTaobaoLogin(page: Page) {
  const url = new URL(page.url());
  if (/^(login|passport)\.(taobao|tmall)\.com$/.test(url.hostname)) return true;
  // A header link saying “请登录” can coexist with a usable search page.
  return page.locator('iframe[src*="//login.taobao.com/"]:visible, iframe[src*="//login.tmall.com/"]:visible, #login-form:visible, #J_LoginBox:visible')
    .or(page.getByRole('dialog').filter({ hasText: /扫码登录|密码登录|手机淘宝扫码/ })).first().isVisible();
}

// The platform may redirect well after DOMContentLoaded, including while opening 参数.
async function waitTaobaoReady(page: Page, options: MerchantRightsOptions, ready: (afterLogin: boolean) => Promise<boolean>, failure: string, timeout = 15_000) {
  let deadline = Date.now() + timeout;
  let prompted = false;
  let afterLogin = false;
  while (true) {
    checkStopped(options.signal);
    if (page.isClosed()) throw new MerchantRightsPause('淘宝页面已关闭，任务已暂停，重新开始可继续当前商品。');
    if (await needsTaobaoLogin(page)) {
      if (!prompted) {
        prompted = true;
        await page.bringToFront();
        options.onStep?.('等待淘宝登录，请在当前页面完成验证，随后自动继续当前商品。');
      }
      afterLogin = true;
      deadline = Date.now() + timeout;
    } else {
      try {
        if (await ready(afterLogin)) {
          if (prompted) options.onStep?.('已恢复查款，继续处理当前商品');
          return;
        }
      } catch (error) {
        if (!page.isClosed() && !await needsTaobaoLogin(page)) throw error;
      }
      afterLogin = false;
      if (Date.now() >= deadline) {
        if (prompted) throw new MerchantRightsPause('验证后未能恢复淘宝查款页，任务已暂停，请核对后继续当前商品。');
        throw new Error(failure);
      }
    }
    await delay(250);
  }
}

async function searchTaobao(page: Page, imagePath: string, options: MerchantRightsOptions): Promise<Page> {
  const search = page.getByText('搜同款', { exact: true });
  const upload = page.getByText('上传图片', { exact: true });
  const file = page.locator('#image-search-custom-file-input');
  const button = page.locator('.image-search-success-wrapper-active').getByText('搜索', { exact: true });
  let results: Page | undefined;
  const capture = (popup: Page) => { results = popup; };
  page.once('popup', capture);
  try {
    let uploaded = false;
    let clicked = false;
    await waitTaobaoReady(page, options, async afterLogin => {
      if (results) return true;
      if (afterLogin) uploaded = clicked = false;
      if (!uploaded) {
        if (!await search.isVisible()) return false;
        await closeMerchantObstructions(page);
        if (!await upload.isVisible()) await search.click({ timeout: 2000 });
        if (await needsTaobaoLogin(page)) return false;
        await closeMerchantObstructions(page);
        if (!await upload.isVisible() && !await file.count()) return false;
        try { await file.setInputFiles(imagePath, { timeout: 3000 }); }
        catch (cause) { throw new Error('淘宝图片上传失败，请检查搜同款面板和登录状态', { cause }); }
        uploaded = true;
      }
      if (!clicked && await button.isVisible()) {
        try { await button.click({ timeout: 1500 }); }
        catch (cause) { throw new Error('淘宝搜图未打开结果页，请检查页面遮挡或登录状态', { cause }); }
        clicked = true;
      }
      return Boolean(results);
    }, '淘宝搜图未打开结果页，请检查页面遮挡或登录状态');
  } finally { page.off('popup', capture); }
  if (!results) throw new MerchantRightsPause('未返回搜图结果，已暂停并保留当前商品。');
  await results.waitForLoadState('domcontentloaded');
  return results;
}

async function readReference(page: Page, imagePath: string, options: MerchantRightsOptions, brand: MerchantRightsInput['brand']) {
  let results = await searchTaobao(page, imagePath, options);
  let reloaded = false;
  let repeated = false;
  while (true) {
    await waitTaobaoReady(results, options, async () => {
      if (await results.locator('[id^="item_id_"]').first().isVisible()) return true;
      if (new URL(results.url()).hostname === 'www.taobao.com') {
        if (repeated) throw new MerchantRightsPause('淘宝未返回原搜图结果，已暂停并保留当前商品。');
        return true;
      }
      if (!reloaded && await results.getByText(/网络信号走丢/).first().isVisible()) {
        reloaded = true;
        await results.reload({ waitUntil: 'domcontentloaded' });
      }
      return false;
    }, '淘宝搜同款未返回商品，请检查登录和网络');
    if (new URL(results.url()).hostname !== 'www.taobao.com') break;
    await results.close();
    repeated = true;
    results = await searchTaobao(page, imagePath, options);
  }
  await closeMerchantObstructions(results);
  const cards = results.locator('[id^="item_id_"]');
  const candidates = await cards.evaluateAll((es, brand) => es.flatMap(e => {
    const text = (e as HTMLElement).innerText;
    const href = e.getAttribute('href');
    const flagship = brand === 'fila' ? /(?:\bfila\b|斐乐).*旗舰店/i : /skechers.*旗舰店|斯凯奇.*旗舰店/i;
    return flagship.test(text) && href && !href.includes('mclick.simba') ? [{ text, href }] : [];
  }), brand);
  const candidate = candidates[0];
  if (!candidate) throw new Error('搜图结果未找到' + MERCHANT_BRANDS[brand] + '旗舰店的商品详情');
  const target = new URL(allowedReferenceUrl(candidate.href));
  const detail = results;
  await detail.goto(target.href, { waitUntil: 'domcontentloaded' });
  const label = brand === 'fila' ? /^(货号(?:\s*[（(]产品型号[）)])?|款号|品名)$/ : /^(货号|款号|品名)$/;
  const parameter = detail.getByText(label).filter({ visible: true }).first();
  const tab = detail.getByText('参数', { exact: true }).filter({ visible: true }).first();
  let opened = false;
  let restored = false;
  await waitTaobaoReady(detail, options, async afterLogin => {
    if (afterLogin) opened = false;
    const current = new URL(detail.url());
    if (current.hostname === 'www.taobao.com' && !restored) {
      restored = true;
      opened = false;
      await detail.goto(target.href, { waitUntil: 'domcontentloaded' });
      return false;
    }
    if (!['detail.tmall.com', 'item.taobao.com'].includes(current.hostname) || current.searchParams.get('id') !== target.searchParams.get('id')) {
      if (await parameter.isVisible()) throw new MerchantRightsPause('淘宝详情与原商品不一致，已暂停，未提交申诉。');
      return false;
    }
    if (await parameter.isVisible()) return true;
    if (!opened && await tab.isVisible()) {
      await closeMerchantObstructions(detail);
      await tab.click({ timeout: 1500 });
      opened = true;
    }
    return false;
  }, '淘宝商品详情未显示货号或款号', 20_000);
  const styles = extractStyleNumbers(await detail.locator('body').innerText(), brand);
  const colors = await detail.locator('[class*="skuOptionsArea"]').count()
    ? await detail.locator('[class*="skuOptionsArea"]').innerText() : '';
  // Read rendered color labels; no internal Taobao API or application state.
  const referenceColors = colors.split('\n').filter(line => /[A-Z]{2,8}/.test(line));
  return { styles, referenceColors };
}

async function findShopProduct(page: Page, style: string) {
  await closeMerchantObstructions(page);
  await page.getByRole('tab', { name: '售卖中', exact: true }).click();
  await page.getByPlaceholder('请输入货号', { exact: true }).fill(style);
  await closeMerchantObstructions(page);
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await page.waitForFunction(style => new URL(location.href).searchParams.get('sov_category_property_artnumber') === style, style);
  await page.waitForFunction(style => {
    const text = document.body.innerText;
    const rows = Array.from(document.querySelectorAll('tr')).map(e => e.innerText).filter(t => /ID\s*[:：]\s*\d+/.test(t));
    return !/商品列表加载中|加载中…/.test(text) &&
      (rows.length ? rows.every(t => t.match(/货号\s*[:：]\s*([^\s]+)/)?.[1] === style) : /未找到符合条件|暂无数据/.test(text));
  }, style);
  const products = await page.getByRole('row').evaluateAll(rows => rows.flatMap(row => {
    const cells = Array.from(row.querySelectorAll('td')).map(e => (e as HTMLElement).innerText);
    const info = cells[1] ?? '';
    const id = info.match(/ID\s*[:：]\s*(\d+)/)?.[1];
    if (!id) return [];
    const saleText = cells[4]?.split('\n')[0].trim() ?? '';
    const sales = Number(saleText.replace(/[,，+]/g, '').replace('万', '')) * (saleText.includes('万') ? 10000 : 1);
    return [{ id, title: info.split('\n').find(line => line.trim() && line.trim() !== '.') ?? info, sales }];
  }));
  return products.filter(p => Number.isFinite(p.sales)).sort((a, b) => b.sales - a.sales)[0] ?? null;
}

async function cancelBatch(page: Page) {
  if (await page.getByRole('button', { name: '提交申诉', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '取 消', exact: true }).last().click();
    await page.getByRole('button', { name: '提交申诉', exact: true }).waitFor({ state: 'hidden' });
  }
}

async function returnToProductList(page: Page) {
  await cancelBatch(page);
  const back = page.getByRole('button', { name: '返回商品详情', exact: true });
  if (await back.isVisible()) { await back.click(); await back.waitFor({ state: 'hidden' }); }
}

export async function runMerchantRightsPage(page: Page, input: MerchantRightsInput, options: MerchantRightsOptions = {}) {
  validateMerchantRightsInput(input);
  const context = page.context();
  const ownedPages = new Set<Page>();
  const trackPopup = (created: Page) => { ownedPages.add(created); created.on('popup', trackPopup); };
  const createPage = async (url: string) => {
    checkStopped(options.signal);
    const created = await context.newPage();
    if (url !== TAOBAO_HOME) trackPopup(created);
    await created.goto(url, { waitUntil: 'domcontentloaded' });
    await created.bringToFront();
    return created;
  };
  const directory = await mkdtemp(join(tmpdir(), 'doudian-rights-'));
  let stage = '打开上架品牌同款';
  let remaining = 400;
  const step = (message: string) => { checkStopped(options.signal); stage = message; options.onStep?.(message); };
  try {
    await closeMerchantObstructions(page);
    if (/\/login\//.test(page.url())) throw new Error('抖店登录已过期，请先在店铺浏览器登录并保存');
    await returnToProductList(page);
    step('打开商家权益 · 上架品牌同款');
    const list = page.getByRole('region', { name: '商品列表', exact: true });
    if (!await list.isVisible()) {
      await page.locator('[class*="taskCard-"]').filter({ hasText: '上架品牌同款' }).getByText('去完成', { exact: true }).click();
    }
    await list.waitFor();
    // Clear a previous manual/test search once; never search for individual products.
    const search = page.getByPlaceholder('请输入商品名称', { exact: true });
    if (await search.count() && (await search.inputValue()).trim()) {
      await search.fill('');
      await search.press('Enter');
    }
    await page.waitForFunction(() => {
      const list = document.querySelector('[aria-label="商品列表"]') as HTMLElement | null;
      return list && list.getAttribute('aria-busy') !== 'true' && (list.querySelector('article') || /暂无|没有/.test(list.innerText));
    }, undefined, { timeout: 20_000 });
    let productPage = await currentProductPage(page);
    let resume = input.startPage === undefined ? options.progress : undefined;
    if (input.startPage !== undefined) {
      step(`前往第 ${input.startPage} 页，从第一款开始`);
      productPage = await restoreProductPage(page, input.startPage, true);
    } else if (resume) {
      step(`恢复进度：第${resume.page}页，第${resume.index + 1}个商品`);
      productPage = await restoreProductPage(page, resume.page);
    }
    const processed = new Set<string>();
    let lastPage = '';
    while (true) {
      checkStopped(options.signal);
      const cards = list.locator('article');
      await cards.first().waitFor();
      const products = await cards.evaluateAll(es => es.map(e => ({
        text: (e as HTMLElement).innerText, image: e.querySelector('img')?.getAttribute('src') ?? ''
      })));
      const fingerprint = JSON.stringify(products.map(p => p.text.split('\n')[0]));
      if (fingerprint === lastPage) throw new Error('商品分页未变化，已停止避免重复处理');
      lastPage = fingerprint;
      let startIndex = 0;
      const resumedProduct = resume?.page === productPage ? resume : undefined;
      if (resumedProduct) {
        const anchor = products.findIndex(item => resumedProduct.productTitle
          ? item.text.split('\n')[0].trim() === resumedProduct.productTitle.trim()
          : Boolean(resumedProduct.productId) && productIdentifier(item.image, item.text.split('\n')[0]) === resumedProduct.productId);
        startIndex = anchor >= 0 ? anchor : Math.min(resumedProduct.index, products.length);
      }
      resume = undefined;
      const nextPageButton = page.getByRole('listitem', { name: '下一页', exact: true }).getByRole('button');
      const hasNextPage = await nextPageButton.count() > 0 && await nextPageButton.isEnabled();
      for (let index = startIndex; index < products.length; index++) {
        const item = products[index];
        const title = item.text.split('\n')[0];
        const productId = productIdentifier(item.image, title);
        const product: Product = { productId, title, style: '' };
        checkStopped(options.signal);
        const handled = new Set(resumedProduct?.productId === productId ? resumedProduct.handledSkuIds : []);
        const position = { page: productPage, index, productId, productTitle: title };
        const saveCurrent = () => options.onCheckpoint?.(handled.size ? { ...position, handledSkuIds: [...handled] } : position);
        saveCurrent();
        let paused = false;
        const advance = () => {
          const next = products[index + 1];
          if (!next && hasNextPage) {
            options.onCheckpoint?.({ page: productPage + 1, index: 0, productId: '' });
            return;
          }
          options.onCheckpoint?.({ page: productPage, index: index + 1, productId: next ? productIdentifier(next.image, next.text.split('\n')[0]) : '', productTitle: next ? next.text.split('\n')[0] : '' });
        };
        if (processed.has(productId)) { advance(); continue; }
        processed.add(productId);
        try {
          step(`读取商品：${title}`);
          await cards.filter({ hasText: title }).getByRole('button', { name: /查看SKU/ }).click();
          await waitSkuList(page);
          const available = await remainingAppeals(page);
          if (available !== undefined) remaining = Math.min(remaining, available);
          if (!remaining) throw new MerchantRightsPause(FULL);
          if (await page.getByText('该商品下的所有无同款SKU本月已申诉，每个SKU每月限1次', { exact: true }).isVisible()) {
            options.onResult?.(result(product, { id: 'product', spec: '' }, 'skipped', '该商品全部无同款SKU本月已申诉，整款跳过'));
            continue;
          }
          if (await hasPreviousAppeal(page, handled)) throw new ProductAlreadyAppealed();
          step(`检查全部SKU：${title}`);
          let skuPage = 1;
          while (!(await readPendingSkus(page)).some(s => !handled.has(s.id))) {
            checkStopped(options.signal);
            const next = page.getByTestId('sku-pagination').getByRole('button', { name: 'right', exact: true });
            if (!await next.count() || !await next.isEnabled()) { skuPage = 0; break; }
            await goSkuPage(page, ++skuPage);
            if (await hasPreviousAppeal(page, handled)) throw new ProductAlreadyAppealed();
          }
          if (!skuPage) {
            options.onResult?.(result(product, { id: 'product', spec: '' }, 'skipped', '已检查全部SKU页，没有可勾选的未申诉无同款SKU，整款跳过'));
            continue;
          }
          if (available === undefined) {
            const refreshed = await remainingAppeals(page);
            if (refreshed === undefined) throw new MerchantRightsPause('未读到今日申诉额度，已暂停，请检查抖店页面。');
            remaining = Math.min(remaining, refreshed);
            if (!remaining) throw new MerchantRightsPause(FULL);
          }
          const image = page.locator('section > img');
          const src = await image.getAttribute('src');
          if (!src || !new URL(src).hostname.endsWith('.byteimg.com')) throw new Error('未读到商品原图，已跳过');
          const response = await page.request.get(src);
          if (!response.ok()) throw new Error('保存商品图片失败');
          const imagePath = join(directory, `${productId}.png`);
          await writeFile(imagePath, await response.body());
          const selectAll = page.getByRole('checkbox', { name: '全选当前页可申诉SKU', exact: true });
          if (!await selectAll.count()) throw new Error('页面未显示SKU全选框，未提交当前商品');
          if ((await readPendingSkus(page)).length <= remaining && !handled.size && await selectAll.isEnabled()) await selectAll.check();
          step(`淘宝搜同款：${title}`);
          const existing = findReusablePage(context.pages(), TAOBAO_HOME);
          const taobao = existing ?? await createPage(TAOBAO_HOME);
          taobao.on('popup', trackPopup);
          let reference;
          try {
            await taobao.bringToFront();
            // Never let a previous upload's active search button submit the wrong image.
            if (existing && !await needsTaobaoLogin(taobao) && await taobao.locator('.image-search-success-wrapper-active').first().isVisible()) {
              await taobao.reload({ waitUntil: 'domcontentloaded' });
            }
            reference = await readReference(taobao, imagePath, options, input.brand);
          } finally {
            taobao.off('popup', trackPopup);
          }
          if (reference.styles.length !== 1) {
            options.onResult?.(result(product, { id: 'product', spec: '' }, 'skipped', reference.styles.length > 1 ? `多个款号（${reference.styles.join('、')}），整款跳过` : '未识别到明确款号，整款跳过'));
            continue;
          }
          product.style = reference.styles[0];
          step(`本店售卖中查询款号 ${product.style}`);
          const management = await createPage('https://fxg.jinritemai.com/ffa/g/list');
          const shopProduct = await findShopProduct(management, product.style);
          if (!shopProduct) {
            options.onResult?.(result(product, { id: 'product', spec: '' }, 'skipped', '本店售卖中搜索不到该款，整款跳过'));
            continue;
          }
          step(`已选最高销量链接 ${shopProduct.id}（销量 ${shopProduct.sales}）`);
          await page.bringToFront();
          while (true) {
            checkStopped(options.signal);
            await goSkuPage(page, skuPage);
            if (await hasPreviousAppeal(page, handled)) throw new ProductAlreadyAppealed();
            const skus = await readPendingSkus(page);
            const pending = skus.filter(s => !handled.has(s.id));
            if (pending.length) {
              remaining = Math.min(remaining, (await remainingAppeals(page)) ?? remaining);
              if (!remaining) throw new MerchantRightsPause(FULL);
              const targets = pending.slice(0, remaining);
              await selectSkus(page, skus, targets);
              await page.getByRole('button', { name: '批量申诉', exact: true }).click();
              const combo = page.getByRole('combobox', { name: `SKU ${targets[0].id} 同款商品`, exact: true });
              await combo.click();
              await page.getByRole('textbox', { name: '搜索商品名称/商品ID', exact: true }).fill(shopProduct.id);
              const option = page.locator('.aurora-select-item-option').filter({ hasText: shopProduct.id });
              await option.waitFor({ timeout: 5000 });
              await option.click();
              const results = await submitMerchantSkuBatch(page, targets, product, {
                ...options, brand: input.brand, referenceColors: reference.referenceColors, productGender: shopProduct.title
              });
              if (results.some(r => r.status === 'failed' && /额度|申诉.*上限/.test(r.message))) {
                throw new MerchantRightsPause('平台提示今日申诉额度不足，已暂停。请在额度恢复后继续。');
              }
              for (const entry of results) { handled.add(entry.id.split(':')[1]); options.onResult?.(entry); }
              remaining -= results.filter(r => r.status === 'success' || r.message.includes('未确认平台受理')).length;
              if (results.some(r => r.message.includes('未确认平台受理')) && !remaining) {
                throw new MerchantRightsPause('最后一批申诉的受理状态未确认，已暂停，请核对平台额度和申诉记录。');
              }
              await cancelBatch(page);
              remaining = Math.min(remaining, (await remainingAppeals(page)) ?? remaining);
              if (pending.length > targets.length) {
                if (!remaining) throw new MerchantRightsPause(FULL);
                continue;
              }
            }
            // Return to the known page after submission before deciding whether next exists.
            await goSkuPage(page, skuPage);
            const next = page.getByTestId('sku-pagination').getByRole('button', { name: 'right', exact: true });
            if (!await next.count() || !await next.isEnabled()) break;
            skuPage++;
          }
        } catch (caught) {
          if (caught instanceof MerchantRightsPause) {
            paused = true;
            saveCurrent();
            throw caught;
          }
          if (options.signal?.aborted) throw caught;
          const reason = caught instanceof Error ? new Error(caught.message.split('\n')[0]) : caught;
          options.onResult?.(result(product, { id: 'product', spec: '' }, caught instanceof ProductAlreadyAppealed ? 'skipped' : 'failed',
            caught instanceof ProductAlreadyAppealed ? caught.message : `${stage}失败：${formatAutomationError(reason, '页面控件未就绪或网络异常')}`));
        } finally {
          // Close only pages created by this product. Keep the shared shop browser alive.
          for (const created of ownedPages) await created.close().catch(() => undefined);
          ownedPages.clear();
          if (!page.isClosed()) {
            await returnToProductList(page);
          }
          if (!options.signal?.aborted && !paused) advance();
        }
        if (!remaining) throw new MerchantRightsPause(FULL);
      }
      if (!hasNextPage) break;
      const before = await list.innerText();
      await nextPageButton.click();
      await page.waitForFunction(old => {
        const list = document.querySelector('[aria-label="商品列表"]') as HTMLElement;
        return list && list.getAttribute('aria-busy') !== 'true' && list.innerText !== old;
      }, before, { timeout: 20_000 });
      productPage = await currentProductPage(page);
      options.onCheckpoint?.({ page: productPage, index: 0, productId: '' });
    }
  } finally {
    for (const created of ownedPages) await created.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runMerchantRights(profile: ShopAuthStorage, input: MerchantRightsInput, options: MerchantRightsOptions = {}) {
  const valid = validateMerchantRightsInput(input);
  const { page } = await openDoudianShopPage(profile, MERCHANT_RIGHTS_URL, { headless: false, newPage: false });
  await runMerchantRightsPage(page, valid, options);
}
