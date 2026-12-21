import { describe, expect, it } from 'vitest'
import { alignmentFixPrompt, issuesToFix, newIssues, parseAlignmentFix } from './alignment-followup'
import { issueKey, type AlignmentClassification } from '../../../shared/alignment/types'

const c: AlignmentClassification = {
  version: 1,
  groups: [],
  issues: [
    { kind: 'number', src: [3], tgt: [9], verdict: { real: true, p: 0.97, by: 'glide' }, message: '“2005” is rendered as “2006”: 2005 in the source vs 2006 in the translation' },
    { kind: 'entity', src: [0], tgt: [3], verdict: { real: true, p: 0.97, by: 'glide' }, message: '杭州 is rendered as “Guangzhou”, but its preferred translation is “Hangzhou”' },
    { kind: 'number', src: [3], tgt: [9], verdict: { real: true, p: 0.97, by: 'glide' }, message: '“2005” is rendered as “2006”: 2005 in the source vs 2006 in the translation' },
  ],
}

describe('alignment follow-up', () => {
  it('never selects what the judge has not confirmed', () => {
    const claims = c.issues.map(({ verdict: _, ...i }) => i)
    expect(newIssues({ ...c, issues: claims }, [])).toEqual([])
    expect(newIssues({ ...c, issues: claims.map((i) => ({ ...i, verdict: { real: false, p: 0.1, by: 'glide' as const } })) }, [])).toEqual([])
  })

  it('selects issues not yet handed to the agent, once each', () => {
    expect(newIssues(c, []).map((i) => i.kind)).toEqual(['number', 'entity'])
    expect(newIssues(c, [issueKey(c.issues[0]!)]).map((i) => i.kind)).toEqual(['entity'])
    expect(newIssues(null, [])).toEqual([])
  })

  it('fixes earlier issues again only while their suggestion, about to be replaced, is unreviewed', () => {
    const [a, b] = newIssues(c, [])
    const input = { documentId: 7, chunkId: 42, sourceText: '', draft: '', issues: [b!], earlier: [a!] }
    expect(issuesToFix(input, true)).toEqual([a, b])
    expect(issuesToFix(input, false)).toEqual([b])
  })

  it('asks for a minimal fix as JSON, and parses the reply', () => {
    const input = { documentId: 7, chunkId: 42, sourceText: '杭州的西湖很美。', draft: 'West Lake in Guangzhou is beautiful.', issues: newIssues(c, []) }
    const { system, prompt } = alignmentFixPrompt(input)
    expect(system).toContain('Reply with JSON only')
    expect(prompt).toContain('2. [name mistranslated or missing]')
    const reply = 'Here you go:\n```json\n{"real": [2], "falseAlarms": [1], "translation": "West Lake in Hangzhou is beautiful.", "rationale": "Fixed the city name."}\n```'
    expect(parseAlignmentFix(reply, input.draft)).toEqual({ real: [2], falseAlarms: [1], translation: 'West Lake in Hangzhou is beautiful.', rationale: 'Fixed the city name.' })
    expect(parseAlignmentFix('{"real": [], "falseAlarms": [1, 2], "translation": "West Lake in Guangzhou is beautiful.", "rationale": ""}', input.draft)!.translation).toBeNull()
    expect(parseAlignmentFix('no json here', input.draft)).toBeNull()
  })
})
