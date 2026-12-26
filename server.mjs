// Autobahn — a kanban board that lives in your markdown.
// Zero dependencies. Your BACKLOG.md stays the single source of truth:
// this server parses it into lanes, and a drag between lanes rewrites the
// file (the whole ## CARD block moves, byte-for-byte). Commit as usual.
//
//   node server.mjs [dir]        → http://localhost:4780
//   node server.mjs [dir] --init --open --port 4780
//
// Optional autobahn.config.json in [dir]:
//   {
//     "backlog": "BACKLOG.md",           // the board file
//     "docs": ["PLAN.md", "NOTES.md"],   // read/write tabs (default: every *.md in dir)
//     "lanes": ["Now", "Next", "Later"], // ## headings that open lanes
//     "prefix": "TASK",                  // id prefix minted by New card
//     "port": 4780,
//     "deshout": true
//   }
import { createServer } from 'node:http'
import { readFile, writeFile, readdir, rename, unlink, stat, access } from 'node:fs/promises'
import { watch } from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STARTER_BACKLOG_MD,
  parseBacklog,
  moveItemBlock,
  insertNewCard,
  updateCardBlock,
  setCardStatus,
  toggleCardCheckbox,
  deleteCardBlock,
  exportBoard,
} from './lib/markdown.mjs'

export const DEFAULTS = {
  backlog: 'BACKLOG.md',
  docs: null,
  lanes: ['Now', 'Next', 'Later'],
  prefix: 'TASK',
  port: 4780,
  host: '127.0.0.1',
  deshout: true,
}

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_UNDO_STEPS = 30
const INDEX_URL = new URL('./index.html', import.meta.url)

export function parseCliArgs(argv) {
  const opts = {
    dir: null,
    port: null,
    host: null,
    backlog: null,
    init: false,
    open: false,
    exportFormat: null,
    bom: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === '--init') opts.init = true
    else if (a === '--open') opts.open = true
    else if (a === '--bom') opts.bom = true
    else if (a === '--port' || a === '-p') {
      const val = Number(argv[++i])
      if (!Number.isInteger(val) || val < 0 || val > 65535) throw new Error('Invalid --port value')
      opts.port = val
    } else if (a.startsWith('--port=')) {
      const val = Number(a.slice(7))
      if (!Number.isInteger(val) || val < 0 || val > 65535) throw new Error('Invalid --port value')
      opts.port = val
    } else if (a === '--host') {
      opts.host = argv[++i] || '127.0.0.1'
    } else if (a.startsWith('--host=')) {
      opts.host = a.slice(7) || '127.0.0.1'
    } else if (a === '--backlog' || a === '-b') {
      opts.backlog = argv[++i]
    } else if (a.startsWith('--backlog=')) {
      opts.backlog = a.slice(10)
    } else if (a === '--export') {
      opts.exportFormat = argv[++i] || 'md'
    } else if (a.startsWith('--export=')) {
      opts.exportFormat = a.slice(9) || 'md'
    } else if (!a.startsWith('-') && !opts.dir) {
      opts.dir = a
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  return opts
}

export function resolveSafePath(rootDir, relName) {
  if (typeof relName !== 'string' || !relName.trim()) throw new Error('invalid path')
  if (relName.includes('\0')) throw new Error('invalid path')
  const resolvedRoot = path.resolve(rootDir)
  const target = path.resolve(resolvedRoot, relName)
  const rel = path.relative(resolvedRoot, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path escapes root directory')
  }
  return target
}

export async function loadConfig(rootDir, overrides = {}) {
  let fileCfg = {}
  try {
    const raw = await readFile(path.join(rootDir, 'autobahn.config.json'), 'utf8')
    fileCfg = JSON.parse(raw.replace(/^\ufeff/, ''))
  } catch {
    /* no config file or unreadable — use defaults */
  }
  const merged = { ...DEFAULTS, ...fileCfg }
  if (overrides.backlog) merged.backlog = overrides.backlog
  if (overrides.port !== null && overrides.port !== undefined) merged.port = overrides.port
  if (overrides.host) merged.host = overrides.host
  if (!Array.isArray(merged.lanes) || merged.lanes.length === 0) merged.lanes = [...DEFAULTS.lanes]
  if (typeof merged.prefix !== 'string' || !merged.prefix.trim()) merged.prefix = DEFAULTS.prefix
  return merged
}

async function fileExists(p) {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath)
  const base = path.basename(filePath)
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`)
  await writeFile(tmpPath, content, 'utf8')
  try {
    await rename(tmpPath, filePath)
  } catch (err) {
    // Windows antivirus / indexer can briefly lock target on rename; fall back cleanly.
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EEXIST')) {
      await writeFile(filePath, content, 'utf8')
      await unlink(tmpPath).catch(() => {})
    } else {
      await unlink(tmpPath).catch(() => {})
      throw err
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        const err = new Error('request body too large')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        const err = new Error('invalid JSON body')
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

const send = (res, code, body, type = 'application/json; charset=utf-8', extraHeaders = {}) => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extraHeaders })
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body)
}

export async function createAutobahnServer({ dir = '.', configOverrides = {}, watchFiles = true } = {}) {
  const ROOT = path.resolve(dir)
  const config = await loadConfig(ROOT, configOverrides)
  let activeBacklog = config.backlog
  const LANES = config.lanes
  const undoStack = []
  let writeQueue = Promise.resolve()
  let suppressWatchUntil = 0
  let cachedHtml = null
  let cachedHtmlMtime = 0
  const sseClients = new Set()

  const getBacklogPath = () => resolveSafePath(ROOT, activeBacklog)

  function enqueueWrite(fn) {
    const run = writeQueue.then(fn, fn)
    writeQueue = run.catch(() => {})
    return run
  }

  function broadcastEvent(eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(msg)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  async function listMarkdownFiles() {
    const entries = await readdir(ROOT).catch(() => [])
    return entries.filter((f) => f.toLowerCase().endsWith('.md')).sort()
  }

  async function listDocs() {
    if (Array.isArray(config.docs)) {
      return config.docs.filter((f) => {
        try {
          resolveSafePath(ROOT, f)
          return f !== activeBacklog
        } catch {
          return false
        }
      })
    }
    const mdFiles = await listMarkdownFiles()
    return mdFiles.filter((f) => f !== activeBacklog).slice(0, 24)
  }

  async function listCandidateBoards() {
    const mdFiles = await listMarkdownFiles()
    const boards = new Set()
    if (await fileExists(getBacklogPath())) boards.add(activeBacklog)
    const laneRe = new RegExp(`^## (${LANES.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*$`, 'm')
    for (const f of mdFiles) {
      if (f === activeBacklog) {
        boards.add(f)
        continue
      }
      try {
        const text = await readFile(resolveSafePath(ROOT, f), 'utf8')
        if (laneRe.test(text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n'))) {
          boards.add(f)
        }
      } catch {
        /* ignore unreadable file */
      }
    }
    return Array.from(boards).sort()
  }

  const gitDirty = () =>
    new Promise((res) => {
      execFile('git', ['-C', ROOT, 'status', '--porcelain'], { timeout: 1500 }, (e, out) =>
        res(e ? '' : out.trim())
      )
    })

  async function getIndexHtml() {
    const htmlPath = fileURLToPath(INDEX_URL)
    const st = await stat(htmlPath)
    if (!cachedHtml || st.mtimeMs !== cachedHtmlMtime) {
      cachedHtml = await readFile(htmlPath, 'utf8')
      cachedHtmlMtime = st.mtimeMs
    }
    return cachedHtml
  }

  async function mutateBacklog(label, mutator) {
    return enqueueWrite(async () => {
      const backlogPath = getBacklogPath()
      const prev = await readFile(backlogPath, 'utf8')
      const result = mutator(prev)
      const next = typeof result === 'string' ? result : result.content
      if (next !== prev) {
        undoStack.push({ file: activeBacklog, content: prev, label })
        if (undoStack.length > MAX_UNDO_STEPS) undoStack.shift()
        suppressWatchUntil = Date.now() + 350
        await atomicWriteFile(backlogPath, next)
        broadcastEvent('board-changed', { file: activeBacklog, reason: label })
      }
      return result
    })
  }

  async function buildBoardPayload() {
    const backlogPath = getBacklogPath()
    const exists = await fileExists(backlogPath)
    const docs = await listDocs()
    const boards = await listCandidateBoards()
    if (!exists) {
      return {
        missing: true,
        items: [],
        pinned: [],
        docs,
        boards,
        lanes: LANES,
        backlog: activeBacklog,
        prefix: config.prefix,
        deshout: config.deshout !== false,
        root: path.basename(ROOT),
        dirty: await gitDirty(),
        canUndo: undoStack.length > 0,
        undoLabel: undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null,
      }
    }
    const md = await readFile(backlogPath, 'utf8')
    const parsed = parseBacklog(md, LANES)
    return {
      missing: false,
      ...parsed,
      docs,
      boards,
      lanes: LANES,
      backlog: activeBacklog,
      prefix: config.prefix,
      deshout: config.deshout !== false,
      root: path.basename(ROOT),
      dirty: await gitDirty(),
      canUndo: undoStack.length > 0,
      undoLabel: undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null,
    }
  }

  let watcher = null
  let watchDebounce = null
  if (watchFiles) {
    try {
      watcher = watch(ROOT, { persistent: false }, (_eventType, filename) => {
        if (!filename || Date.now() < suppressWatchUntil) return
        if (filename.toLowerCase().endsWith('.md')) {
          clearTimeout(watchDebounce)
          watchDebounce = setTimeout(() => {
            broadcastEvent('board-changed', { file: String(filename), reason: 'external' })
          }, 150)
        }
      })
    } catch {
      /* fs.watch unsupported on some virtual fs — safe to continue without watch */
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${config.host}:${config.port || 4780}`)

      if (url.pathname === '/' && req.method === 'GET') {
        return send(res, 200, await getIndexHtml(), 'text/html; charset=utf-8')
      }

      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        })
        res.write('retry: 3000\n\n')
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (url.pathname === '/api/board' && req.method === 'GET') {
        const requestedBoard = url.searchParams.get('board')
        if (requestedBoard) {
          resolveSafePath(ROOT, requestedBoard)
          if (await fileExists(resolveSafePath(ROOT, requestedBoard))) {
            activeBacklog = requestedBoard
          }
        }
        return send(res, 200, await buildBoardPayload())
      }

      if (url.pathname === '/api/init' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const targetName = typeof body.backlog === 'string' && body.backlog.trim() ? body.backlog.trim() : activeBacklog
        const targetPath = resolveSafePath(ROOT, targetName)
        if (await fileExists(targetPath)) {
          activeBacklog = targetName
          return send(res, 200, { ok: true, alreadyExists: true, backlog: activeBacklog })
        }
        await enqueueWrite(async () => {
          suppressWatchUntil = Date.now() + 350
          await atomicWriteFile(targetPath, STARTER_BACKLOG_MD)
          activeBacklog = targetName
          broadcastEvent('board-changed', { file: activeBacklog, reason: 'init' })
        })
        return send(res, 200, { ok: true, backlog: activeBacklog })
      }

      if (url.pathname === '/api/board/select' && req.method === 'POST') {
        const { backlog } = await readJsonBody(req)
        const targetPath = resolveSafePath(ROOT, backlog)
        if (!(await fileExists(targetPath))) return send(res, 404, { error: 'board file not found' })
        activeBacklog = backlog
        return send(res, 200, { ok: true, backlog: activeBacklog })
      }

      if (url.pathname === '/api/export' && req.method === 'GET') {
        const format = url.searchParams.get('format') || 'md'
        const bom = url.searchParams.get('bom') === '1'
        const payload = await buildBoardPayload()
        const out = exportBoard(payload, format, { bom })
        const mime =
          format === 'json'
            ? 'application/json; charset=utf-8'
            : format === 'csv'
              ? 'text/csv; charset=utf-8'
              : 'text/markdown; charset=utf-8'
        const ext = format === 'json' ? 'json' : format === 'csv' ? 'csv' : 'md'
        return send(res, 200, out, mime, {
          'Content-Disposition': `attachment; filename="${path.basename(activeBacklog, '.md')}-export.${ext}"`,
        })
      }

      if (url.pathname === '/api/undo' && req.method === 'POST') {
        if (undoStack.length === 0) return send(res, 400, { error: 'nothing to undo' })
        const result = await enqueueWrite(async () => {
          const snap = undoStack.pop()
          const targetPath = resolveSafePath(ROOT, snap.file)
          suppressWatchUntil = Date.now() + 350
          await atomicWriteFile(targetPath, snap.content)
          activeBacklog = snap.file
          broadcastEvent('board-changed', { file: snap.file, reason: `undo:${snap.label}` })
          return snap
        })
        return send(res, 200, { ok: true, undone: result.label, canUndo: undoStack.length > 0 })
      }

      if (url.pathname === '/api/doc' && req.method === 'GET') {
        const name = url.searchParams.get('name')
        const docs = await listDocs()
        if (!docs.includes(name) && name !== activeBacklog) return send(res, 400, { error: 'unknown doc' })
        const target = resolveSafePath(ROOT, name)
        return send(res, 200, await readFile(target, 'utf8'), 'text/plain; charset=utf-8')
      }

      if (url.pathname === '/api/doc' && req.method === 'POST') {
        const { name, content } = await readJsonBody(req)
        const docs = await listDocs()
        if (!docs.includes(name) && name !== activeBacklog) return send(res, 400, { error: 'unknown doc' })
        if (typeof content !== 'string') return send(res, 400, { error: 'content required' })
        const target = resolveSafePath(ROOT, name)
        await enqueueWrite(async () => {
          const prev = await readFile(target, 'utf8').catch(() => null)
          if (name === activeBacklog && prev !== null && prev !== content) {
            undoStack.push({ file: activeBacklog, content: prev, label: 'edit-backlog' })
            if (undoStack.length > MAX_UNDO_STEPS) undoStack.shift()
          }
          suppressWatchUntil = Date.now() + 350
          await atomicWriteFile(target, content)
          broadcastEvent('board-changed', { file: name, reason: 'doc-save' })
        })
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/doc/create' && req.method === 'POST') {
        const { name, content } = await readJsonBody(req)
        if (typeof name !== 'string' || !name.trim()) return send(res, 400, { error: 'filename required' })
        const cleanName = name.trim().endsWith('.md') ? name.trim() : `${name.trim()}.md`
        if (cleanName.includes('/') || cleanName.includes('\\')) {
          return send(res, 400, { error: 'filename must be in root folder' })
        }
        const target = resolveSafePath(ROOT, cleanName)
        if (await fileExists(target)) return send(res, 409, { error: 'file already exists' })
        await enqueueWrite(async () => {
          suppressWatchUntil = Date.now() + 350
          const initial = typeof content === 'string' ? content : `# ${cleanName.replace(/\.md$/i, '')}\n\n`
          await atomicWriteFile(target, initial)
          broadcastEvent('board-changed', { file: cleanName, reason: 'doc-create' })
        })
        return send(res, 200, { ok: true, name: cleanName })
      }

      if (url.pathname === '/api/card' && req.method === 'POST') {
        const { id, title, body } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        if (typeof body !== 'string') return send(res, 400, { error: 'body required' })
        await mutateBacklog(`edit ${id}`, (md) => updateCardBlock(md, id, { title, body }))
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/card/status' && req.method === 'POST') {
        const { id, status } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        if (typeof status !== 'string' || !status.trim()) return send(res, 400, { error: 'status required' })
        await mutateBacklog(`status ${id}`, (md) => setCardStatus(md, id, status))
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/card/check' && req.method === 'POST') {
        const { id, index } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        await mutateBacklog(`check ${id}#${index}`, (md) => toggleCardCheckbox(md, id, Number(index)))
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/card/delete' && req.method === 'POST') {
        const { id } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        await mutateBacklog(`delete ${id}`, (md) => deleteCardBlock(md, id))
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/card/duplicate' && req.method === 'POST') {
        const { id } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        const resCard = await mutateBacklog(`duplicate ${id}`, (md) => {
          const parsed = parseBacklog(md, LANES)
          const item = parsed.items.find((i) => i.id === id)
          if (!item) throw new Error('card not found')
          const targetLane = item.lane && LANES.includes(item.lane) ? item.lane : LANES[0]
          return insertNewCard(md, LANES, config.prefix, {
            title: `${item.title} (copy)`,
            lane: targetLane,
            body: item.body,
          })
        })
        return send(res, 200, { ok: true, id: resCard.id })
      }

      if (url.pathname === '/api/move' && req.method === 'POST') {
        const { id, toLane, beforeId } = await readJsonBody(req)
        if (typeof id !== 'string' || !id.trim()) return send(res, 400, { error: 'id required' })
        const today = new Date().toISOString().slice(0, 10)
        await mutateBacklog(`move ${id} → ${toLane}`, (md) => {
          const parsed = parseBacklog(md, LANES)
          const item = parsed.items.find((i) => i.id === id)
          if (!item) throw new Error('item not found')
          if (toLane === 'Shipped') {
            return setCardStatus(md, id, `done (${today})`)
          }
          let nextMd = md
          if (item.done) {
            nextMd = setCardStatus(nextMd, id, `open (reopened ${today})`)
          }
          return moveItemBlock(nextMd, LANES, { id, toLane, beforeId })
        })
        return send(res, 200, { ok: true })
      }

      if (url.pathname === '/api/new' && req.method === 'POST') {
        const { title, lane, status, size, priority, due, tags, body } = await readJsonBody(req)
        const targetLane = lane || LANES[1] || LANES[0]
        const resCard = await mutateBacklog(`new card in ${targetLane}`, (md) =>
          insertNewCard(md, LANES, config.prefix, { title, lane: targetLane, status, size, priority, due, tags, body })
        )
        return send(res, 200, { ok: true, id: resCard.id })
      }

      send(res, 404, { error: 'not found' })
    } catch (e) {
      const msg = String(e?.message || e)
      const status =
        e?.statusCode ||
        (/not found/i.test(msg) ? 404 : /bad lane|required|invalid|escapes|unsupported|nothing to undo/i.test(msg) ? 400 : 500)
      send(res, status, { error: msg })
    }
  })

  const closeAll = () =>
    new Promise((resolve) => {
      clearTimeout(watchDebounce)
      if (watcher) watcher.close()
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          /* ignore */
        }
      }
      sseClients.clear()
      server.close(() => resolve())
    })

  return { server, config, ROOT, closeAll }
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {})
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}

function printHelp() {
  console.log(`Autobahn — a kanban board that lives in your markdown.

Usage:
  node server.mjs [dir] [options]

Options:
  -p, --port <port>      Port to listen on (default: 4780 or autobahn.config.json)
      --host <addr>      Bind address (default: 127.0.0.1)
  -b, --backlog <file>   Markdown board file (default: BACKLOG.md)
      --init             Create a starter BACKLOG.md if missing
      --open             Open the board URL in your default browser
      --export <fmt>     Export board to stdout (md | json | csv) and exit
      --bom              Include UTF-8 BOM on CSV export (Excel-friendly)
  -h, --help             Show this help message
`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2))
  if (cli.help) {
    printHelp()
    process.exit(0)
  }

  const rootDir = path.resolve(cli.dir || '.')
  const configOverrides = {}
  if (cli.port !== null) configOverrides.port = cli.port
  if (cli.host) configOverrides.host = cli.host
  if (cli.backlog) configOverrides.backlog = cli.backlog

  const config = await loadConfig(rootDir, configOverrides)
  const backlogPath = resolveSafePath(rootDir, config.backlog)

  if (cli.init && !(await fileExists(backlogPath))) {
    await atomicWriteFile(backlogPath, STARTER_BACKLOG_MD)
    console.log(`Created starter board: ${backlogPath}`)
  }

  if (cli.exportFormat) {
    if (!(await fileExists(backlogPath))) {
      console.error(`Board file not found: ${backlogPath}`)
      process.exit(1)
    }
    const md = await readFile(backlogPath, 'utf8')
    const parsed = parseBacklog(md, config.lanes)
    process.stdout.write(
      exportBoard({ ...parsed, lanes: config.lanes, root: path.basename(rootDir) }, cli.exportFormat, { bom: cli.bom })
    )
    process.exit(0)
  }

  const { server, closeAll } = await createAutobahnServer({ dir: rootDir, configOverrides })
  server.listen(config.port, config.host, () => {
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : config.port
    const url = `http://${config.host}:${port}`
    console.log(`Autobahn → ${url}  (board: ${backlogPath})`)
    if (cli.open) openBrowser(url)
  })

  const shutdown = async () => {
    await closeAll()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
