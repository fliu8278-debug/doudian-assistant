import { describe, expect, it } from 'vitest';
import { extractStyleNumbers, matchMerchantSpec, validateMerchantRightsInput } from './merchantRights';

describe('商家权益已验证匹配规则', () => {
  it('只从款号参数读取，多个款号整款跳过，尺码与日期不是款号', () => {
    expect(extractStyleNumbers('品牌 Skechers\n品名\n117685/118330\n上市时间\n2025年夏季')).toEqual(['117685', '118330']);
    expect(extractStyleNumbers('货号\n896209\n尺码\n35 36 37')).toEqual(['896209']);
    expect(extractStyleNumbers('尺码 35 36\n吊牌价 699元')).toEqual([]);
  });
  it('斯凯奇按完整色号、男女款和精确鞋码匹配，允许两边的中文名不同', () => {
    const choices = ['碳黑色/BBK(女款)/37', '碳黑色/BBK(女款)/39', '碳黑色/BBK(男款)/37',
      '米白色/GYMT(女款)/35.5', '乳白色/OFWT（女款）/35.5', '棕色/BRNT(男款)/43'];
    expect(matchMerchantSpec('37/黑糖泡芙/BBK/女款', choices)).toBe(choices[0]);
    expect(matchMerchantSpec('35.5/奶霜泡芙/OFWT/女款', choices)).toBe(choices[4]);
    expect(matchMerchantSpec('43/焦糖泡芙/BRNT/男款', choices)).toBe(choices[5]);
    expect(matchMerchantSpec('36.5/奶霜泡芙/OFWT/女款', choices)).toBeNull();
    expect(matchMerchantSpec('43/黑糖泡芙/BBK/男款', ['碳黑色/BBK(女款)/43'])).toBeNull();
    expect(matchMerchantSpec('37/黑糖泡芙/BBK/女款', [...choices, '黑色/BBK(女款)/37'])).toBeNull();
  });
  it('斯凯奇有色号时不能按中文同名或部分字母误选，未标色号时保留文字匹配', () => {
    const source = '35.5/奶霜泡芙/OFWT/女款';
    const wrong = ['奶霜泡芙/GYMT(女款)/35.5', '奶霜泡芙/OFWTX(女款)/35.5'];
    for (const choice of wrong) expect(matchMerchantSpec(source, [choice])).toBeNull();
    const right = '乳白色/OFWT(女款)/35.5';
    expect(matchMerchantSpec(source, [...wrong, '奶霜泡芙(女款)/35.5', right])).toBe(right);
    expect(matchMerchantSpec('37/碳黑色/女款', ['碳黑色(女款)/37'])).toBe('碳黑色(女款)/37');
    expect(matchMerchantSpec('37/黑糖泡芙/BBK/女款', ['碳黑色/BBK/37'], [], '斯凯奇女款云岚鞋')).toBe('碳黑色/BBK/37');
  });
  it('保留颜色别名与精确尺码校验，缺少男女款信息时不靠色号猜测', () => {
    expect(matchMerchantSpec('38.5/原味酸奶/WHT(女款)', ['女-白/WHT/38.5', '女-白/WHT/38'], ['原味酸奶/WHT(女款)'])).toBe('女-白/WHT/38.5');
    expect(matchMerchantSpec('36/青梅气泡冰/SAGE', ['青梅气泡冰/SAGE(薄荷绿)/36'])).toBe('青梅气泡冰/SAGE(薄荷绿)/36');
    expect(matchMerchantSpec('42.5/男款-椰乳大理石奶茶(黑色/灰色)/BKGY', ['大灰熊/BKGY/42.5'])).toBeNull();
    expect(matchMerchantSpec('39/男款-黑色/灰色/BKGY', ['黑色/灰色/BKGY/39.5'])).toBeNull();
    expect(matchMerchantSpec('36/黑色/紫色/BKPR', ['黑色/自然色/BKNT/36'])).toBeNull();
  });
  it('隔离男女款，同名同尺码有歧义时跳过', () => {
    expect(matchMerchantSpec('39/男款-黑色/白色/BKW', ['女-黑色/白色/BKW/39'], [], '女')).toBeNull();
    expect(matchMerchantSpec('39/黑色/BK', ['黑色/BK/39', '男-黑色/BK/39'])).toBeNull();
  });
  it('服装和包沿用颜色与精确尺码核对，字母尺码、均码不按鞋码排除', () => {
    expect(matchMerchantSpec('XL/男款-黑色/BBK', ['男款-黑色/BBK/L', '男款-黑色/BBK/XL'])).toBe('男款-黑色/BBK/XL');
    expect(matchMerchantSpec('均码/黑色/BBK', ['黑色/BBK/均码', '白色/WHT/均码'])).toBe('黑色/BBK/均码');
    expect(matchMerchantSpec('XL/男款-黑色/BBK', ['女款-黑色/BBK/XL', '男款-黑色/BBK/L'])).toBeNull();
    expect(matchMerchantSpec('均码/黑色/BBK', ['白色/BBK/均码'])).toBeNull();
  });
  it('斐乐仅对唯一的 11 位款号去尾，保留前导零，不合并只差末位的不同款号', () => {
    expect(extractStyleNumbers('货号（产品型号）\nK15B643903\n全部参数', 'fila')).toEqual(['K15B643903']);
    expect(extractStyleNumbers('货号(产品型号)：K15B642101F', 'fila')).toEqual(['K15B642101']);
    expect(extractStyleNumbers('货号：F12M421101A', 'fila')).toEqual(['F12M421101']);
    expect(extractStyleNumbers('货号：01234567891', 'fila')).toEqual(['0123456789']);
    expect(extractStyleNumbers('款号：F12M421101', 'fila')).toEqual(['F12M421101']);
    expect(extractStyleNumbers('货号：F12M421101A/F12M421101B', 'fila')).toEqual(['F12M421101A', 'F12M421101B']);
    expect(extractStyleNumbers('货号：01234567891', 'skechers')).toEqual(['01234567891']);
  });
  it('斐乐童装按厘米数和颜色匹配，童鞋核对鞋码与完整配色', () => {
    const fila = (source: string, options: string[]) => matchMerchantSpec(source, options, [], '', 'fila');
    expect(fila('110cm/牧筠白-IV', ['牧筠白-IV/110', 'RD宝蓝-NV/110', '牧筠白-IV/120'])).toBe('牧筠白-IV/110');
    expect(fila('110cm/牧筠白-IV', ['牧筠白-IV/110', '牧筠白-IV/110cm'])).toBeNull();
    expect(matchMerchantSpec('110cm/牧筠白-IV', ['牧筠白-IV/110'])).toBeNull();
    const shoe = '雨雾灰/斐乐白-NW/42(42码/内长26.0cm)';
    expect(fila('42码 内长26.0cm/雨雾灰/斐乐白-NW', [shoe])).toBe(shoe);
    expect(fila('42码 内长26.0cm/斐乐白-WT', [shoe,
      '斐乐白-WT/41(42码/内长26.0cm)', '斐乐白-WT/42(41码/内长26.0cm)', '斐乐白/黑-WT/42(42码/内长26.0cm)'])).toBeNull();
    expect(fila('42码 内长26.0cm/斐乐白-WT', ['斐乐白-WT/42(42码/内长26.0cm)'])).toBe('斐乐白-WT/42(42码/内长26.0cm)');
  });
  it('斐乐只标鞋码时按配色和鞋码唯一匹配，冲突和歧义仍跳过', () => {
    const match = (size: string, options: string[]) => matchMerchantSpec(`${size}/岩灰/大地黄-FW`, options, [], '', 'fila');
    const right = '岩灰/大地黄-FW/36(36码/内长22.5cm)';
    const wrong = ['岩灰/大地黄-FW/36.5(36.5码/内长23cm)', '岩灰/大地黄-FW/36(37码/内长23cm)',
      '岩灰/大地黄-WG/36(36码/内长22.5cm)', '岩灰/大地黄 WG/36(36码/内长22.5cm)', '岩灰/白-FW/36(36码/内长22.5cm)'];
    expect(match('36码', [...wrong, right])).toBe(right);
    expect(match('36', [right])).toBe(right);
    expect(match('36码', wrong)).toBeNull();
    expect(match('36码', [right, '岩灰/大地黄-FW/36(36码/内长23cm)'])).toBeNull();
    expect(match('36码 内长23cm', [right])).toBe(right);
    expect(match('36码', ['岩灰/大地黄-FW/36'])).toBe('岩灰/大地黄-FW/36');
    expect(matchMerchantSpec('36码/岩灰/大地黄-FW', [right])).toBeNull();
  });
  it.each([
    ['36码 内长22.5cm', '36'],
    ['36', '36（内长22.5cm）'],
    ['36', '36'],
    ['36码/内长22.5cm', '36码'],
    ['36码（内里加绒）', '36'],
    ['36', '36（36码/内里22.5cm）'],
    ['36码', '36码（内长 22.5 cm）'],
    ['36(36码/内长22.5cm)', '36码 内长22cm'],
    ['36.5码', '36.5（36.5码/内长23cm）'],
    ['36码', '36码']
  ])('斐乐鞋码 %s 与 %s 按完整配色和鞋码匹配', (from, to) => {
    const target = `岩灰/大地黄-FW/${to}`;
    const others = ['岩灰/大地黄-FW/37码', `岩灰/大地黄-WG/${to}`, `岩灰/白-FW/${to}`, `岩灰/大地黄/黑-FW/${to}`];
    expect(matchMerchantSpec(`${from}/岩灰/大地黄-FW`, [...others, target], [], '', 'fila')).toBe(target);
  });
  it('允许斯凯奇与斐乐，拒绝无效店铺', () => {
    expect(validateMerchantRightsInput({ shopId: 's1', brand: 'skechers' })).toEqual({ shopId: 's1', brand: 'skechers' });
    expect(validateMerchantRightsInput({ shopId: 's1', brand: 'fila' })).toEqual({ shopId: 's1', brand: 'fila' });
    expect(() => validateMerchantRightsInput({ shopId: '', brand: 'skechers' })).toThrow('店铺');
  });
});
