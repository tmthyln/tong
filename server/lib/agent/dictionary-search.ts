// Dictionary search for the agent's dictionarySearch self-tool and the routes.
// The implementation lives in server/lib/dictionary/ (basic: single entries,
// sequence: ranked sequences of entries); this module keeps the agent's import path.

export { searchDictionary, basicSearch, type DictEntry, type SearchParams, type BasicSearchResult } from '../dictionary/basic'
export { sequenceSearch, type SequenceResult, type Sequence, type SequenceSegment } from '../dictionary/sequence'
