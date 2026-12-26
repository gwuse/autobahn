import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STARTER_BACKLOG_MD,
  detectTextFormat,
  restoreTextFormat,
  parseBacklog,
  moveItemBlock,
  insertNewCard,
  updateCardBlock,
  setCardStatus,
  toggleCardCheckbox,
  deleteCardBlock,
  exportBoard,
} from '../lib/markdown.mjs'

const LANES = ['Now', 'Next', 'Later']

test('handles UTF-8 BOM, CRLF line endings, and CJK content without corruption', () => {
  const crlfBom =
    '\ufeff# 项目看板\r\n\r\n' +
    '## Now\r\n\r\n' +
    '## 本周聚焦\r\n先完成中文字幕工具。\r\n\r\n' +
    '## TASK-001 · 修复 Windows CRLF 换行问题\r\n' +
    '- **状态：** open\r\n' +
    '- **优先级：** 高\r\n' +
    '- **大小：** M\r\n' +
    '- **标签：** windows, cjk\r\n' +
    '- **截止：** 2026-01-01\r\n' +
    '- **Done means:**\r\n' +
    '  - [x] 解析不残留 \\r\r\n' +
    '  - [ ] 写回保留 CRLF 与 BOM\r\n\r\n' +
    '## Next\r\n\r\n' +
    '## Later\r\n'

  const parsed = parseBacklog(crlfBom, LANES, '2026-12-27')
  assert.equal(parsed.pinned.length, 1)
  assert.equal(parsed.pinned[0].title, '本周聚焦')
  assert.equal(parsed.items.length, 1)

  const item = parsed.items[0]
  assert.equal(item.id, 'TASK-001')
  assert.equal(item.lane, 'Now')
  assert.equal(item.status, 'open')
  assert.equal(item.priority, 'P1')
  assert.equal(item.size, 'M')
  assert.deepEqual(item.tagList, ['windows', 'cjk'])
  assert.equal(item.due, '2026-01-01')
  assert.equal(item.overdue, true)
  assert.deepEqual(item.checklist, { total: 2, done: 1 })
  assert.ok(!item.body.includes('\r'), 'parsed body must strip \\r')

  const moved = moveItemBlock(crlfBom, LANES, { id: 'TASK-001', toLane: 'Next' })
  assert.ok(moved.startsWith('\ufeff'), 'BOM preserved after move')
  assert.ok(moved.includes('\r\n'), 'CRLF preserved after move')
  assert.ok(!moved.match(/[^\r]\n/), 'no stray LF in CRLF file')
  const reparsed = parseBacklog(moved, LANES, '2026-12-27')
  assert.equal(reparsed.items[0].lane, 'Next')
})

test('ignores ## headings and checkboxes inside fenced code blocks', () => {
  const md = `# Board

## Now

## TASK-010 · Render code snippets safely
- **Status:** open
\`\`\`markdown
## Fake Heading Inside Fence
- [ ] Fake checkbox inside fence
\`\`\`
- [ ] Real task item

## Next
`
  const parsed = parseBacklog(md, LANES)
  assert.equal(parsed.items.length, 1)
  assert.equal(parsed.pinned.length, 0)
  assert.deepEqual(parsed.items[0].checklist, { total: 1, done: 0 })

  const toggled = toggleCardCheckbox(md, 'TASK-010', 0)
  assert.ok(toggled.includes('- [ ] Fake checkbox inside fence'), 'fence checkbox untouched')
  assert.ok(toggled.includes('- [x] Real task item'), 'real checkbox toggled')

  const moved = moveItemBlock(toggled, LANES, { id: 'TASK-010', toLane: 'Next' })
  assert.ok(moved.includes('## Fake Heading Inside Fence'), 'fenced heading moved intact inside card')
  assert.equal(parseBacklog(moved, LANES).items[0].lane, 'Next')
})

test('moveItemBlock handles EOF without trailing newline and within-lane reordering', () => {
  const mdNoEof = `## Now

## TASK-001 · First
- **Status:** open

## TASK-002 · Second
- **Status:** open

## Next

## TASK-003 · Third at EOF
- **Status:** open`

  // Reorder TASK-003 before TASK-001 in Now
  const movedUp = moveItemBlock(mdNoEof, LANES, { id: 'TASK-003', toLane: 'Now', beforeId: 'TASK-001' })
  assert.ok(!movedUp.includes('- **Status:** open## '), 'no smashed headings')
  assert.ok(movedUp.includes('- **Status:** open\n\n## TASK-001'), 'blank line preserved before TASK-001')
  const ids = parseBacklog(movedUp, LANES).items.map((i) => i.id)
  assert.deepEqual(ids, ['TASK-003', 'TASK-001', 'TASK-002'])

  // Reject cross-lane beforeId mismatch
  assert.throws(
    () => moveItemBlock(mdNoEof, LANES, { id: 'TASK-001', toLane: 'Next', beforeId: 'TASK-002' }),
    /drop target not in lane/
  )
})

test('insertNewCard, updateCardBlock, setCardStatus, and deleteCardBlock round-trip cleanly', () => {
  const { id, content: added } = insertNewCard(
    STARTER_BACKLOG_MD,
    LANES,
    'TASK',
    {
      title: '支持日语假名检索',
      lane: 'Later',
      priority: 'P0',
      size: 'L',
      due: '2026-12-31',
      tags: 'i18n, search',
    },
    '2026-12-27'
  )
  assert.equal(id, 'TASK-004')
  let parsed = parseBacklog(added, LANES, '2026-12-27')
  const created = parsed.items.find((i) => i.id === 'TASK-004')
  assert.equal(created.lane, 'Later')
  assert.equal(created.priority, 'P0')
  assert.deepEqual(created.tagList, ['i18n', 'search'])

  const edited = updateCardBlock(added, 'TASK-004', {
    title: '支持中日韩全文检索',
    body: '- **Status:** blocked (waiting on index)\n- **Size:** M',
  })
  parsed = parseBacklog(edited, LANES, '2026-12-27')
  const afterEdit = parsed.items.find((i) => i.id === 'TASK-004')
  assert.equal(afterEdit.title, '支持中日韩全文检索')
  assert.equal(afterEdit.blocked, true)

  const blockedCn = setCardStatus(edited, 'TASK-004', '阻塞（等待素材）')
  assert.equal(parseBacklog(blockedCn, LANES).items.find((i) => i.id === 'TASK-004').blocked, true)

  const shipped = setCardStatus(blockedCn, 'TASK-004', '已完成 (2026-12-27)')
  assert.equal(parseBacklog(shipped, LANES).items.find((i) => i.id === 'TASK-004').done, true)

  const deleted = deleteCardBlock(shipped, 'TASK-004')
  assert.equal(parseBacklog(deleted, LANES).items.find((i) => i.id === 'TASK-004'), undefined)
})

test('exportBoard produces valid md, json, and Excel-friendly BOM csv', () => {
  const parsed = parseBacklog(STARTER_BACKLOG_MD, LANES, '2026-12-27')
  const board = { ...parsed, lanes: LANES, root: 'demo' }

  const mdOut = exportBoard(board, 'md')
  assert.ok(mdOut.includes('# demo — Board Summary'))
  assert.ok(mdOut.includes('**TASK-001**'))

  const jsonOut = JSON.parse(exportBoard(board, 'json'))
  assert.equal(jsonOut.items.length, 3)

  const csvOut = exportBoard(board, 'csv', { bom: true })
  assert.ok(csvOut.startsWith('\ufeffid,title,lane,state'))
  assert.ok(csvOut.includes('TASK-001'))
})

test('detectTextFormat and restoreTextFormat round-trip mixed line endings deterministically', () => {
  const raw = '\ufeffa\r\nb\r\n'
  const fmt = detectTextFormat(raw)
  assert.equal(fmt.hasBom, true)
  assert.equal(fmt.eol, '\r\n')
  assert.equal(restoreTextFormat(fmt.text, fmt), raw)
})
