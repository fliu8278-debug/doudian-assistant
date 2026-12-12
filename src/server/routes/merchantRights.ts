import { Router } from 'express';
import { getShopAuthStorage } from '../../db/shops';
import { openDoudianShopPage } from '../../rpa/doudianSession';
import { runMerchantRights } from '../../rpa/merchantRights';
import { validateMerchantRightsInput, type MerchantBrand } from '../../shared/merchantRights';
import { MerchantRightsQueue } from '../merchantRightsQueue';
import { db } from '../db';

const defaultQueue = new MerchantRightsQueue(async (input, options) => {
  await runMerchantRights(getShopAuthStorage(db, input.shopId), input, options);
}, db);

export function createMerchantRightsRouter(queue = defaultQueue) {
  const router = Router();
  router.post('/merchant-rights', (request, response) => {
    try {
      const input = validateMerchantRightsInput({
        shopId: String(request.body?.shopId ?? ''), brand: request.body?.brand as MerchantBrand, startPage: request.body?.startPage
      });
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
      const { page } = await openDoudianShopPage(getShopAuthStorage(db, shopId), 'https://www.taobao.com/', { headless: false, newPage: true });
      await page.bringToFront();
      response.json({ opened: true });
    } catch (caught) { response.status(400).json({ error: caught instanceof Error ? caught.message : '打开淘宝登录失败' }); }
  });
  return router;
}
export const merchantRightsRouter = createMerchantRightsRouter();
