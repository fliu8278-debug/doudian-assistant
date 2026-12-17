export const MERCHANT_RIGHTS_URL = 'https://fxg.jinritemai.com/ffa/growth-merchant/rights?source=fxg-menu';
export const NO_APPEAL_DIALOG = '请先在软件的店铺浏览器中打开「批量申诉」弹窗，并选择本店同款商品。';
export const MERCHANT_BRANDS = { skechers: '斯凯奇', fila: '斐乐' } as const;
export type MerchantBrand = keyof typeof MERCHANT_BRANDS;
export type ManualSpecResult = {
  id: string; sku: string; brand?: MerchantBrand; status: 'matched' | 'kept' | 'submitted' | 'unmatched' | 'failed'; message: string;
};
export type MerchantRightsInput = { shopId: string; brand: MerchantBrand; startPage?: number };
export type MerchantRightsProgress = { page: number; index: number; productId: string; productTitle?: string; handledSkuIds?: string[] };
export class MerchantRightsPause extends Error {}
export type MerchantRightsResult = {
  id: string; title: string; style: string; sku: string; status: 'success' | 'failed' | 'skipped'; message: string;
};
export type MerchantRightsTask = {
  id: string; shopId: string; brand: MerchantBrand;
  status: 'running' | 'stopping' | 'paused' | 'complete' | 'failed';
  message: string; results: MerchantRightsResult[];
  progress?: MerchantRightsProgress;
};
export type MerchantRightsOptions = {
  signal?: AbortSignal;
  onStep?: (message: string) => void;
  onResult?: (result: MerchantRightsResult) => void;
  progress?: MerchantRightsProgress;
  onCheckpoint?: (progress: MerchantRightsProgress) => void;
};

export function validateMerchantRightsInput(input: MerchantRightsInput): MerchantRightsInput {
  if (!input.shopId?.trim()) throw new Error('请选择店铺');
  if (input.brand !== 'skechers' && input.brand !== 'fila') throw new Error('请选择有效品牌');
  const { startPage } = input;
  if (startPage !== undefined && (!Number.isSafeInteger(startPage) || startPage < 1)) {
    throw new Error('起始页必须是大于 0 的整数');
  }
  return { shopId: input.shopId.trim(), brand: input.brand, startPage };
}

export function extractStyleNumbers(text: string, brand: MerchantBrand = 'skechers'): string[] {
  if (brand === 'fila') text = text.replace(/货号\s*[（(]产品型号[）)]/g, '货号');
  const parameter = text.match(/(?:货号|款号|品名)\s*[:：]?\s*([^\r\n]+)/)?.[1] ?? '';
  if (brand === 'fila') {
    const styles = [...new Set(parameter.match(/\b(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{10,11}\b/g) ?? [])];
    return styles.length === 1 ? [styles[0].slice(0, 10)] : styles;
  }
  return [...new Set(parameter.match(/\b(?:[A-Za-z]{1,5})?\d{5,}(?:[A-Za-z]\d*)?\b/g) ?? [])];
}

function gender(text: string): '男' | '女' | '' {
  if (/男女|情侣|通用/.test(text)) return '';
  return /女/.test(text) ? '女' : /男/.test(text) ? '男' : '';
}

function colorWords(text: string) {
  // Only remove size, gender and color codes; preserve meaningful color names.
  return text.replace(/^[\d.]+\//, '').replace(/\/[\d.]+(?:\s*.*)?$/, '')
    .replace(/男女同款|女款|男款|女子|男子|女-|男-/g, '').replace(/[A-Z]{2,8}/g, '')
    .replace(/[()（）\s/,_\-]/g, '').replace(/白色/g, '白').replace(/黑色/g, '黑');
}

// FILA may show the same shoe as 36, 36码, 36码 内长22.5cm or 36(36码/内长22.5cm).
function filaSpecLabel(text: string) {
  return text.normalize('NFKC').replace(/\s+/g, '')
    .replace(/\(内(?:长|里):?[^()/]+\)/g, '')
    .replace(/(\d码?)\/?内(?:长|里):?[^()/]+(?=[)/]|$)/g, '$1');
}

function skechersColorCode(color: string) {
  return color.match(/(?:^|[/-])\s*([A-Z]{2,8})\s*(?=[(（/]|$)/i)?.[1].toUpperCase();
}

export function brandFromProductTitle(title: string): MerchantBrand | undefined {
  const name = title.normalize('NFKC');
  const skechers = /斯凯奇|斯凯彻斯|skechers/i.test(name);
  const fila = /斐乐|(?:^|[^a-z])fila(?:kids|fusion|golf|sport)?(?![a-z])/i.test(name);
  if (skechers === fila) return undefined;
  return skechers ? 'skechers' : 'fila';
}

export function matchSelectedProductSpec(source: string, options: string[], title: string, brand: MerchantBrand) {
  if (brand === 'skechers') {
    const code = skechersColorCode(source.slice(source.indexOf('/') + 1));
    if (!code) return null;
    options = options.filter(option => skechersColorCode(option.slice(0, option.lastIndexOf('/'))) === code);
  }
  return matchMerchantSpec(source, options, [], title, brand);
}

/** Require a unique match. Skechers uses the same color code for different display names. */
export function matchMerchantSpec(source: string, options: string[], referenceColors: string[] = [], productGender = '', brand: MerchantBrand = 'skechers'): string | null {
  if (brand === 'fila') source = filaSpecLabel(source);
  const size = source.match(/^([^/]+)\//)?.[1].trim();
  if (!size) return null;
  const sourceGender = gender(source);
  const filaCode = /([A-Z]{2,8})\s*$/;
  const aliases: Record<string, string> = { 原味酸奶: '白', 熊猫奥利奥: '黑白' };
  const sourceColor = source.slice(source.indexOf('/') + 1);
  const sourceCode = brand === 'fila' ? source.match(filaCode)?.[1] : skechersColorCode(sourceColor);
  const sourceWords = colorWords(sourceColor);
  if (brand === 'skechers' && sourceCode) {
    const coded = options.filter(option => skechersColorCode(option.slice(0, option.lastIndexOf('/'))));
    if (coded.length) {
      const matches = coded.filter(option => {
        const split = option.lastIndexOf('/');
        const color = option.slice(0, split);
        if (option.slice(split + 1).trim() !== size || skechersColorCode(color) !== sourceCode) return false;
        if (sourceGender && (gender(color) || gender(productGender)) !== sourceGender) return false;
        const basic = /^([黑白灰红橙黄绿青蓝紫粉棕])色?$/;
        const from = sourceWords.match(basic)?.[1];
        const to = colorWords(color).match(basic)?.[1];
        return !from || !to || from === to;
      });
      return matches.length === 1 ? matches[0] : null;
    }
  }
  const shoe = brand === 'fila' && size.match(/^(\d+(?:\.\d+)?)(?:码|\(\1码\))?$/);
  const filaSize = shoe || (brand === 'fila' && size.match(/^(\d+)cm$/i));
  const alias = Object.entries(aliases).find(([name]) => sourceWords.includes(name))?.[1];
  const reference = referenceColors.filter(color => sourceCode && color.includes(sourceCode) &&
    (!sourceGender || !gender(color) || gender(color) === sourceGender));
  const candidates = options.filter(option => {
    const targetGender = gender(option) || gender(productGender);
    if (sourceGender && targetGender && sourceGender !== targetGender) return false;
    if (filaSize) {
      const parts = shoe
        ? filaSpecLabel(option).match(/^(.+)\/(\d+(?:\.\d+)?)(?:码|\(\2码\))?$/)
        : option.match(/^(.+)\/(\d+)(?:cm)?$/i);
      if (!parts || parts[2] !== filaSize[1] || !sourceWords) return false;
      // Some listings append a color description after the full name and code.
      if (shoe && sourceCode && parts[1].startsWith(sourceColor + '(') && parts[1].endsWith(')')) return true;
      const targetCode = parts[1].match(filaCode)?.[1];
      return colorWords(parts[1]) === sourceWords &&
        (!sourceCode || !targetCode || sourceCode === targetCode);
    }
    if (option.match(/\/([^/]+)$/)?.[1].trim() !== size) return false;
    const targetWords = colorWords(option.slice(0, option.lastIndexOf('/')));
    if (targetWords === sourceWords || (sourceWords.length >= 2 && targetWords.startsWith(sourceWords))) return true;
    if (alias && targetWords === alias && sourceCode && option.includes('/' + sourceCode)) return true;
    // A reference SKU may explicitly spell out the color, e.g. 荔枝气泡冰/OFWT(乳白色).
    return reference.some(color => {
      const words = colorWords(color);
      return words.startsWith(sourceWords) && words.includes(targetWords) && targetWords.length >= 2;
    });
  });
  return candidates.length === 1 ? candidates[0] : null;
}
