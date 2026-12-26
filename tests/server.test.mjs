import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAutobahnServer, parseCliArgs, resolveSafePath } from '../server.mjs'
import { STARTER_BACKLOG_MD } from '../lib/markdown.mjs'

const execFileAsync = promisify(execFile)

async function startTempServer(files = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autobahn-test-'))
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content, 'utf8')
  }
  const app = await createAutobahnServer({ dir, watchFiles: false })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const { port } = app.server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const cleanup = async () => {
    await app.closeAll()
    await rm(dir, { recursive: true, force: true })
  }
  return { dir, baseUrl, cleanup }
}

test('CLI arg parsing & path traversal guard', () => {
  const cli = parseCliArgs(['./my-notes', '--port', '5123', '--backlog', 'TODO.md', '--init', '--open', '--export=csv', '--bom'])
  assert.equal(cli.dir, './my-notes')
  assert.equal(cli.port, 5123)
  assert.equal(cli.backlog, 'TODO.md')
  assert.equal(cli.init, true)
  assert.equal(cli.open, true)
  assert.equal(cli.exportFormat, 'csv')
  assert.equal(cli.bom, true)

  assert.throws(() => parseCliArgs(['--port', '99999']), /Invalid --port/)
  assert.throws(() => resolveSafePath('/tmp/root', '../secret.txt'), /escapes root/)
  assert.throws(() => resolveSafePath('/tmp/root', 'sub/../../etc/passwd'), /escapes root/)
})

test('missing BACKLOG.md returns onboarding state and /api/init initializes board', async () => {
  const { baseUrl, cleanup } = await startTempServer({ 'NOTES.md': '# Notes\nHello\n' })
  try {
    let board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.equal(board.missing, true)
    assert.deepEqual(board.docs, ['NOTES.md'])

    const initRes = await fetch(`${baseUrl}/api/init`, { method: 'POST', body: '{}' })
    assert.equal(initRes.status, 200)

    board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.equal(board.missing, false)
    assert.equal(board.items.length, 3)
  } finally {
    await cleanup()
  }
})

test('end-to-end card lifecycle: new, edit, check, move to Shipped, duplicate, delete, undo, export', async () => {
  const { dir, baseUrl, cleanup } = await startTempServer({
    'BACKLOG.md': STARTER_BACKLOG_MD,
    'NOTES.md': '# Notes\nCJK 中文测试\n',
  })
  try {
    // 1. Create new card with CJK + fields
    const created = await (
      await fetch(`${baseUrl}/api/new`, {
        method: 'POST',
        body: JSON.stringify({
          title: '整理 B站歌词字幕',
          lane: 'Now',
          priority: 'P0',
          size: 'S',
          tags: 'video, lrc',
        }),
      })
    ).json()
    assert.equal(created.ok, true)
    assert.equal(created.id, 'TASK-004')

    // 2. Edit card title and body with checklist
    const editRes = await fetch(`${baseUrl}/api/card`, {
      method: 'POST',
      body: JSON.stringify({
        id: 'TASK-004',
        title: '整理 B站双语歌词字幕',
        body: '- **Status:** open\n- **Priority:** P0\n- **Done means:**\n  - [ ] 导入 LRC\n  - [ ] 导出双语 SRT',
      }),
    })
    assert.equal(editRes.status, 200)

    // 3. Toggle checklist item #0
    const chkRes = await fetch(`${baseUrl}/api/card/check`, {
      method: 'POST',
      body: JSON.stringify({ id: 'TASK-004', index: 0 }),
    })
    assert.equal(chkRes.status, 200)

    let board = await (await fetch(`${baseUrl}/api/board`)).json()
    let c4 = board.items.find((i) => i.id === 'TASK-004')
    assert.equal(c4.title, '整理 B站双语歌词字幕')
    assert.deepEqual(c4.checklist, { total: 2, done: 1 })

    // 4. Drag into Shipped -> marks done; drag back to Later -> reopens & moves
    await fetch(`${baseUrl}/api/move`, {
      method: 'POST',
      body: JSON.stringify({ id: 'TASK-004', toLane: 'Shipped' }),
    })
    board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.equal(board.items.find((i) => i.id === 'TASK-004').done, true)

    await fetch(`${baseUrl}/api/move`, {
      method: 'POST',
      body: JSON.stringify({ id: 'TASK-004', toLane: 'Later' }),
    })
    board = await (await fetch(`${baseUrl}/api/board`)).json()
    c4 = board.items.find((i) => i.id === 'TASK-004')
    assert.equal(c4.done, false)
    assert.equal(c4.lane, 'Later')

    // 5. Duplicate and Delete + Undo
    const dup = await (
      await fetch(`${baseUrl}/api/card/duplicate`, {
        method: 'POST',
        body: JSON.stringify({ id: 'TASK-004' }),
      })
    ).json()
    assert.equal(dup.id, 'TASK-005')

    await fetch(`${baseUrl}/api/card/delete`, {
      method: 'POST',
      body: JSON.stringify({ id: 'TASK-005' }),
    })
    board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.equal(board.items.find((i) => i.id === 'TASK-005'), undefined)

    const undoRes = await (await fetch(`${baseUrl}/api/undo`, { method: 'POST', body: '{}' })).json()
    assert.equal(undoRes.ok, true)
    board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.ok(board.items.find((i) => i.id === 'TASK-005'))

    // 6. Export CSV with BOM & UTF-8 charset header
    const csvResp = await fetch(`${baseUrl}/api/export?format=csv&bom=1`)
    assert.match(csvResp.headers.get('content-type'), /charset=utf-8/i)
    const csvText = await csvResp.text()
    assert.ok(csvText.includes('整理 B站双语歌词字幕'))

    // 7. Create a new doc and reject path traversal
    const docCreate = await fetch(`${baseUrl}/api/doc/create`, {
      method: 'POST',
      body: JSON.stringify({ name: '学习笔记' }),
    })
    assert.equal(docCreate.status, 200)
    const savedNote = await readFile(path.join(dir, '学习笔记.md'), 'utf8')
    assert.ok(savedNote.includes('# 学习笔记'))

    const badDoc = await fetch(`${baseUrl}/api/doc?name=../secret.txt`)
    assert.equal(badDoc.status, 400)

    const badJson = await fetch(`${baseUrl}/api/move`, { method: 'POST', body: '{bad json' })
    assert.equal(badJson.status, 400)
  } finally {
    await cleanup()
  }
})

test('serializes concurrent writes without losing cards', async () => {
  const { baseUrl, cleanup } = await startTempServer({ 'BACKLOG.md': STARTER_BACKLOG_MD })
  try {
    const requests = Array.from({ length: 10 }, (_, idx) =>
      fetch(`${baseUrl}/api/new`, {
        method: 'POST',
        body: JSON.stringify({ title: `Concurrent task ${idx + 1}`, lane: 'Next' }),
      }).then((r) => r.json())
    )
    const results = await Promise.all(requests)
    const ids = new Set(results.map((r) => r.id))
    assert.equal(ids.size, 10, 'all 10 concurrent card creations must mint unique IDs')

    const board = await (await fetch(`${baseUrl}/api/board`)).json()
    assert.equal(board.items.length, 13)
  } finally {
    await cleanup()
  }
})

test('CLI --init and --export work end-to-end and SSE broadcasts board-changed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autobahn-cli-'))
  try {
    const serverEntry = path.resolve('server.mjs')
    const { stdout: exportOut } = await execFileAsync(
      process.execPath,
      [serverEntry, dir, '--init', '--export', 'md'],
      { encoding: 'utf8' }
    )
    assert.ok(exportOut.includes('TASK-001'))
    assert.ok(exportOut.includes('## Now (1)'))

    // Multi-board detection & SSE live event
    await writeFile(path.join(dir, 'STUDY.md'), STARTER_BACKLOG_MD, 'utf8')
    const app = await createAutobahnServer({ dir, watchFiles: false })
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
    const { port } = app.server.address()
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const board = await (await fetch(`${baseUrl}/api/board`)).json()
      assert.deepEqual(board.boards, ['BACKLOG.md', 'STUDY.md'])

      const ac = new AbortController()
      const sseResp = await fetch(`${baseUrl}/api/events`, { signal: ac.signal })
      assert.equal(sseResp.status, 200)
      const reader = sseResp.body.getReader()

      await fetch(`${baseUrl}/api/new`, {
        method: 'POST',
        body: JSON.stringify({ title: 'SSE trigger', lane: 'Now' }),
      })

      let received = ''
      for (let i = 0; i < 4; i++) {
        const { value, done } = await reader.read()
        if (done) break
        received += Buffer.from(value).toString('utf8')
        if (received.includes('event: board-changed')) break
      }
      ac.abort()
      assert.ok(received.includes('event: board-changed'))

      // Switch active board to STUDY.md
      const sw = await fetch(`${baseUrl}/api/board/select`, {
        method: 'POST',
        body: JSON.stringify({ backlog: 'STUDY.md' }),
      })
      assert.equal(sw.status, 200)
      const studyBoard = await (await fetch(`${baseUrl}/api/board`)).json()
      assert.equal(studyBoard.backlog, 'STUDY.md')
      assert.equal(studyBoard.items.length, 3)
    } finally {
      await app.closeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
