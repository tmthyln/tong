import { describe, it, expect } from 'vitest'
import {
  buildLibraryTree,
  canAssignDocumentScope,
  nearestAncestorAffinity,
  type FolderAffinityRow,
} from './library'

describe('nearestAncestorAffinity', () => {
  it('returns null when folderId is null', () => {
    expect(nearestAncestorAffinity([], null)).toBe(null)
  })

  it('returns the folder’s own affinity when set directly', () => {
    const folders: FolderAffinityRow[] = [{ id: 1, parent_id: null, knowledge_scope_id: 7 }]
    expect(nearestAncestorAffinity(folders, 1)).toBe(7)
  })

  it('inherits from the nearest ancestor with an affinity', () => {
    // 3 (none) -> 2 (none) -> 1 (scope 7)
    const folders: FolderAffinityRow[] = [
      { id: 1, parent_id: null, knowledge_scope_id: 7 },
      { id: 2, parent_id: 1, knowledge_scope_id: null },
      { id: 3, parent_id: 2, knowledge_scope_id: null },
    ]
    expect(nearestAncestorAffinity(folders, 3)).toBe(7)
  })

  it('prefers the closest ancestor when multiple ancestors have affinities', () => {
    // 3 (none) -> 2 (scope 9) -> 1 (scope 7); closest is 9
    const folders: FolderAffinityRow[] = [
      { id: 1, parent_id: null, knowledge_scope_id: 7 },
      { id: 2, parent_id: 1, knowledge_scope_id: 9 },
      { id: 3, parent_id: 2, knowledge_scope_id: null },
    ]
    expect(nearestAncestorAffinity(folders, 3)).toBe(9)
  })

  it('returns null when no ancestor has an affinity', () => {
    const folders: FolderAffinityRow[] = [
      { id: 1, parent_id: null, knowledge_scope_id: null },
      { id: 2, parent_id: 1, knowledge_scope_id: null },
    ]
    expect(nearestAncestorAffinity(folders, 2)).toBe(null)
  })

  it('returns null when the folder is missing from the set', () => {
    expect(nearestAncestorAffinity([], 99)).toBe(null)
  })

  it('is cycle-safe and returns null when a cycle has no affinity', () => {
    // 1 -> 2 -> 1 (cycle), neither has an affinity
    const folders: FolderAffinityRow[] = [
      { id: 1, parent_id: 2, knowledge_scope_id: null },
      { id: 2, parent_id: 1, knowledge_scope_id: null },
    ]
    expect(nearestAncestorAffinity(folders, 1)).toBe(null)
  })

  it('finds an affinity even within a cycle', () => {
    const folders: FolderAffinityRow[] = [
      { id: 1, parent_id: 2, knowledge_scope_id: null },
      { id: 2, parent_id: 1, knowledge_scope_id: 5 },
    ]
    expect(nearestAncestorAffinity(folders, 1)).toBe(5)
  })
})

describe('canAssignDocumentScope', () => {
  it('allows initial assignment when current scope is null', () => {
    expect(canAssignDocumentScope(null, 7)).toBe(true)
  })

  it('allows leaving scope null when it was already null', () => {
    expect(canAssignDocumentScope(null, null)).toBe(true)
  })

  it('allows idempotent re-assert of the same scope', () => {
    expect(canAssignDocumentScope(7, 7)).toBe(true)
  })

  it('rejects switching to a different scope once set', () => {
    expect(canAssignDocumentScope(7, 9)).toBe(false)
  })

  it('rejects clearing a scope that was already set', () => {
    expect(canAssignDocumentScope(7, null)).toBe(false)
  })
})

describe('buildLibraryTree', () => {
  const doc = (id: number, title: string | null, filename: string, parent: number | null, sort: number | null = null) => ({
    id,
    title,
    original_doc_filename: filename,
    parent_id: parent,
    extracted_doc_char_count: 100,
    sort_index: sort,
  })

  it('orders untitled-index chapters in reading order, not code-point order', () => {
    const tree = buildLibraryTree(
      [{ id: 1, name: '斗罗大陆', parent_id: null, group_type: 'book' }],
      [
        doc(10, '第一集 第七章 小舞', '斗罗大陆_8_.md', 1),
        doc(11, '第一集 第三章 双生武魂', '斗罗大陆_4_.md', 1),
        doc(12, '第一集 第二章 废武魂', '斗罗大陆_3_.md', 1),
        doc(13, '第一集 第一章 异界唐三', '斗罗大陆_2_.md', 1),
        doc(14, '第一集 第十章 后来', '斗罗大陆_11_.md', 1),
      ]
    )
    expect(tree[0].children!.map((n) => n.documentId)).toEqual([13, 12, 11, 10, 14])
  })

  it('lets sort_index win over the title', () => {
    const tree = buildLibraryTree([], [doc(1, '第一回', 'a', null, 2), doc(2, '第二回', 'b', null, 1)])
    expect(tree.map((n) => n.documentId)).toEqual([2, 1])
  })

  it('falls back to the filename, naturally ordered, when titles tie', () => {
    const tree = buildLibraryTree([], [doc(1, null, 'ch10.md', null), doc(2, null, 'ch2.md', null)])
    expect(tree.map((n) => n.name)).toEqual(['ch2.md', 'ch10.md'])
  })

  it('puts folders before documents and nests child folders', () => {
    const tree = buildLibraryTree(
      [
        { id: 2, name: 'Book 10', parent_id: null, group_type: 'book' },
        { id: 1, name: 'Book 2', parent_id: null, group_type: 'book' },
        { id: 3, name: 'Inner', parent_id: 1, group_type: 'collection' },
      ],
      [doc(5, 'Loose', 'loose.md', null), doc(6, 'In book', 'x.md', 1)]
    )
    expect(tree.map((n) => n.name)).toEqual(['Book 2', 'Book 10', 'Loose'])
    expect(tree[0].children!.map((n) => n.name)).toEqual(['Inner', 'In book'])
  })
})
