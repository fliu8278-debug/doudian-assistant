import { createServer } from 'node:http';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { MerchantRightsQueue } from '../merchantRightsQueue';

// Router tests must never open or update the user's task database.
vi.mock('../db', () => ({ db: { prepare: () => ({ run: () => undefined }) } }));
import { createMerchantRightsRouter } from './merchantRights';

it('两个品牌均可启动和停止，拒绝其他品牌，查询任务按店铺隔离', async () => {
  const queue = new MerchantRightsQueue(async (_input, options) => {
    await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
  });
  const app = express();
  app.use(express.json());
  app.use('/api', createMerchantRightsRouter(queue));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/api/merchant-rights`;
  const post = (body: unknown) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  let taskId = '';
  try {
    const poll = () => fetch(url + '/auto-fill/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'test', submit: true }) });
    expect((await poll()).status).toBe(204);
    const legacy = await fetch(url + '/match', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'test', brand: 'skechers' }) });
    expect(legacy.status).toBe(400);
    expect((await legacy.json()).error).toContain('匹配并提交');
    const noDialog = await fetch(url + '/match', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'test', submit: true }) });
    expect((await noDialog.json()).error).toContain('批量申诉');
    const fillOnly = await fetch(url + '/match', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'test', submit: false }) });
    expect((await fillOnly.json()).error).toContain('批量申诉');
    for (const startPage of [0, -1, 1.5, '40', null, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await post({ shopId: 'test', brand: 'fila', startPage })).status).toBe(400);
    }
    const fila = await post({ shopId: 'test', brand: 'fila', startPage: 40 });
    expect(fila.status).toBe(202);
    const filaTask = await fila.json();
    expect(filaTask.brand).toBe('fila');
    expect(filaTask.startPage).toBe(40);
    await expect((await fetch(`${url}/${filaTask.id}/stop`, { method: 'POST' })).json()).resolves.toMatchObject({ status: 'paused' });
    expect((await post({ shopId: 'test', brand: 'unknown' })).status).toBe(400);
    expect((await post({ shopId: '', brand: 'skechers' })).status).toBe(400);
    const started = await post({ shopId: 'test', brand: 'skechers' });
    expect(started.status).toBe(202);
    const task = await started.json() as { id: string };
    taskId = task.id;
    expect((await poll()).status).toBe(409);
    const manual = await fetch(url + '/match', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'test', brand: 'skechers' }) });
    expect(manual.status).toBe(409);
    expect((await manual.json()).error).toContain('自动任务');
    await expect((await fetch(`${url}?shopId=test`)).json()).resolves.toMatchObject({ task: { id: task.id, brand: 'skechers', status: 'running' } });
    await expect((await fetch(`${url}?shopId=other`)).json()).resolves.toEqual({ task: null });
    await expect((await fetch(`${url}/${task.id}/stop`, { method: 'POST' })).json()).resolves.toMatchObject({ status: 'paused' });
    await expect((await fetch(`${url}/${task.id}`)).json()).resolves.toMatchObject({ status: 'paused' });
    expect((await fetch(`${url}/missing`)).status).toBe(404);
    expect((await fetch(`${url}/missing/stop`, { method: 'POST' })).status).toBe(404);
  } finally {
    if (taskId) await queue.stop(taskId);
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
