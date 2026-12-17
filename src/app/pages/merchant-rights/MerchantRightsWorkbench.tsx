import { useEffect, useRef, useState } from 'react';
import type { Shop } from '../../../shared/types';
import { MERCHANT_BRANDS, MERCHANT_RIGHTS_URL, type MerchantBrand, type MerchantRightsTask } from '../../../shared/merchantRights';
import { autoFillMerchantDialog, getLatestMerchantRightsTask, getMerchantRightsTask, matchMerchantDialog, openMerchantTaobaoLogin, openShopLogin, startMerchantRights, stopMerchantRightsTask } from '../../api';

const statuses = { running: '执行中', stopping: '正在停止', paused: '已暂停', complete: '已结束', failed: '失败' };
export function MerchantRightsWorkbench({ currentShop }: { currentShop?: Shop }) {
  const [brand, setBrand] = useState<MerchantBrand>(() => /斐乐|fila/i.test(currentShop?.name ?? '') ? 'fila' : 'skechers');
  const [manualMode, setManualMode] = useState(false);
  const [task, setTask] = useState<MerchantRightsTask | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [matching, setMatching] = useState<AbortController | null>(null);
  useEffect(() => () => matching?.abort(), [matching]);
  const [paused, setPaused] = useState(false);
  const [watchError, setWatchError] = useState('');
  const pendingFill = useRef<ReturnType<typeof autoFillMerchantDialog> | null>(null);
  const acting = useRef(false);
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

  useEffect(() => {
    setWatchError('');
    if (!manualMode || paused || !selectedShopId || restoring || running) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const poll = async () => {
      if (!acting.current) {
        const request = autoFillMerchantDialog(selectedShopId, signal);
        pendingFill.current = request;
        try {
          await request;
          if (signal.aborted) return;
          setWatchError('');
        } catch (e) {
          if (signal.aborted) return;
          setWatchError(e instanceof Error ? e.message : '自动匹配暂时不可用，正在重试。');
        } finally {
          if (pendingFill.current === request) pendingFill.current = null;
        }
      }
      if (!signal.aborted) timer = window.setTimeout(poll, 900);
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [manualMode, paused, selectedShopId, restoring, running]);

  async function action(type: 'start' | 'stop' | 'login' | 'match' | 'open') {
    acting.current = true;
    setError(''); setNotice(''); setBusy(true);
    try {
      // Let an in-flight fill release the shop before opening or submitting the form.
      if (manualMode) await pendingFill.current;
      if (type === 'open') {
        await openShopLogin(selectedShopId, MERCHANT_RIGHTS_URL);
      } else if (type === 'match') {
        const controller = new AbortController();
        setMatching(controller);
        await matchMerchantDialog(selectedShopId, controller.signal, true);
      } else if (type === 'start') {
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
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') setNotice('已请求停止。若已点击确认申诉，请到抖店核对受理状态。');
      else setError(e instanceof Error ? e.message : '操作失败');
    } finally { acting.current = false; setBusy(false); setMatching(null); }
  }
  const selectedTask = task?.brand === brand ? task : null;
  const results = selectedTask?.results ?? [];
  const [resultPage, setResultPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(results.length / 20));
  const visiblePage = Math.min(resultPage, pageCount);
  const selectedBrand = MERCHANT_BRANDS[brand];
  return <div className="workspacePage priceAppealPage merchantRightsPage">
    <div className="workspaceBreadcrumb">营销 / 商家权益</div>
    <header className="workspaceHeader"><div><h1>商家权益</h1><p>上架品牌同款 · 可以手动选商品后匹配规格，也可以运行自动申诉任务。</p></div>
      <span className="workspaceHint">{manualMode ? (matching ? '匹配中' : '手动选商品') : selectedTask ? statuses[selectedTask.status] : '未开始'}</span></header>
    <fieldset className="merchantBrandChoices" disabled={running || busy || restoring}>
      <legend>选择操作方式</legend>
      {(['skechers', 'fila'] as const).map(value => <label key={value} className={!manualMode && brand === value ? 'merchantBrandChoice isSelected' : 'merchantBrandChoice'}>
        <input type="radio" name="merchant-brand" value={value} checked={!manualMode && brand === value} onChange={() => {
          setManualMode(false);
          if (brand !== value) { setBrand(value); setStartPage(''); setResultPage(1); }
          setError(''); setNotice('');
        }} />
        <span><strong>{MERCHANT_BRANDS[value]}</strong><small>{value === 'skechers' ? '使用淘宝原款号查询' : '11 位款号去掉末位，用前 10 位查询'}</small></span>
      </label>)}
      <label className={manualMode ? 'merchantBrandChoice isSelected' : 'merchantBrandChoice'}>
        <input type="radio" name="merchant-brand" value="manual" checked={manualMode}
          onChange={() => { setManualMode(true); setPaused(false); setError(''); setNotice(''); }} />
        <span><strong>手动选商品</strong><small>自动匹配颜色和尺码</small></span>
      </label>
    </fieldset>
    {error ? <div className="errorBanner" role="alert">{error}</div> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {manualMode ? <section className="workspaceCard priceAppealSettings priceAppealProgress" aria-labelledby="manual-spec-title">
      <div className="priceAppealActions">
        <strong id="manual-spec-title">{!selectedShopId ? '请先登录店铺' : matching ? '正在处理申诉' : paused || running ? '自动匹配已暂停' : '自动匹配已开启'}</strong>
        <button type="button" className="primaryButton" disabled={!selectedShopId || running || busy || restoring}
          onClick={() => void action('open')}>打开商家权益</button>
        <button type="button" className="secondaryButton" aria-describedby="manual-spec-help"
          disabled={!selectedShopId || running || busy || restoring} onClick={() => setPaused(!paused)}>
          {paused ? '继续自动匹配' : '暂停自动匹配'}
        </button>
        <button type="button" className="secondaryButton" aria-describedby="manual-spec-help"
          disabled={!selectedShopId || running || busy || restoring} onClick={() => void action('match')}>
          {matching ? '等待选品或处理中…' : '匹配当前弹窗并提交'}
        </button>
        {matching && <button type="button" className="secondaryButton" onClick={() => matching.abort()}>停止本次匹配</button>}
      </div>
      <small id="manual-spec-help">在软件的店铺浏览器打开「批量申诉」，选完所有「本店同款商品」后自动填写颜色和尺码。按商品标题识别品牌，斯凯奇看字母色号，斐乐看完整配色。</small>
      <small>只填空白规格，匹配不到的留空。自动匹配不会提交申诉，核对后可在抖店确认或点击「匹配当前弹窗并提交」。离开手动模式即停止自动匹配。</small>
      {watchError && <div role="alert" className="errorBanner">{watchError}</div>}
      {matching && <div role="status">请在 2 分钟内打开批量申诉并选品，匹配后自动提交。</div>}
    </section> : <>
      <section className="workspaceCard priceAppealSettings" aria-label="商家权益设置">
        <div className="merchantRightsRules"><strong>自动申诉 · {selectedBrand}</strong>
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
    </>}
  </div>;
}
