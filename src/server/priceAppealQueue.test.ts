import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PriceAppealQueue } from './priceAppealQueue';
import { openDatabase } from '../db/database';
import { listExecutionRecords } from '../db/executionRecords';

const input = { shopId: 'shop-1', campaignUrl: 'https://fxg.jinritemai.com/ffa/merchant/parent-campaign-detail?id=7390938114841329970', reason: '已经和全网做了对比，是最低价' };
const result = { productId: '12345678901', title: '测试商品216704', status: 'success' as const, skuCount: 2, message: '平台已受理' };

describe('议价申诉连续任务', () => {
  it('同一店铺重复开始返回正在执行的任务，停止时等待在途提交确认', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const queue = new PriceAppealQueue(async (_input, options) => {
      options.onStep?.('等待平台受理', result.productId);
      await wait;
      options.onResult?.(result);
    });
    const first = queue.start(input);
    expect(queue.start(input).id).toBe(first.id);
    const stopping = queue.stop(first.id);
    expect(queue.get(first.id)?.status).toBe('stopping');
    release();
    const stopped = await stopping;
    expect(stopped?.status).toBe('paused');
    expect(stopped?.results).toEqual([result]);
  });

  it('保存每个商品的成功或失败明细到统一执行记录', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'price-appeal-'));
    const db = openDatabase(join(directory, 'test.sqlite'));
    try {
      const queue = new PriceAppealQueue(async (_input, options) => {
        options.onResult?.({ ...result, status: 'failed', message: '全选SKU失败：数量不一致' });
        options.onResult?.({ ...result, productId: '12345678902' });
      }, db);
      const task = queue.start(input);
      await queue.waitFor(task.id);
      expect(queue.get(task.id)).toMatchObject({ status: 'complete', results: [{ status: 'failed' }, { status: 'success' }] });
      const record = listExecutionRecords(db).find(record => record.id === task.id);
      expect(record).toMatchObject({
        kind: 'priceAppeal', totalCount: 2, successCount: 1, failedCount: 1,
        tasks: [
          { status: 'failed', message: expect.stringContaining('全选SKU失败：数量不一致') },
          { status: 'success', message: expect.stringContaining('平台已受理') }
        ]
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
