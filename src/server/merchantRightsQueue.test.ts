import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { openDatabase } from '../db/database';
import { listExecutionRecords } from '../db/executionRecords';
import { MerchantRightsQueue } from './merchantRightsQueue';
import { MerchantRightsPause } from '../shared/merchantRights';

it('指定起始页优先，跳页失败保留原进度，开始处理后按新位置续做', async () => {
  const db = openDatabase(':memory:');
  const input = { shopId: 'shop', brand: 'skechers' } as const;
  const saved = { page: 9, index: 2, productId: 'old', handledSkuIds: ['123'] };
  const next = { page: 40, index: 1, productId: 'next' };
  const seen: unknown[] = [];
  try {
    const queue = new MerchantRightsQueue(async (request, options) => {
      seen.push([request.startPage, options.progress]);
      if (request.startPage === 50) throw new Error('起始页超出范围');
      if (request.startPage === 40) options.onCheckpoint?.(next);
      else if (!options.progress) options.onCheckpoint?.(saved);
    }, db);
    for (const startPage of [undefined, 50, undefined, 40, undefined]) {
      await queue.waitFor(queue.start({ ...input, startPage }).id);
    }
    expect(seen).toEqual([[undefined, undefined], [50, undefined], [undefined, saved], [40, undefined], [undefined, next]]);
  } finally { db.close(); }
});

it('额度满后显示已暂停，重启后跨月也从第 41 页继续', async () => {
  const db = openDatabase(':memory:');
  try {
    const progress = { page: 41, index: 0, productId: '' };
    const input = { shopId: 'shop', brand: 'fila' } as const;
    const first = new MerchantRightsQueue(async (_, options) => {
      options.onCheckpoint?.(progress);
      throw new MerchantRightsPause('今日申诉额度已满（400/400）');
    }, db);
    expect(await first.waitFor(first.start(input).id)).toMatchObject({ status: 'paused', progress, message: expect.stringContaining('400/400') });
    expect(listExecutionRecords(db)[0]).toMatchObject({ status: 'paused', failedCount: 0 });
    db.prepare("update settings set value=json_set(value,'$.period','2000-01')").run();
    const second = new MerchantRightsQueue(async (_, options) => { expect(options.progress).toEqual(progress); }, db);
    expect((await second.waitFor(second.start(input).id))?.status).toBe('complete');
  } finally { db.close(); }
});

it('同店两个品牌串行运行、停止先等待在途结果、统一日志标记品牌', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rights-queue-test-'));
  const db = openDatabase(join(dir, 'test.sqlite'));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    const queue = new MerchantRightsQueue(async (_input, options) => {
      options.onStep?.('正在确认平台受理');
      await wait;
      options.onResult?.({ id: 'p1:1', title: '小冰熊', style: '896209', sku: '36/乳白色', status: 'success', message: '申诉中' });
    }, db);
    const first = queue.start({ shopId: 'shop-1', brand: 'skechers' });
    expect(queue.start({ shopId: 'shop-1', brand: 'fila' }).id).toBe(first.id);
    expect(queue.start({ shopId: 'shop-1', brand: 'skechers' }).id).toBe(first.id);
    expect(listExecutionRecords(db)[0]).toMatchObject({ kind: 'merchantRights', status: 'running' });
    const stopping = queue.stop(first.id);
    expect(queue.get(first.id)?.status).toBe('stopping');
    release();
    expect(await stopping).toMatchObject({ status: 'paused', results: [{ status: 'success' }] });
    expect(listExecutionRecords(db)[0]).toMatchObject({ kind: 'merchantRights', title: '商家权益 · 斯凯奇', successCount: 1 });
  } finally { release?.(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('处理位置持久保存，重新打开软件按店铺和品牌恢复本月位置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rights-resume-test-'));
  const path = join(dir, 'test.sqlite');
  let db = openDatabase(path);
  const saved = { page: 9, index: 2, productId: 'next-product' };
  try {
    const first = new MerchantRightsQueue(async (_input, options) => { options.onCheckpoint?.(saved); }, db);
    await first.waitFor(first.start({ shopId: 'shop-1', brand: 'skechers' }).id);
    db.close(); db = openDatabase(path);
    const seen: unknown[] = [];
    const restarted = new MerchantRightsQueue(async (_input, options) => { seen.push(options.progress); }, db);
    await restarted.waitFor(restarted.start({ shopId: 'shop-1', brand: 'skechers' }).id);
    await restarted.waitFor(restarted.start({ shopId: 'shop-2', brand: 'skechers' }).id);
    await restarted.waitFor(restarted.start({ shopId: 'shop-1', brand: 'fila' }).id);
    expect(seen).toEqual([saved, undefined, undefined]);
    const row = db.prepare('select key,value from settings').get() as { key: string; value: string };
    db.prepare('update settings set value=? where key=?').run(JSON.stringify({ ...JSON.parse(row.value), period: '2000-01' }), row.key);
    const nextMonth = new MerchantRightsQueue(async (_input, options) => { expect(options.progress).toBeUndefined(); }, db);
    expect(await nextMonth.waitFor(nextMonth.start({ shopId: 'shop-1', brand: 'skechers' }).id)).toMatchObject({ status: 'complete' });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
