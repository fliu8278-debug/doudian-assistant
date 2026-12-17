import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { MerchantRightsWorkbench } from './MerchantRightsWorkbench';

it('商家权益提供两个品牌并说明斐乐款号规则', () => {
  const markup = renderToStaticMarkup(<MerchantRightsWorkbench />);
  expect(markup).not.toContain('<select');
  expect(markup).not.toContain('请选择店铺');
  expect(markup).toContain('起始页');
  expect(markup).toContain('留空');
  expect(markup).toContain('inputMode="numeric"');
  expect(markup).toContain('400');
  expect(markup).toContain('商家权益');
  expect(markup).toContain('斯凯奇');
  expect(markup).toContain('斐乐');
  expect(markup).not.toContain('待接入');
  expect(markup).toContain('11 位款号去掉末位');
  expect(markup).toContain('多个款号整款跳过');
  expect(markup).toContain('打开淘宝登录');
  expect(markup).toContain('复用淘宝搜图页');
  expect(markup).toContain('保留淘宝首页');
  expect(markup).toContain('登录后自动继续当前商品');
  expect(markup.match(/type="radio"/g)).toHaveLength(3);
  expect(markup.indexOf('value="manual"')).toBeGreaterThan(markup.indexOf('value="fila"'));
  expect(markup).toContain('手动选商品');
  expect(markup).toContain('自动匹配颜色和尺码');
  expect(markup).not.toContain('匹配当前弹窗并提交');
  expect(markup).not.toContain('仅匹配规格');
});
