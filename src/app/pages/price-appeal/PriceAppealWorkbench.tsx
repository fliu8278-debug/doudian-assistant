import { useEffect, useState } from 'react';
import type { Shop } from '../../../shared/types';
import { DEFAULT_PRICE_APPEAL_URL, PRICE_APPEAL_REASONS, type PriceAppealTask } from '../../../shared/priceAppeal';
import { getLatestPriceAppealTask, getPriceAppealTask, startPriceAppeals, stopPriceAppealTask } from '../../api';

const statuses = { running: '执行中', stopping: '正在停止', paused: '已停止', complete: '已结束', failed: '失败' };

export function PriceAppealWorkbench({ currentShop, shops }: { currentShop?: Shop; shops: Shop[] }) {
  const [shopId, setShopId] = useState(currentShop?.id ?? '');
  const [campaignUrl, setCampaignUrl] = useState(DEFAULT_PRICE_APPEAL_URL);
  const [reason, setReason] = useState<string>(PRICE_APPEAL_REASONS[2]);
  const [task, setTask] = useState<PriceAppealTask | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const selectedShopId = shopId || currentShop?.id || '';
  const running = task?.status === 'running' || task?.status === 'stopping';

  useEffect(() => {
    let active = true;
    setRestoring(true);
    setTask(null);
    if (selectedShopId) {
      void getLatestPriceAppealTask(selectedShopId).then(
        result => { if (active) setTask(result.task); },
        caught => { if (active) setError(caught instanceof Error ? caught.message : '读取任务失败'); }
      ).finally(() => { if (active) setRestoring(false); });
    } else setRestoring(false);
    return () => { active = false; };
  }, [selectedShopId]);

  useEffect(() => {
    if (!task || !running) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      try {
        const next = await getPriceAppealTask(task.id);
        if (active) setTask(next);
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : '读取任务进度失败');
      }
      if (active) timer = window.setTimeout(() => void refresh(), 700);
    };
    timer = window.setTimeout(() => void refresh(), 700);
    return () => { active = false; window.clearTimeout(timer); };
  }, [task?.id, running]);

  async function start() {
    setError('');
    setStarting(true);
    try { setTask(await startPriceAppeals({ shopId: selectedShopId, campaignUrl, reason })); }
    catch (caught) { setError(caught instanceof Error ? caught.message : '启动失败'); }
    finally { setStarting(false); }
  }

  async function stop() {
    if (!task) return;
    setTask({ ...task, status: 'stopping' });
    try { setTask(await stopPriceAppealTask(task.id)); }
    catch (caught) { setError(caught instanceof Error ? caught.message : '停止任务失败，请刷新查看任务状态'); }
  }

  const results = task?.results ?? [];
  return <div className="workspacePage priceAppealPage">
    <div className="workspaceBreadcrumb">营销 / 申诉议价</div>
    <header className="workspaceHeader">
      <div><h1>申诉议价</h1><p>从“商品高价 → 去改价”打开集中待办，逐条全选 SKU 并申诉；确认本条受理后再处理下一条。</p></div>
      <span className="workspaceHint">{task ? statuses[task.status] : '未开始'}</span>
    </header>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    <section className="workspaceCard priceAppealSettings" aria-label="申诉设置">
      <label>店铺<select disabled={running || starting} value={selectedShopId} onChange={event => setShopId(event.target.value)}>
        <option value="">请选择店铺</option>{shops.map(shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
      </select></label>
      <label>活动详情链接<input disabled={running || starting} value={campaignUrl} type="url" onChange={event => setCampaignUrl(event.target.value)} /></label>
      <label>申诉理由<select disabled={running || starting} value={reason} onChange={event => setReason(event.target.value)}>
        {PRICE_APPEAL_REASONS.map(value => <option key={value} value={value}>{value}</option>)}
      </select><small>申诉原因使用“对议价价格存疑”，请选择符合实际情况的具体理由。</small></label>
      <div className="priceAppealActions">
        <button className="primaryButton" disabled={running || starting || restoring || !selectedShopId} type="button" onClick={() => void start()}>{restoring ? '读取进度…' : starting ? '正在启动…' : running ? '正在处理…' : '开始申诉'}</button>
        <button className="secondaryButton" disabled={!running || task?.status === 'stopping'} type="button" onClick={() => void stop()}>{task?.status === 'stopping' ? '正在确认并停止…' : '停止任务'}</button>
      </div>
    </section>
    <section className="workspaceSummary" aria-label="申诉进度">
      <div><span>已处理</span><strong>{results.length}</strong></div>
      <div><span>已受理</span><strong>{results.filter(result => result.status === 'success').length}</strong></div>
      <div><span>失败</span><strong>{results.filter(result => result.status === 'failed').length}</strong></div>
      <div><span>已跳过</span><strong>{results.filter(result => result.status === 'skipped').length}</strong></div>
    </section>
    <section className="workspaceCard priceAppealProgress" aria-live="polite">
      <h2>当前执行</h2>
      {task?.currentProductId ? <p>商品 ID：{task.currentProductId}</p> : null}
      <p>{task?.message ?? '无需填写款号；仅处理“高价商品待改价”集中弹窗，当前页完成后再翻页。'}</p>
    </section>
    <section className="workspaceCard priceAppealResults">
      <h2>本次执行记录</h2>
      {results.length ? <div className="priceAppealTable"><table>
        <thead><tr><th>商品</th><th>SKU 数</th><th>状态</th><th>结果说明</th></tr></thead>
        <tbody>{results.map(result => <tr key={result.productId}>
          <td>{result.title || '商品'}<small>ID：{result.productId}</small></td>
          <td>{result.skuCount || '—'}</td>
          <td>{result.status === 'success' ? '已受理' : result.status === 'skipped' ? '已跳过' : '失败'}</td>
          <td>{result.message}</td>
        </tr>)}</tbody>
      </table></div> : <p>开始后显示逐条结果，历史明细可在左侧“执行记录”查看。</p>}
    </section>
  </div>;
}
