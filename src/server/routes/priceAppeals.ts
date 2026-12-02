import { Router } from 'express';
import { getShopAuthStorage } from '../../db/shops';
import { runPriceAppeals, validatePriceAppealInput } from '../../rpa/priceAppeal';
import { PriceAppealQueue } from '../priceAppealQueue';
import { db } from '../db';

const defaultQueue = new PriceAppealQueue(async (input, options) => {
  await runPriceAppeals(getShopAuthStorage(db, input.shopId), input, options);
}, db);

export function createPriceAppealsRouter(queue = defaultQueue) {
  const router = Router();
  router.post('/price-appeals', (request, response) => {
    try {
      const input = validatePriceAppealInput({
        shopId: String(request.body?.shopId ?? ''),
        campaignUrl: String(request.body?.campaignUrl ?? ''),
        reason: String(request.body?.reason ?? '')
      });
      response.status(202).json(queue.start(input));
    } catch (caught) {
      response.status(400).json({ error: caught instanceof Error ? caught.message : '申诉参数不正确' });
    }
  });
  router.get('/price-appeals', (request, response) => {
    response.json({ task: queue.latest(String(request.query.shopId ?? '')) });
  });
  router.get('/price-appeals/:id', (request, response) => {
    const task = queue.get(request.params.id);
    if (!task) { response.status(404).json({ error: '申诉议价任务不存在' }); return; }
    response.json(task);
  });
  router.post('/price-appeals/:id/stop', async (request, response) => {
    const task = await queue.stop(request.params.id);
    if (!task) { response.status(404).json({ error: '申诉议价任务不存在' }); return; }
    response.json(task);
  });
  return router;
}

export const priceAppealsRouter = createPriceAppealsRouter();
