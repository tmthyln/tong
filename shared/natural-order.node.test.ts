import { describe, it, expect } from 'vitest'
import { chineseNumeralValue, naturalCompare, naturalParts } from './natural-order'

describe('chineseNumeralValue', () => {
  it.each([
    ['一', 1],
    ['十', 10],
    ['十二', 12],
    ['二十', 20],
    ['三十五', 35],
    ['一百', 100],
    ['一百零五', 105],
    ['一百二十', 120],
    ['两千零一十', 2010],
    ['三千五百', 3500],
    ['一万二千', 12000],
    ['二〇二六', 2026],
    ['兩', 2],
  ])('%s = %d', (s, n) => {
    expect(chineseNumeralValue(s)).toBe(n)
  })

  it('rejects malformed numerals', () => {
    expect(chineseNumeralValue('')).toBe(null)
    expect(chineseNumeralValue('三四十五')).toBe(null)
    expect(chineseNumeralValue('第')).toBe(null)
  })
})

describe('naturalParts', () => {
  it('reads Chinese numerals only after 第', () => {
    expect(naturalParts('第十二章 三人行')).toEqual(['第', 12, '章 三人行'])
  })

  it('reads ASCII and fullwidth digit runs', () => {
    expect(naturalParts('斗罗大陆_12_x.md')).toEqual(['斗罗大陆_', 12, '_x.md'])
    expect(naturalParts('第１０回')).toEqual(['第', 10, '回'])
  })
})

describe('naturalCompare', () => {
  const sorted = (xs: string[]) => [...xs].sort(naturalCompare)

  it('puts chapters numbered in Chinese in reading order', () => {
    // The order a plain string sort produced in the library tree (code-point order of 一七三二五六四).
    const titles = [
      '第一集 斗罗世界 引子 穿越的唐家三少',
      '第一集 斗罗世界 第一章 斗罗大陆，异界唐三',
      '第一集 斗罗世界 第七章 小舞，你还要啊？',
      '第一集 斗罗世界 第三章 双生武魂',
      '第一集 斗罗世界 第二章 废武魂与先天满魂力',
      '第一集 斗罗世界 第五章 大师？师傅？',
      '第一集 斗罗世界 第六章 我叫小舞，跳舞的舞',
      '第一集 斗罗世界 第四章 异界唐三的第一件暗器',
    ]
    expect(sorted(titles).map((t) => t.split(' ')[2])).toEqual([
      '引子', '第一章', '第二章', '第三章', '第四章', '第五章', '第六章', '第七章',
    ])
  })

  it('orders 第九回 < 第十回 < 第十一回 < 第一百回 < 第一百零一回', () => {
    expect(sorted(['第一百零一回', '第十一回', '第一百回', '第九回', '第十回'])).toEqual([
      '第九回', '第十回', '第十一回', '第一百回', '第一百零一回',
    ])
  })

  it('orders digit runs by value', () => {
    expect(sorted(['ch10.md', 'ch2.md', 'ch1.md'])).toEqual(['ch1.md', 'ch2.md', 'ch10.md'])
  })

  it('keeps code-point order for text without numbers', () => {
    expect(sorted(['b', 'a', 'c'])).toEqual(['a', 'b', 'c'])
    expect(naturalCompare('same', 'same')).toBe(0)
  })

  it('does not read a numeral that is not after 第 (三国 stays text)', () => {
    expect(sorted(['三国', '二十四史'])).toEqual(['三国', '二十四史'].sort())
  })
})
