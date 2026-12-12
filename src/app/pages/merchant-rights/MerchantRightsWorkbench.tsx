import { useEffect, useState } from 'react';
import type { Shop } from '../../../shared/types';
import { MERCHANT_BRANDS, type MerchantBrand, type MerchantRightsTask } from '../../../shared/merchantRights';
import { getLatestMerchantRightsTask, getMerchantRightsTask, openMerchantTaobaoLogin, startMerchantRights, stopMerchantRightsTask } from '../../api';

const statuses = { running: '执行中', stopping: '正在停止', paused: '已暂停', complete: '已结束', failed: '失败' };
export function MerchantRightsWorkbench({ currentShop }: { currentShop?: Shop }) {
  const [brand, setBrand] = useState<MerchantBrand>(() => /斐乐|fila/i.test(currentShop?.name ?? '') ? 'fila' : 'skechers');
  const [task, setTask] = useState<MerchantRightsTask | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [startPage, setStartPage] = useState('');
  const invalidPage = startPage !== '' && (!/^\d+$/.test(startPage) || !Number.isSafeInteger(Number(startPage)) || Number(startPage) < 1);
  const selectedShopId = currentShop?.id ?? '';
  const running = task?.status === 'running' || task?.status === 'stopping';

  useEffect(() => {
    let active = true;
    setTask(null); setError(''); setNotice(''); setRestoring(true);
    if (!selectedShopId) { setRestoring(false); return; }
    void getLatestMerchantRightsTask(selectedShopId).then(({ task }) => {
      if (!active) return;
      setTask(task);
      if (task) setBrand(task.brand);
    }).catch(e => { if (active) setError(e instanceof Error ? e.message : '读取任务失败'); })
      .finally(() => { if (active) setRestoring(false); });
    return () => { active = false; };
  }, [selectedShopId]);

  useEffect(() => {
    if (!task || !running) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      try { const next = await getMerchantRightsTask(task.id); if (active) setTask(next); }
      catch (e) { if (active) setError(e instanceof Error ? e.message : '读取进度失败'); }
      if (active) timer = window.setTimeout(() => void refresh(), 700);
    };
    timer = window.setTimeout(() => void refresh(), 700);
    return () => { active = false; window.clearTimeout(timer); };
  }, [task?.id, running]);

  async function action(type: 'start' | 'stop' | 'login') {
    setError(''); setNotice(''); setBusy(true);
    try {
      if (type === 'start') {
        const started = await startMerchantRights({ shopId: selectedShopId, brand, startPage: startPage ? Number(startPage) : undefined });
        setStartPage('');
        setTask(started);
        setBrand(started.brand);
        setResultPage(1);
      }
      else if (type === 'stop' && task) {
        setTask({ ...task, status: 'stopping' });
        setTask(await stopMerchantRightsTask(task.id));
      } else if (type === 'login') {
        await openMerchantTaobaoLogin(selectedShopId);
        setNotice('淘宝已在店铺浏览器打开。已登录可直接开始，页面要求验证时再扫码。');
      }
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  }
  const selectedTask = task?.brand === brand ? task : null;
  const results = selectedTask?.results ?? [];
  const [resultPage, setResultPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(results.length / 20));
  const visiblePage = Math.min(resultPage, pageCount);
  const selectedBrand = MERCHANT_BRANDS[brand];
  return <div className="workspacePage priceAppealPage merchantRightsPage">
    <div className="workspaceBreadcrumb">营销 / 商家权益</div>
    <header className="workspaceHeader"><div><h1>商家权益</h1><p>上架品牌同款，按颜色和尺码逐项匹配本店商品后提交申诉。</p></div>
      <span className="workspaceHint">{selectedTask ? statuses[selectedTask.status] : '未开始'}</span></header>
    <fieldset className="merchantBrandChoices" disabled={running || busy || restoring}>
      <legend>选择品牌</legend>
      {(['skechers', 'fila'] as const).map(value => <label key={value} className={brand === value ? 'merchantBrandChoice isSelected' : 'merchantBrandChoice'}>
        <input type="radio" name="merchant-brand" value={value} checked={brand === value} onChange={() => { setBrand(value); setStartPage(''); setResultPage(1); setError(''); }} />
        <span><strong>{MERCHANT_BRANDS[value]}</strong><small>{value === 'skechers' ? '使用淘宝原款号查询' : '11 位款号去掉末位，用前 10 位查询'}</small></span>
      </label>)}
    </fieldset>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {notice ? <p role="status">{notice}</p> : null}
      <section className="workspaceCard priceAppealSettings" aria-label="商家权益设置">
        <div className="merchantRightsRules"><strong>{selectedBrand} · 执行规则</strong>
          <p>从上到下逐个检查商品，包括鞋、服装和包。当前页全部处理完再翻页。</p>
          <p>任意SKU已有申诉记录，视为整款已做过，记录原因后继续下一款。</p>
          <p>每日申诉满 400 个规格自动暂停。进度按店铺和品牌保存，次日点击开始后从上次停下的位置继续。</p>
          <p>保留全部 SKU，逐页检查可勾选且未申诉的无同款规格。</p>
          <p>多个款号整款跳过。本店搜不到商品，或没有对应颜色、准确尺码时，记录原因并继续。</p>
          <p>任务结束或暂停后保留淘宝首页，下次复用淘宝搜图页。遇到验证时暂停查款，登录后自动继续当前商品。</p>
          <p>每款结束关闭临时查款页，提交后等待平台显示“申诉中”或“申诉成功”。</p>
        </div>
        <div className="merchantStartPage">
          <label htmlFor="merchant-start-page">起始页</label>
          <input id="merchant-start-page" inputMode="numeric" placeholder="自动续做" value={startPage}
            onChange={event => setStartPage(event.target.value.trim())} disabled={running || busy || restoring}
            aria-invalid={invalidPage} aria-describedby="merchant-start-hint" />
          <small id="merchant-start-hint" aria-live="polite">{invalidPage ? '请输入大于 0 的整数' :
            startPage ? `本次从第 ${Number(startPage)} 页第一款开始` : '留空按上次进度继续，填写页码从该页第一款开始'}</small>
        </div>
        <div className="priceAppealActions">
          <button className="secondaryButton" disabled={!selectedShopId || running || busy || restoring} onClick={() => void action('login')} type="button">打开淘宝登录</button>
          <button className="primaryButton" disabled={!selectedShopId || running || busy || restoring || invalidPage} onClick={() => void action('start')} type="button">{restoring ? '读取进度…' : running ? '正在处理…' : `开始${selectedBrand}任务`}</button>
          <button className="secondaryButton" disabled={!running || busy || task?.status === 'stopping'} onClick={() => void action('stop')} type="button">{task?.status === 'stopping' ? '正在确认并停止…' : '停止任务'}</button>
        </div>
      </section>
      <section className="workspaceSummary" aria-label="商家权益进度">
        <div><span>已处理记录</span><strong>{results.length}</strong></div>
        <div><span>已受理 SKU</span><strong>{results.filter(r => r.status === 'success').length}</strong></div>
        <div><span>已跳过</span><strong>{results.filter(r => r.status === 'skipped').length}</strong></div>
        <div><span>失败</span><strong>{results.filter(r => r.status === 'failed').length}</strong></div>
      </section>
      <section className="workspaceCard priceAppealProgress" aria-live="polite"><h2>当前执行</h2><p>{selectedTask?.message ?? (selectedShopId ? '使用当前抖店登录的店铺。确认品牌并登录淘宝后即可开始。' : '请先在店铺列表登录抖店。')}</p>
        {selectedTask?.progress ? <p>续做位置：第 {selectedTask.progress.page} 页 · {selectedTask.progress.productId || !selectedTask.progress.index ? `第 ${selectedTask.progress.index + 1} 个商品` : `已处理 ${selectedTask.progress.index} 个商品`}{selectedTask.progress.handledSkuIds?.length ? '，继续未处理的规格' : ''}</p> : null}</section>
      <section className="workspaceCard priceAppealResults"><h2>本次执行记录</h2>
        {results.length ? <><div className="priceAppealTable"><table><thead><tr><th>款号 / 商品</th><th>规格</th><th>状态</th><th>结果说明</th></tr></thead>
          <tbody>{results.slice((visiblePage - 1) * 20, visiblePage * 20).map(r => <tr key={r.id}><td>{r.style || '—'}<small>{r.title}</small></td><td>{r.sku || '整款'}</td><td>{r.status === 'success' ? '已受理' : r.status === 'skipped' ? '已跳过' : '失败'}</td><td>{r.message}</td></tr>)}</tbody></table></div>
          <div className="priceAppealActions"><button className="secondaryButton" disabled={visiblePage === 1} type="button" onClick={() => setResultPage(visiblePage - 1)}>上一页</button><span>第 {visiblePage} / {pageCount} 页 · 每页 20 条</span><button className="secondaryButton" disabled={visiblePage === pageCount} type="button" onClick={() => setResultPage(visiblePage + 1)}>下一页</button></div>
        </> : <p>开始后显示处理结果，历史记录保存在左侧“执行记录”。</p>}
      </section>
  </div>;
}
