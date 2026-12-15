import { describe, expect, it } from 'vitest'
import { plainText, tokenizeInline } from './inline'

describe('tokenizeInline', () => {
  it('splits links, citations and emphasis', () => {
    expect(tokenizeInline('**[[玄天功|Xuantian Gong]]**: an *inner* art.[E3][U1]')).toEqual([
      { kind: 'link', label: '玄天功', display: 'Xuantian Gong', bold: true, italic: false },
      { kind: 'text', text: ': an ', bold: false, italic: false },
      { kind: 'text', text: 'inner', bold: false, italic: true },
      { kind: 'text', text: ' art.', bold: false, italic: false },
      { kind: 'cite', id: 'E3' },
      { kind: 'cite', id: 'U1' },
    ])
    expect(tokenizeInline('[[唐三]]')).toEqual([{ kind: 'link', label: '唐三', display: '唐三', bold: false, italic: false }])
  })

  it('plain text drops markup', () => {
    expect(plainText('**[[玄天功|Xuantian Gong]]** art. [E3]')).toBe('Xuantian Gong art.')
  })
})
