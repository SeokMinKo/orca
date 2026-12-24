import { describe, expect, it } from 'vitest'
import { parsePatch, unquotePath } from './diff'

describe('parsePatch', () => {
  it('numbers lines and counts changes', () => {
    const [file] = parsePatch(
      [
        'diff --git a/src/a b.ts b/src/a b.ts',
        'index 1..2 100644',
        '--- a/src/a b.ts\t',
        '+++ b/src/a b.ts\t',
        '@@ -3,3 +3,4 @@ fn',
        ' keep',
        '-old',
        '+new',
        '+more',
        ' end',
        '\\ No newline at end of file',
        ''
      ].join('\n')
    )
    expect(file).toMatchObject({ path: 'src/a b.ts', change: 'modified', added: 2, removed: 1 })
    expect(file.hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 3, 3],
      ['removed', 4, null],
      ['added', null, 4],
      ['added', null, 5],
      ['context', 5, 6],
      ['note', null, null]
    ])
  })

  it('keeps content that looks like a header', () => {
    const files = parsePatch(
      'diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1 @@\n--- drop\n-diff --git a/x b/x\n+++ add\n'
    )
    expect(files).toHaveLength(1)
    expect(files[0].hunks[0].lines.map((l) => l.text)).toEqual(['-- drop', 'diff --git a/x b/x', '++ add'])
  })

  it('reads new, deleted, renamed, binary and empty files', () => {
    const files = parsePatch(
      [
        'diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+x',
        'diff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-x',
        'diff --git a/o b/n\nsimilarity index 100%\nrename from o\nrename to n',
        'diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ',
        'diff --git a/empty file b/empty file\nnew file mode 100644'
      ].join('\n')
    )
    expect(files.map((f) => [f.path, f.change, f.binary])).toEqual([
      ['new', 'added', false],
      ['gone', 'deleted', false],
      ['n', 'renamed', false],
      ['i.png', 'modified', true],
      ['empty file', 'added', false]
    ])
    expect(files[2].oldPath).toBe('o')
  })

  it('decodes quoted names', () => {
    expect(unquotePath('"a/\\355\\225\\234\\t\\"x\\".md"')).toBe('a/한\t"x".md')
    const [file] = parsePatch('diff --git "a/\\355\\225\\234" "b/\\355\\225\\234"\nnew file mode 100644')
    expect(file.path).toBe('한')
  })
})
