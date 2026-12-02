export const DEFAULT_PRICE_APPEAL_URL = 'https://fxg.jinritemai.com/ffa/merchant/parent-campaign-detail?id=7390938114841329970';
export const PRICE_APPEAL_REASONS = [
  '认为识别有误，不同规格给的议价价格一样',
  '认为识别有误，该规格没有这么低的价格',
  '已经和全网做了对比，是最低价',
  '议价价格低于成本价',
  '有和主品相同的赠品，且赠品占比高，如买4斤送4斤'
] as const;

export type PriceAppealInput = { shopId: string; campaignUrl: string; reason: string };
export type PriceAppealResult = {
  productId: string;
  title: string;
  skuCount: number;
  status: 'success' | 'failed' | 'skipped';
  message: string;
};
export type PriceAppealTask = {
  id: string;
  shopId: string;
  status: 'running' | 'stopping' | 'paused' | 'complete' | 'failed';
  message: string;
  currentProductId: string | null;
  results: PriceAppealResult[];
};
