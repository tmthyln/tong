import { describe, it, expect } from 'vitest'
import {
  startEnrichmentRun,
  completeEnrichmentRun,
  failEnrichmentRun,
  withEnrichmentRun,
  computeProcessingStatus,
  processingFailures,
  type EnrichmentRunSummary,
} from './enrichment-run'

interface FakeStatement {
  bind: (...args: unknown[]) => FakeStatement
  first: <T>() => Promise<T | null>
  all: <T>() => Promise<{ results: T[] }>
  run: () => Promise<void>
}

function makeDb(handlers: {
  first?: (sql: string, args: unknown[]) => unknown
  run?: (sql: string, args: unknown[]) => void
}): { db: D1Database; calls: { sql: string; args: unknown[] }[] } {
  const calls: { sql: string; args: unknown[] }[] = []
  const prepare = (sql: string): FakeStatement => {
    let bound: unknown[] = []
    const stmt: FakeStatement = {
      bind: (...args) => {
        bound = args
        return stmt
      },
      first: async <T>() => {
        calls.push({ sql, args: bound })
        return (handlers.first?.(sql, bound) ?? null) as T | null
      },
      all: async <T>() => {
        calls.push({ sql, args: bound })
        return { results: [] as T[] }
      },
      run: async () => {
        calls.push({ sql, args: bound })
        handlers.run?.(sql, bound)
      },
    }
    return stmt
  }
  return { db: { prepare } as unknown as D1Database, calls }
}

describe('startEnrichmentRun', () => {
  it('inserts an in_progress row with serialized JSON columns and returns the id', async () => {
    const { db, calls } = makeDb({
      first: (sql) => (sql.startsWith('INSERT') ? { id: 42 } : null),
    })

    const id = await startEnrichmentRun(db, {
      documentId: 7,
      kind: 'entity_extraction',
      model: '@cf/test/model',
      params: { temperature: 0, foo: 'bar' },
      ontology: [{ kind: 'node', name: 'Person', version: 2 }],
    })

    expect(id).toBe(42)
    const insert = calls.find((c) => c.sql.startsWith('INSERT'))!
    expect(insert.args[0]).toBe(7)
    expect(insert.args[1]).toBe('entity_extraction')
    expect(insert.args[2]).toBe('@cf/test/model')
    expect(JSON.parse(insert.args[3] as string)).toEqual({ temperature: 0, foo: 'bar' })
    expect(JSON.parse(insert.args[4] as string)).toEqual([
      { kind: 'node', name: 'Person', version: 2 },
    ])
    // started_at is a timestamp string
    expect(typeof insert.args[5]).toBe('string')
  })

  it('throws if INSERT returns null', async () => {
    const { db } = makeDb({ first: () => null })
    await expect(
      startEnrichmentRun(db, {
        documentId: 1,
        kind: 'entity_extraction',
        model: null,
        params: {},
        ontology: [],
      })
    ).rejects.toThrow(/Failed to insert/)
  })
})

describe('completeEnrichmentRun', () => {
  it('updates status to completed with summary and completed_at', async () => {
    const { db, calls } = makeDb({})
    await completeEnrichmentRun(db, 99, { entities_inserted: 12 })
    const update = calls.find((c) => c.sql.includes("SET status = 'completed'"))!
    expect(update.args[0]).toBe('{"entities_inserted":12}')
    expect(typeof update.args[1]).toBe('string')
    expect(update.args[2]).toBe(99)
  })
})

describe('failEnrichmentRun', () => {
  it('updates status to failed with error message', async () => {
    const { db, calls } = makeDb({})
    await failEnrichmentRun(db, 5, 'boom')
    const update = calls.find((c) => c.sql.includes("SET status = 'failed'"))!
    expect(update.args[0]).toBe('boom')
    expect(update.args[2]).toBe(5)
  })
})

describe('withEnrichmentRun', () => {
  it('wraps a successful function with start + complete', async () => {
    const { db, calls } = makeDb({
      first: (sql) => (sql.startsWith('INSERT') ? { id: 17 } : null),
    })

    const result = await withEnrichmentRun(
      db,
      {
        documentId: 1,
        kind: 'coreference_resolution',
        model: '@cf/x',
        params: {},
        ontology: [],
      },
      async (runId) => {
        expect(runId).toBe(17)
        return { result: 'ok', summary: { merged: 3 } }
      }
    )

    expect(result).toBe('ok')
    const complete = calls.find((c) => c.sql.includes("SET status = 'completed'"))
    const fail = calls.find((c) => c.sql.includes("SET status = 'failed'"))
    expect(complete).toBeDefined()
    expect(fail).toBeUndefined()
    expect(complete!.args[0]).toBe('{"merged":3}')
  })

  it('marks the run failed if the inner function throws, and re-throws', async () => {
    const { db, calls } = makeDb({
      first: (sql) => (sql.startsWith('INSERT') ? { id: 18 } : null),
    })

    await expect(
      withEnrichmentRun(
        db,
        {
          documentId: 1,
          kind: 'coreference_resolution',
          model: null,
          params: {},
          ontology: [],
        },
        async () => {
          throw new Error('LLM down')
        }
      )
    ).rejects.toThrow('LLM down')

    const fail = calls.find((c) => c.sql.includes("SET status = 'failed'"))
    expect(fail).toBeDefined()
    expect(fail!.args[0]).toBe('LLM down')
  })
})

describe('computeProcessingStatus', () => {
  const run = (
    kind: string,
    status: string,
    id: number,
    startedAt = '2026-01-01T00:00:00.000Z'
  ): EnrichmentRunSummary => ({ id, kind, status, startedAt })

  const allPreprocessingCompleted = (): EnrichmentRunSummary[] => [
    run('document_stored', 'completed', 1),
    run('chunk_embedding', 'completed', 2),
    run('entity_extraction', 'completed', 3),
    run('coreference_resolution', 'completed', 4),
    run('relationship_extraction', 'completed', 5),
    run('initial_translation', 'completed', 6),
    run('initial_translation_refinement', 'completed', 7),
  ]

  it('returns pending when there are no runs at all', () => {
    expect(computeProcessingStatus([])).toBe('pending')
  })

  it('returns pending when document_stored has not completed', () => {
    const runs = [run('document_stored', 'in_progress', 1)]
    expect(computeProcessingStatus(runs)).toBe('pending')
  })

  it('returns processing when document_stored is done but other preprocessing kinds are missing', () => {
    const runs = [run('document_stored', 'completed', 1)]
    expect(computeProcessingStatus(runs)).toBe('processing')
  })

  it('returns ready when every preprocessing kind has completed', () => {
    expect(computeProcessingStatus(allPreprocessingCompleted())).toBe('ready')
  })

  it('returns failed when a preprocessing kind failed and nothing is running', () => {
    const runs = allPreprocessingCompleted()
    runs[6] = run('initial_translation_refinement', 'failed', 7)
    expect(computeProcessingStatus(runs)).toBe('failed')
  })

  it('returns failed when storing the original failed', () => {
    expect(computeProcessingStatus([run('document_stored', 'failed', 1)])).toBe('failed')
  })

  it('keeps processing while a later step runs after a partial failure', () => {
    // The workflow continues past rejected chunk embeddings.
    const runs = [
      run('document_stored', 'completed', 1),
      run('chunk_embedding', 'failed', 2),
      run('entity_extraction', 'in_progress', 3),
    ]
    expect(computeProcessingStatus(runs)).toBe('processing')
  })

  it('clears a failure once a newer run of that kind completes', () => {
    const runs = [
      ...allPreprocessingCompleted().filter((r) => r.kind !== 'chunk_embedding'),
      run('chunk_embedding', 'failed', 20, '2026-01-01T00:00:00.000Z'),
      run('chunk_embedding', 'completed', 21, '2026-01-02T00:00:00.000Z'),
    ]
    expect(computeProcessingStatus(runs)).toBe('ready')
  })

  it('ignores entity_resolution when deciding ready', () => {
    const runs = [...allPreprocessingCompleted(), run('entity_resolution', 'failed', 8)]
    expect(computeProcessingStatus(runs)).toBe('ready')
  })

  it('uses only the latest run per kind, by startedAt', () => {
    const runs = [
      ...allPreprocessingCompleted(),
      run('initial_translation', 'failed', 99, '2026-01-02T00:00:00.000Z'),
    ]
    // The failed run is newer (later startedAt), so it wins over the completed one.
    expect(computeProcessingStatus(runs)).toBe('failed')
  })

  it('breaks startedAt ties using the higher id', () => {
    const runs = [
      ...allPreprocessingCompleted(),
      run('initial_translation', 'failed', 100),
    ]
    // Same startedAt as the original id-6 completed run; id 100 > 6 so it wins.
    expect(computeProcessingStatus(runs)).toBe('failed')
  })
})

describe('processingFailures', () => {
  const run = (kind: string, status: string, id: number, error: string | null = null) => ({
    id,
    kind,
    status,
    startedAt: `2026-01-01T00:00:0${id % 10}.000Z`,
    error,
  })

  it('lists the latest failed preprocessing runs in pipeline order', () => {
    const runs = [
      run('initial_translation', 'failed', 5, 'MT down'),
      run('document_stored', 'completed', 1),
      run('chunk_embedding', 'failed', 2, '3 of 9 chunk embeddings rejected'),
      run('entity_resolution', 'failed', 6, 'not preprocessing'),
    ]
    expect(processingFailures(runs)).toEqual([
      { kind: 'chunk_embedding', error: '3 of 9 chunk embeddings rejected' },
      { kind: 'initial_translation', error: 'MT down' },
    ])
  })

  it('ignores a failure superseded by a newer run', () => {
    expect(processingFailures([run('chunk_embedding', 'failed', 1, 'x'), run('chunk_embedding', 'completed', 2)])).toEqual([])
  })
})
