// Pure Markdown board parser, mutator, and exporter for Autobahn.
// Zero external dependencies; preserves UTF-8 BOM and CRLF/LF line endings.

export const STARTER_BACKLOG_MD = `# Project Backlog

Managed with Autobahn — edit in any editor or drag cards in the browser.

## Now

## Sprint — focus
Keep the current work small and concrete.

## TASK-001 · Set up your first task
- **Status:** open
- **Priority:** P1
- **Size:** S
- **Tags:** setup
- **Why:** Start tracking real work in plain Markdown.
- **Done means:**
  - [ ] Review the card format in FORMAT.md
  - [ ] Drag this card to Next or Shipped

## Next

## TASK-002 · Try quick filters and checklists
- **Status:** open
- **Priority:** P2
- **Size:** S
- **Tags:** workflow
- **Done means:**
  - [ ] Press \`/\` to search cards
  - [ ] Press \`n\` to create a new card

## Later

## TASK-003 · Explore docs & live sync
- **Status:** open
- **Size:** M
- **Tags:** docs
`

const CARD_ID_RE = /^([A-Za-z][A-Za-z0-9_-]*-\d+)\s*(?:·|\s-\s)\s*(.+)$/
const DONE_TITLE_RE = /\b(SHIPPED|DONE|RETRACTED|RETIRED)\b/
const DONE_STATUS_RE = /^(?:(?:done|shipped|resolved|retracted|retired|sent|superseded)\b|(?:已完成|完成|已发布|已解决)(?=$|[\s(（:：,，—-]))/i
const BLOCKED_STATUS_RE = /^(?:blocked\b|(?:阻塞|卡住)(?=$|[\s(（:：,，—-]))/i
const FENCE_RE = /^(\s*)(`{3,}|~{3,})/
const CHECKBOX_RE = /^(\s*[-*]\s+)\[([ xX])\](\s+.*)$/

export function detectTextFormat(raw) {
  let text = raw
  let hasBom = false
  if (text.startsWith('\ufeff')) {
    hasBom = true
    text = text.slice(1)
  }
  const crlfCount = (text.match(/\r\n/g) || []).length
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) || []).length
  const eol = crlfCount > lfOnlyCount ? '\r\n' : '\n'
  const endsWithNewline = /\r?\n$/.test(text)
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  return { text, hasBom, eol, endsWithNewline }
}

export function restoreTextFormat(text, fmt) {
  let normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (fmt.endsWithNewline && normalized.length > 0 && !normalized.endsWith('\n')) {
    normalized += '\n'
  }
  const out = fmt.eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
  return (fmt.hasBom ? '\ufeff' : '') + out
}

// Scan `## ` headings while ignoring headings inside ``` or ~~~ fenced blocks.
export function scanHeadings(lines) {
  const heads = []
  let fenceChar = null
  let fenceLen = 0
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    const fm = l.match(FENCE_RE)
    if (fm) {
      const ch = fm[2][0]
      const len = fm[2].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
      } else if (fenceChar === ch && len >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    if (fenceChar) continue
    if (/^## /.test(l)) {
      heads.push({ i, text: l.slice(3).trim() })
    }
  }
  return heads
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractField(body, names) {
  for (const name of names) {
    const re = new RegExp(`^[ \\t]*(?:[-*]\\s+)?\\*\\*${escapeRegExp(name)}[:：]\\*\\*\\s*([^\\n]+)`, 'mi')
    const m = body.match(re)
    if (m) return m[1].replace(/\*/g, '').trim()
  }
  return null
}

function parseTags(rawTags) {
  if (!rawTags) return []
  const cleaned = rawTags.split('(')[0].split(/\s+—/)[0].trim()
  if (!cleaned || /^(tbd|none|n\/a|无)$/i.test(cleaned)) return []
  return cleaned
    .split(/[,，;|]+/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter(Boolean)
}

function normalizePriority(raw) {
  if (!raw) return null
  const t = raw.trim()
  if (/^(tbd|none|n\/a)$/i.test(t)) return null
  const pm = t.match(/\b(P[0-3])\b/i)
  if (pm) return pm[1].toUpperCase()
  if (/^(urgent|critical|high|高|紧急)$/i.test(t)) return 'P1'
  if (/^(medium|med|normal|中)$/i.test(t)) return 'P2'
  if (/^(low|minor|低)$/i.test(t)) return 'P3'
  return t.slice(0, 12)
}

function parseDueDate(raw) {
  if (!raw) return null
  const m = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/)
  return m ? m[1] : null
}

function countChecklist(bodyLines) {
  let fenceChar = null
  let fenceLen = 0
  let total = 0
  let done = 0
  for (const l of bodyLines) {
    const fm = l.match(FENCE_RE)
    if (fm) {
      const ch = fm[2][0]
      const len = fm[2].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
      } else if (fenceChar === ch && len >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    if (fenceChar) continue
    const cm = l.match(CHECKBOX_RE)
    if (cm) {
      total++
      if (cm[2].toLowerCase() === 'x') done++
    }
  }
  return { total, done }
}

export function parseBacklog(rawMd, lanes, todayStr = new Date().toISOString().slice(0, 10)) {
  const { text } = detectTextFormat(rawMd)
  const lines = text.split('\n')
  const heads = scanHeadings(lines)
  const spanEnd = (idx) => (idx + 1 < heads.length ? heads[idx + 1].i : lines.length)

  let lane = null
  const items = []
  const pinned = []

  heads.forEach((h, idx) => {
    if (lanes.includes(h.text)) {
      lane = h.text
      return
    }
    const m = h.text.match(CARD_ID_RE)
    const bodyLines = lines.slice(h.i + 1, spanEnd(idx))
    const body = bodyLines.join('\n')
    const status = extractField(body, ['Status', '状态'])
    const size = extractField(body, ['Size', '大小', '工时'])
    const tags = extractField(body, ['Tags', 'Tag', '标签'])
    const priority = normalizePriority(extractField(body, ['Priority', '优先级']))
    const due = parseDueDate(extractField(body, ['Due', 'Deadline', '截止', '截止日期']))
    const checklist = countChecklist(bodyLines)

    if (m) {
      const done =
        DONE_TITLE_RE.test(h.text) ||
        DONE_TITLE_RE.test(status ?? '') ||
        DONE_STATUS_RE.test(status ?? '')
      const blocked = !done && BLOCKED_STATUS_RE.test(status ?? '')
      const overdue = Boolean(!done && due && due < todayStr)
      items.push({
        id: m[1],
        title: m[2],
        lane,
        status,
        done,
        blocked,
        overdue,
        line: h.i + 1,
        body: body.trim(),
        size,
        tags,
        tagList: parseTags(tags),
        priority,
        due,
        checklist,
      })
    } else if (lane === lanes[0]) {
      pinned.push({ title: h.text, body: body.trim() })
    }
  })

  return { items, pinned }
}

function findCardIndex(heads, id) {
  return heads.findIndex((h) => {
    const m = h.text.match(CARD_ID_RE)
    return m && m[1] === id
  })
}

function ensureTrailingBlank(blockLines) {
  const out = [...blockLines]
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  out.push('')
  return out
}

function trimEndBlankLines(lines) {
  const out = [...lines]
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out
}

export function moveItemBlock(rawMd, lanes, { id, toLane, beforeId }) {
  if (!lanes.includes(toLane)) throw new Error('bad lane')
  if (beforeId === id) return rawMd

  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  const idx = findCardIndex(heads, id)
  if (idx === -1) throw new Error('item not found')

  const start = heads[idx].i
  const end = idx + 1 < heads.length ? heads[idx + 1].i : lines.length
  const block = ensureTrailingBlank(lines.slice(start, end))
  const rest = [...lines.slice(0, start), ...lines.slice(end)]
  const rheads = scanHeadings(rest)

  let insertAt
  if (beforeId) {
    const targetIdx = findCardIndex(rheads, beforeId)
    if (targetIdx === -1) throw new Error('drop target not found')
    let targetLane = null
    for (let k = 0; k < targetIdx; k++) {
      if (lanes.includes(rheads[k].text)) targetLane = rheads[k].text
    }
    if (targetLane !== toLane) throw new Error('drop target not in lane')
    insertAt = rheads[targetIdx].i
  } else {
    const laneIdx = rheads.findIndex((h) => h.text === toLane)
    if (laneIdx === -1) throw new Error('lane not found')
    const nextLane = rheads.slice(laneIdx + 1).find((h) => lanes.includes(h.text))
    insertAt = nextLane ? nextLane.i : rest.length
  }

  // Ensure blank line separation before inserted block if previous line is non-empty.
  const beforeSlice = rest.slice(0, insertAt)
  if (beforeSlice.length > 0 && beforeSlice[beforeSlice.length - 1] !== '') {
    beforeSlice.push('')
  }
  const afterSlice = rest.slice(insertAt)
  if (afterSlice.length === 0) {
    // At EOF, keep single trailing newline style clean.
    const cleanBlock = trimEndBlankLines(block)
    return restoreTextFormat([...beforeSlice, ...cleanBlock].join('\n'), {
      ...fmt,
      endsWithNewline: true,
    })
  }
  // Avoid triple blank lines when inserting before another heading.
  while (afterSlice.length > 0 && afterSlice[0] === '' && block[block.length - 1] === '') {
    afterSlice.shift()
  }
  return restoreTextFormat([...beforeSlice, ...block, ...afterSlice].join('\n'), fmt)
}

export function insertNewCard(
  rawMd,
  lanes,
  prefix,
  { title, lane, status, size, priority, due, tags, body } = {},
  todayStr = new Date().toISOString().slice(0, 10)
) {
  if (!lanes.includes(lane)) throw new Error('bad lane')
  if (!title || !title.trim()) throw new Error('title required')

  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  let max = 0
  const prefixRe = new RegExp(`^${escapeRegExp(prefix)}-(\\d+)\\b`)
  for (const h of heads) {
    const m = h.text.match(prefixRe)
    if (m) max = Math.max(max, Number(m[1]))
  }
  const id = `${prefix}-${String(max + 1).padStart(3, '0')}`

  let cardLines
  if (typeof body === 'string' && body.trim()) {
    cardLines = [`## ${id} · ${title.trim()}`, ...body.replace(/\r\n/g, '\n').trimEnd().split('\n')]
  } else {
    cardLines = [
      `## ${id} · ${title.trim()}`,
      `- **Status:** ${(status && status.trim()) || `open (carded ${todayStr} via Autobahn)`}`,
    ]
    if (priority && priority.trim()) cardLines.push(`- **Priority:** ${priority.trim()}`)
    cardLines.push(`- **Size:** ${(size && size.trim()) || 'tbd'}`)
    if (due && due.trim()) cardLines.push(`- **Due:** ${due.trim()}`)
    if (tags && tags.trim()) cardLines.push(`- **Tags:** ${tags.trim()}`)
    cardLines.push('- **Why:** tbd', '- **Spec:** tbd', '- **Done means:** tbd')
  }

  const laneIdx = heads.findIndex((h) => h.text === lane)
  if (laneIdx === -1) throw new Error('lane not found')
  const nextLane = heads.slice(laneIdx + 1).find((h) => lanes.includes(h.text))
  const insertAt = nextLane ? nextLane.i : lines.length

  const beforeSlice = lines.slice(0, insertAt)
  if (beforeSlice.length > 0 && beforeSlice[beforeSlice.length - 1] !== '') {
    beforeSlice.push('')
  }
  const afterSlice = lines.slice(insertAt)
  const block = ensureTrailingBlank(cardLines)
  if (afterSlice.length === 0) {
    return {
      id,
      content: restoreTextFormat([...beforeSlice, ...trimEndBlankLines(block)].join('\n'), {
        ...fmt,
        endsWithNewline: true,
      }),
    }
  }
  while (afterSlice.length > 0 && afterSlice[0] === '' && block[block.length - 1] === '') {
    afterSlice.shift()
  }
  return {
    id,
    content: restoreTextFormat([...beforeSlice, ...block, ...afterSlice].join('\n'), fmt),
  }
}

export function updateCardBlock(rawMd, id, { title, body }) {
  if (typeof body !== 'string') throw new Error('body required')
  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  const idx = findCardIndex(heads, id)
  if (idx === -1) throw new Error('card not found')

  const headLine =
    typeof title === 'string' && title.trim()
      ? `## ${id} · ${title.trim()}`
      : lines[heads[idx].i]

  const start = heads[idx].i
  const end = idx + 1 < heads.length ? heads[idx + 1].i : lines.length
  const cleanBody = body.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const bodyLines = cleanBody ? cleanBody.split('\n') : []
  const replacement = [headLine, ...bodyLines]
  const afterSlice = lines.slice(end)

  if (afterSlice.length === 0) {
    return restoreTextFormat([...lines.slice(0, start), ...replacement].join('\n'), {
      ...fmt,
      endsWithNewline: fmt.endsWithNewline || true,
    })
  }
  return restoreTextFormat([...lines.slice(0, start), ...replacement, '', ...afterSlice].join('\n'), fmt)
}

export function setCardStatus(rawMd, id, newStatus) {
  if (!newStatus || !newStatus.trim()) throw new Error('status required')
  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  const idx = findCardIndex(heads, id)
  if (idx === -1) throw new Error('card not found')

  const start = heads[idx].i + 1
  const end = idx + 1 < heads.length ? heads[idx + 1].i : lines.length
  const blockBody = lines.slice(start, end)
  const statusLineRe = /^([ \t]*(?:[-*]\s+)?\*\*(?:Status|状态)[:：]\*\*).*$/i
  let replaced = false
  const nextBody = blockBody.map((l) => {
    if (!replaced && statusLineRe.test(l)) {
      replaced = true
      return l.replace(statusLineRe, `$1 ${newStatus.trim()}`)
    }
    return l
  })
  if (!replaced) {
    nextBody.unshift(`- **Status:** ${newStatus.trim()}`)
  }
  return restoreTextFormat([...lines.slice(0, start), ...nextBody, ...lines.slice(end)].join('\n'), fmt)
}

export function toggleCardCheckbox(rawMd, id, checkboxIndex) {
  if (!Number.isInteger(checkboxIndex) || checkboxIndex < 0) throw new Error('invalid checkbox index')
  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  const idx = findCardIndex(heads, id)
  if (idx === -1) throw new Error('card not found')

  const start = heads[idx].i + 1
  const end = idx + 1 < heads.length ? heads[idx + 1].i : lines.length
  let seen = 0
  let fenceChar = null
  let fenceLen = 0
  let found = false

  for (let i = start; i < end; i++) {
    const l = lines[i]
    const fm = l.match(FENCE_RE)
    if (fm) {
      const ch = fm[2][0]
      const len = fm[2].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = len
      } else if (fenceChar === ch && len >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    if (fenceChar) continue
    const cm = l.match(CHECKBOX_RE)
    if (cm) {
      if (seen === checkboxIndex) {
        const nextMark = cm[2].toLowerCase() === 'x' ? ' ' : 'x'
        lines[i] = `${cm[1]}[${nextMark}]${cm[3]}`
        found = true
        break
      }
      seen++
    }
  }
  if (!found) throw new Error('checkbox not found')
  return restoreTextFormat(lines.join('\n'), fmt)
}

export function deleteCardBlock(rawMd, id) {
  const fmt = detectTextFormat(rawMd)
  const lines = fmt.text.split('\n')
  const heads = scanHeadings(lines)
  const idx = findCardIndex(heads, id)
  if (idx === -1) throw new Error('card not found')

  const start = heads[idx].i
  const end = idx + 1 < heads.length ? heads[idx + 1].i : lines.length
  const before = lines.slice(0, start)
  const after = lines.slice(end)
  while (before.length > 0 && before[before.length - 1] === '' && after.length > 0 && after[0] === '') {
    after.shift()
  }
  if (after.length === 0) {
    return restoreTextFormat(trimEndBlankLines(before).join('\n'), fmt)
  }
  return restoreTextFormat([...before, ...after].join('\n'), fmt)
}

function csvEscape(v) {
  const s = v == null ? '' : String(v)
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

export function exportBoard(boardData, format = 'md', { bom = false } = {}) {
  const fmt = String(format || 'md').toLowerCase()
  if (fmt === 'json') {
    return JSON.stringify(boardData, null, 2)
  }
  if (fmt === 'csv') {
    const header = ['id', 'title', 'lane', 'state', 'priority', 'size', 'due', 'tags', 'status', 'checklist']
    const rows = [header.join(',')]
    for (const item of boardData.items) {
      const state = item.done ? 'shipped' : item.blocked ? 'blocked' : item.overdue ? 'overdue' : 'active'
      const chk = item.checklist?.total ? `${item.checklist.done}/${item.checklist.total}` : ''
      rows.push(
        [
          item.id,
          item.title,
          item.lane || '',
          state,
          item.priority || '',
          item.size || '',
          item.due || '',
          item.tags || '',
          item.status || '',
          chk,
        ]
          .map(csvEscape)
          .join(',')
      )
    }
    return (bom ? '\ufeff' : '') + rows.join('\r\n') + '\r\n'
  }
  if (fmt === 'md' || fmt === 'markdown') {
    const out = [`# ${boardData.root || 'Autobahn'} — Board Summary`, '']
    const groups = [...(boardData.lanes || []), 'Shipped']
    for (const group of groups) {
      const items = boardData.items.filter((i) => (group === 'Shipped' ? i.done : !i.done && i.lane === group))
      out.push(`## ${group} (${items.length})`, '')
      if (items.length === 0) {
        out.push('_Empty_', '')
        continue
      }
      for (const item of items) {
        const meta = [item.priority, item.size, item.due ? `due ${item.due}` : null, item.tags].filter(Boolean)
        const metaStr = meta.length ? ` _[${meta.join(' · ')}]_` : ''
        const statusStr = item.status ? ` — ${item.status}` : ''
        out.push(`- **${item.id}** ${item.title}${metaStr}${statusStr}`)
      }
      out.push('')
    }
    return out.join('\n')
  }
  throw new Error(`unsupported export format: ${format}`)
}
