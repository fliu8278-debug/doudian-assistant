import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database';
import { saveExecutionRun } from '../db/executionRecords';
import type { PriceAppealInput, PriceAppealResult, PriceAppealTask } from '../shared/priceAppeal';
import { formatAutomationError } from '../rpa/errorMessage';

type Runner = (input: PriceAppealInput, options: {
  signal: AbortSignal;
  onStep: (message: string, productId?: string) => void;
  onResult: (result: PriceAppealResult) => void;
}) => Promise<void>;
type Entry = { task: PriceAppealTask; controller: AbortController; done: Promise<void> };

export class PriceAppealQueue {
  private entries = new Map<string, Entry>();

  constructor(private readonly runner: Runner, private readonly db?: AppDatabase) {
    // A restarted process cannot confirm whether an in-flight submission was accepted.
    db?.prepare(`update execution_runs set status='interrupted', message='软件已重启，请核对抖店申诉结果后重新开始'
      where kind='priceAppeal' and status in ('running','stopping')`).run();
  }

  start(input: PriceAppealInput) {
    const current = this.latest(input.shopId);
    if (current && ['running', 'stopping'].includes(current.status)) return current;
    const task: PriceAppealTask = {
      id: randomUUID(), shopId: input.shopId, status: 'running',
      message: '正在打开活动已报名列表', currentProductId: null, results: []
    };
    const entry: Entry = { task, controller: new AbortController(), done: Promise.resolve() };
    this.entries.set(task.id, entry);
    this.persist(task);
    entry.done = this.run(entry, input);
    return this.copy(task);
  }

  get(id: string) {
    const entry = this.entries.get(id);
    return entry ? this.copy(entry.task) : null;
  }

  latest(shopId: string) {
    const entry = [...this.entries.values()].reverse().find(entry => entry.task.shopId === shopId);
    return entry ? this.copy(entry.task) : null;
  }

  async stop(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.task.status === 'running' || entry.task.status === 'stopping') {
      entry.task.status = 'stopping';
      entry.task.message = '正在停止，已发送的申诉会先确认结果';
      entry.controller.abort();
      this.persist(entry.task);
      await entry.done;
    }
    return this.copy(entry.task);
  }

  async waitFor(id: string) {
    await this.entries.get(id)?.done;
    return this.get(id);
  }

  private async run(entry: Entry, input: PriceAppealInput) {
    const { task, controller } = entry;
    try {
      await this.runner(input, {
        signal: controller.signal,
        onStep: (message, productId) => {
          task.message = message;
          if (productId) task.currentProductId = productId;
          this.persist(task);
        },
        onResult: result => {
          task.results.push(result);
          task.message = result.message;
          this.persist(task);
        }
      });
      task.status = controller.signal.aborted ? 'paused' : 'complete';
      task.message = controller.signal.aborted ? '任务已停止，已受理的申诉已保留' :
        `本次处理结束：已受理 ${task.results.filter(result => result.status === 'success').length} 条，失败 ${task.results.filter(result => result.status === 'failed').length} 条`;
    } catch (caught) {
      task.status = controller.signal.aborted ? 'paused' : 'failed';
      task.message = controller.signal.aborted ? '任务已停止，请在继续前核对当前商品的申诉状态' : formatAutomationError(caught, '申诉议价任务失败');
    }
    this.persist(task);
  }

  private persist(task: PriceAppealTask) {
    if (!this.db) return;
    const successCount = task.results.filter(result => result.status === 'success').length;
    const failedCount = task.results.filter(result => result.status === 'failed').length;
    saveExecutionRun(this.db, {
      id: task.id, kind: 'priceAppeal', title: '申诉议价',
      status: task.status === 'complete' ? (failedCount ? 'partial' : 'success') : task.status,
      totalCount: task.results.length, successCount, failedCount, message: task.message,
      tasks: task.results.map(result => ({
        id: result.productId,
        sku: result.title.match(/([A-Za-z]?\d[\w-]*)$/)?.[1] ?? result.productId,
        status: result.status, message: `商品ID ${result.productId} · ${result.message}`
      }))
    });
  }

  private copy(task: PriceAppealTask): PriceAppealTask {
    return { ...task, results: task.results.map(result => ({ ...result })) };
  }
}
