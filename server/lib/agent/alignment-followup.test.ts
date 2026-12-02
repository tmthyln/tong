import { describe, expect, it } from 'vitest'
import { alignmentFixPrompt, newIssues, parseAlignmentFix } from './alignment-followup'
import { issueKey, type AlignmentClassification } from '../../../shared/alignment/types'

const c: AlignmentClassification = {
  version: 1,
  groups: [],
  issues: [
    { kind: 'number', src: [3], tgt: [9], message: '“2005” is rendered as “2006”: 2005 in the source vs 2006 in the translation' },
    { kind: 'entity', src: [0], tgt: [3], message: '杭州 is rendered as “Guangzhou”, but its preferred translation is “Hangzhou”' },
    { kind: 'number', src: [3], tgt: [9], message: '“2005” is rendered as “2006”: 2005 in the source vs 2006 in the translation' },
  ],
}

describe('alignment follow-up', () => {
  it('selects issues not yet handed to the agent, once each', () => {
    expect(newIssues(c, []).map((i) => i.kind)).toEqual(['number', 'entity'])
    expect(newIssues(c, [issueKey(c.issues[0]!)]).map((i) => i.kind)).toEqual(['entity'])
    expect(newIssues(null, [])).toEqual([])
  })

  it('asks for a JSON verdict and a minimal fix, and parses the reply', () => {
    const input = { documentId: 7, chunkId: 42, sourceText: '杭州的西湖很美。', draft: 'West Lake in Guangzhou is beautiful.', issues: newIssues(c, []), source: 'checks' as const }
    const { system, prompt } = alignmentFixPrompt(input)
    expect(system).toContain('Reply with JSON only')
    expect(prompt).toContain('2. [name inconsistent with its preferred translation]')
    const reply = 'Here you go:\n```json\n{"real": [2], "falseAlarms": [1], "translation": "West Lake in Hangzhou is beautiful.", "rationale": "Fixed the city name."}\n```'
    expect(parseAlignmentFix(reply, input.draft)).toEqual({ real: [2], falseAlarms: [1], translation: 'West Lake in Hangzhou is beautiful.', rationale: 'Fixed the city name.' })
    expect(parseAlignmentFix('{"real": [], "falseAlarms": [1, 2], "translation": "West Lake in Guangzhou is beautiful.", "rationale": ""}', input.draft)!.translation).toBeNull()
    expect(parseAlignmentFix('no json here', input.draft)).toBeNull()
  })
})
