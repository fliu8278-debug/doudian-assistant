import { Router } from 'express';
import { getShopAuthStorage } from '../../db/shops';
import { newExecutionId, saveExecutionRun } from '../../db/executionRecords';
import { openDoudianShopPage, openShopTabs, TAOBAO_HOME } from '../../rpa/doudianSession';
import { matchCurrentAppeal, runMerchantRights } from '../../rpa/merchantRights';
import { MERCHANT_BRANDS, MERCHANT_RIGHTS_URL, validateMerchantRightsInput, type MerchantBrand } from '../../shared/merchantRights';
import { MerchantRightsQueue } from '../merchantRightsQueue';
import { db } from '../db';

const defaultQueue = new MerchantRightsQueue(async (input, options) => {
  await runMerchantRights(getShopAuthStorage(db, input.shopId), input, options);
}, db);

export function createMerchantRightsRouter(queue = defaultQueue) {
  const router = Router();
  const matching = new Set<string>();
  router.post(['/merchant-rights/match', '/merchant-rights/auto-fill'], async (request, response) => {
    const shopId = String(request.body?.shopId ?? '').trim();
    if (matching.has(shopId) || ['running', 'stopping'].includes(queue.latest(shopId)?.status ?? '')) {
      response.status(409).json({ error: '请等待本次匹配完成或先停止自动任务。' }); return;
    }
    const autoFill = !/\/match\/?$/i.test(request.path);
    const submit = autoFill ? false : request.body?.submit;
    if (!shopId || typeof submit !== 'boolean') {
      response.status(400).json({ error: '请在商家权益页面选择仅匹配规格或匹配并提交。' }); return;
    }
    const controller = new AbortController();
    response.on('close', () => controller.abort());
    matching.add(shopId);
    try {
      const rows = await matchCurrentAppeal(openShopTabs(shopId, MERCHANT_RIGHTS_URL), { autoFill, submit, signal: controller.signal });
      if (!rows.length) { response.status(204).end(); return; }
      const brands = [...new Set(rows.map(r => r.brand ? MERCHANT_BRANDS[r.brand] : '品牌未识别'))].join('、');
      const accepted = rows.filter(r => r.status === 'submitted').length;
      const failed = rows.filter(r => r.status === 'failed').length;
      const skipped = rows.filter(r => r.status === 'unmatched').length;
      const filled = rows.filter(r => r.status === 'matched').length;
      const kept = rows.filter(r => r.status === 'kept').length;
      const successCount = submit ? accepted : filled + kept;
      const message = !submit ? `已填 ${filled} 项，保留 ${kept} 项，跳过 ${skipped} 项，需核对 ${failed} 项。未提交申诉。`
        : skipped === rows.length ? `全部 ${skipped} 项均未匹配，已跳过，未提交。`
        : rows.some(r => r.status === 'matched' || r.status === 'kept')
          ? '本批未提交，请核对逐行结果和抖店中的规格。'
          : `平台已受理 ${accepted} 项，跳过 ${skipped} 项。${failed ? `另有 ${failed} 项需核对，请查看逐行结果。` : ''}`;
      saveExecutionRun(db, {
        id: newExecutionId(), kind: 'merchantRights', title: `商家权益 · ${brands} · ${submit ? '手动选品申诉' : '仅匹配规格'}`,
        totalCount: rows.length, successCount, failedCount: failed, message,
        status: failed === rows.length ? 'failed' : successCount === rows.length ? 'success' : 'partial',
        tasks: rows.map(r => ({ ...r, status: r.status === 'submitted' || (!submit && (r.status === 'matched' || r.status === 'kept'))
          ? 'success' : r.status === 'failed' ? 'failed' : 'skipped' }))
      });
      response.json({ rows, message });
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : '无法匹配当前弹窗，请检查店铺浏览器。' });
    } finally { matching.delete(shopId); }
  });
  router.post('/merchant-rights', (request, response) => {
    try {
      const input = validateMerchantRightsInput({
        shopId: String(request.body?.shopId ?? ''), brand: request.body?.brand as MerchantBrand, startPage: request.body?.startPage
      });
      if (matching.has(input.shopId)) { response.status(409).json({ error: '正在匹配当前弹窗，请稍后再启动自动任务。' }); return; }
      if (queue === defaultQueue) getShopAuthStorage(db, input.shopId);
      response.status(202).json(queue.start(input));
    } catch (caught) { response.status(400).json({ error: caught instanceof Error ? caught.message : '启动商家权益失败' }); }
  });
  router.get('/merchant-rights', (request, response) => { response.json({ task: queue.latest(String(request.query.shopId ?? '')) }); });
  router.get('/merchant-rights/:id', (request, response) => {
    const task = queue.get(request.params.id);
    if (!task) { response.status(404).json({ error: '商家权益任务不存在' }); return; }
    response.json(task);
  });
  router.post('/merchant-rights/:id/stop', async (request, response) => {
    const task = await queue.stop(request.params.id);
    if (!task) { response.status(404).json({ error: '商家权益任务不存在' }); return; }
    response.json(task);
  });
  router.post('/merchant-rights-login', async (request, response) => {
    try {
      const shopId = String(request.body?.shopId ?? '');
      if (['running', 'stopping'].includes(queue.latest(shopId)?.status ?? '')) throw new Error('任务执行中，请在已经打开的淘宝页登录');
      await openDoudianShopPage(getShopAuthStorage(db, shopId), TAOBAO_HOME, { headless: false });
      response.json({ opened: true });
    } catch (caught) { response.status(400).json({ error: caught instanceof Error ? caught.message : '打开淘宝登录失败' }); }
  });
  return router;
}
export const merchantRightsRouter = createMerchantRightsRouter();
