import { createServer } from 'node:http';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { PriceAppealQueue } from '../priceAppealQueue';

// Importing a router for tests must not update the user's local task database.
vi.mock('../db', () => ({ db: { prepare: () => ({ run: () => undefined }) } }));
import { createPriceAppealsRouter } from './priceAppeals';

it('验证输入、启动、恢复查询、停止和不存在的任务均经过接口处理', async () => {
  const queue = new PriceAppealQueue(async (_input, options) => {
    await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  const app = express();
  app.use(express.json());
  app.use('/api', createPriceAppealsRouter(queue));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/api/price-appeals`;
  const post = (body: unknown) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    expect((await post({ shopId: 'test', campaignUrl: 'https://example.com', reason: '理由' })).status).toBe(400);
    const started = await post({
      shopId: 'test',
      campaignUrl: 'https://fxg.jinritemai.com/ffa/merchant/parent-campaign-detail?id=7390938114841329970',
      reason: '已经和全网做了对比，是最低价'
    });
    expect(started.status).toBe(202);
    const task = await started.json() as { id: string };
    await expect((await fetch(`${url}?shopId=test`)).json()).resolves.toMatchObject({ task: { id: task.id, status: 'running' } });
    await expect((await fetch(`${url}/${task.id}/stop`, { method: 'POST' })).json()).resolves.toMatchObject({ status: 'paused' });
    await expect((await fetch(`${url}/${task.id}`)).json()).resolves.toMatchObject({ status: 'paused' });
    expect((await fetch(`${url}/missing`)).status).toBe(404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
