import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database';
import { saveExecutionRun } from '../db/executionRecords';
import { formatAutomationError } from '../rpa/errorMessage';
import { MERCHANT_BRANDS, MerchantRightsPause, validateMerchantRightsInput, type MerchantRightsInput, type MerchantRightsOptions, type MerchantRightsProgress, type MerchantRightsTask } from '../shared/merchantRights';

type Entry = { task: MerchantRightsTask; controller: AbortController; done: Promise<void> };
export class MerchantRightsQueue {
  private entries = new Map<string, Entry>();
  constructor(private readonly runner: (input: MerchantRightsInput, options: MerchantRightsOptions) => Promise<void>, private readonly db?: AppDatabase) {
    db?.prepare(`update execution_runs set status='interrupted', message='软件已重启，请核对商家权益申诉状态后重新开始'
      where kind='merchantRights' and status in ('running','stopping')`).run();
  }
  start(input: MerchantRightsInput) {
    input = validateMerchantRightsInput(input);
    const current = this.latest(input.shopId);
    if (current && ['running', 'stopping'].includes(current.status)) return current;
    const task: MerchantRightsTask = { id: randomUUID(), ...input, status: 'running', message: '准备打开商家权益', results: [] };
    const entry = { task, controller: new AbortController(), done: Promise.resolve() };
    this.entries.set(task.id, entry);
    this.persist(task);
    entry.done = this.run(entry, input);
    return this.copy(task);
  }
  latest(shopId: string) { const entry = [...this.entries.values()].reverse().find(e => e.task.shopId === shopId); return entry ? this.copy(entry.task) : null; }
  get(id: string) { const entry = this.entries.get(id); return entry ? this.copy(entry.task) : null; }
  async waitFor(id: string) { await this.entries.get(id)?.done; return this.get(id); }
  async stop(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (['running', 'stopping'].includes(entry.task.status)) {
      entry.task.status = 'stopping'; entry.task.message = '正在停止，先确认已发送的申诉结果';
      entry.controller.abort(); this.persist(entry.task); await entry.done;
    }
    return this.copy(entry.task);
  }
  private async run(entry: Entry, input: MerchantRightsInput) {
    const { task, controller } = entry;
    const period = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' });
    const key = `merchant-rights-progress:${input.shopId}:${input.brand}`;
    const saveProgress = (progress: MerchantRightsProgress, paused = false) => {
      task.progress = { ...progress };
      this.db?.prepare(`insert into settings (key,value,updated_at) values (?,?,?)
        on conflict(key) do update set value=excluded.value,updated_at=excluded.updated_at`)
        .run(key, JSON.stringify({ period, progress, paused }), new Date().toISOString());
      this.persist(task);
    };
    try {
      const row = input.startPage === undefined
        ? this.db?.prepare('select value from settings where key=?').get(key) as { value: string } | undefined
        : undefined;
      if (row) {
        let saved: { period: string; progress: MerchantRightsProgress; paused?: boolean };
        try {
          saved = JSON.parse(row.value);
          if (!saved || typeof saved !== 'object' || typeof saved.period !== 'string') throw new Error('invalid progress');
        } catch { throw new Error('续做进度无法读取，已停止，避免从第一页重复处理'); }
        if (saved.period === period || saved.paused === true) {
          const p = saved.progress;
          if (!p || !Number.isSafeInteger(p.page) || p.page < 1 || !Number.isSafeInteger(p.index) || p.index < 0 || typeof p.productId !== 'string' || (p.productTitle !== undefined && typeof p.productTitle !== 'string')) {
            throw new Error('续做进度异常，已停止，避免从第一页重复处理');
          }
          if (p.handledSkuIds !== undefined && (!Array.isArray(p.handledSkuIds) || !p.handledSkuIds.every(id => typeof id === 'string' && /^\d+$/.test(id)))) {
            throw new Error('续做规格记录异常，已停止避免重复申诉');
          }
          task.progress = { ...p };
        }
      }
      await this.runner(input, {
        signal: controller.signal,
        progress: task.progress,
        onCheckpoint: saveProgress,
        onStep: message => { task.message = message; this.persist(task); },
        onResult: result => { task.results.push(result); task.message = result.message; this.persist(task); }
      });
      task.status = controller.signal.aborted ? 'paused' : 'complete';
      task.message = controller.signal.aborted ? '任务已停止，已提交的记录已保留' :
        `处理结束：已受理 ${task.results.filter(r => r.status === 'success').length} 项，跳过 ${task.results.filter(r => r.status === 'skipped').length} 项，失败 ${task.results.filter(r => r.status === 'failed').length} 项`;
    } catch (caught) {
      if (caught instanceof MerchantRightsPause && task.progress) {
        task.status = 'paused';
        task.message = caught.message;
        saveProgress(task.progress, true);
        return;
      }
      task.status = controller.signal.aborted ? 'paused' : 'failed';
      task.message = controller.signal.aborted ? '任务已停止，请核对已发送的申诉结果' : formatAutomationError(caught, '商家权益任务失败');
    }
    this.persist(task);
  }
  private persist(task: MerchantRightsTask) {
    if (!this.db) return;
    const failedCount = task.results.filter(r => r.status === 'failed').length;
    saveExecutionRun(this.db, {
      id: task.id, kind: 'merchantRights', title: `商家权益 · ${MERCHANT_BRANDS[task.brand]}`,
      status: task.status === 'complete' ? (failedCount ? 'partial' : 'success') : task.status,
      totalCount: task.results.length, successCount: task.results.filter(r => r.status === 'success').length,
      failedCount, message: task.message,
      tasks: task.results.map(r => ({ id: r.id, sku: r.style || r.title, status: r.status, message: `${r.sku ? r.sku + ' · ' : ''}${r.message}` }))
    });
  }
  private copy(task: MerchantRightsTask): MerchantRightsTask { return { ...task, progress: task.progress ? { ...task.progress } : undefined, results: task.results.map(r => ({ ...r })) }; }
}
