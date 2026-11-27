/**
 * dsh-window-pin — host half.
 *
 * Toggles "always on top" for the DSH Desktop window. The Electron shell has no
 * window-chrome seat for this, so the toggle goes straight to Win32 through a
 * small PowerShell helper that keeps its P/Invoke table warm: the first call
 * pays the interpreter start-up, every later call answers in a few milliseconds.
 *
 * The Client half owns the button; both halves share one operation, exposed to
 * the browser as `/api/window-pin/*` and to the agent as the `window_pin` tool.
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const name = 'window-pin'
export const inject = ['webServer', 'tools']

const API_PREFIX = '/api/window-pin'
const SUPPORTED = process.platform === 'win32'
const HERE = dirname(fileURLToPath(import.meta.url))
const HELPER_PATH = join(HERE, 'helper.ps1')
const STATE_DIR = join(homedir(), '.dsh', 'window-pin')
const STATE_FILE = join(STATE_DIR, 'state.json')
const READY_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 8_000
const MAX_BODY_BYTES = 8 * 1024

/** Strip anything the ASCII helper channel cannot carry. */
function asciiOnly(value) {
  return String(value).replace(/[^\x20-\x7E]/g, '?').slice(0, 300)
}

/** One warm PowerShell child speaking a line protocol with `helper.ps1`. */
class PinHelper {
  constructor() {
    this.child = null
    this.buffer = ''
    this.pending = []
    this.readyPromise = null
    this.readyTimer = null
    this.readyResolve = null
    this.readyReject = null
    this.lastError = ''
  }

  isRunning() {
    return this.child !== null && this.child.exitCode === null
  }

  /** Start the helper when needed and resolve once it compiled its P/Invoke table. */
  async ensureReady() {
    if (!SUPPORTED) throw new Error('window-pin supports Windows only')
    if (!this.isRunning()) this.start()
    const ready = this.readyPromise
    if (ready) await ready
    if (!this.isRunning()) {
      throw new Error(this.lastError !== '' ? this.lastError : 'window-pin helper is not running')
    }
  }

  start() {
    this.buffer = ''
    this.lastError = ''
    const child = spawn(
      process.env.DSH_WINDOW_PIN_POWERSHELL || 'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PATH],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.child = child

    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
      this.readyTimer = setTimeout(() => {
        this.lastError = 'window-pin helper did not become ready'
        reject(new Error(this.lastError))
      }, READY_TIMEOUT_MS)
      if (typeof this.readyTimer.unref === 'function') this.readyTimer.unref()
    })
    // Nobody may await this yet; keep the rejection from becoming unhandled.
    this.readyPromise.catch(() => {})

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = asciiOnly(chunk).trim()
      if (text !== '') this.lastError = text
    })
    child.on('error', (error) => {
      this.lastError = asciiOnly((error && error.message) || 'helper spawn failed')
      this.teardown()
    })
    child.on('exit', () => this.teardown())
  }

  onData(chunk) {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      index = this.buffer.indexOf('\n')
      if (line !== '') this.onLine(line)
    }
  }

  onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message && message.ready === true) {
      if (this.readyTimer !== null) {
        clearTimeout(this.readyTimer)
        this.readyTimer = null
      }
      const resolve = this.readyResolve
      this.readyResolve = null
      this.readyReject = null
      if (typeof resolve === 'function') resolve()
      return
    }
    const waiter = this.pending.shift()
    if (waiter === undefined) return
    clearTimeout(waiter.timer)
    waiter.resolve(message)
  }

  teardown() {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
    const reject = this.readyReject
    this.readyResolve = null
    this.readyReject = null
    this.readyPromise = null
    if (typeof reject === 'function') reject(new Error(this.lastError || 'window-pin helper exited'))
    const waiting = this.pending
    this.pending = []
    for (const waiter of waiting) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(this.lastError || 'window-pin helper exited'))
    }
    const child = this.child
    this.child = null
    if (child !== null && child.exitCode === null) {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
    }
  }

  /** Send one command and resolve with the single JSON reply line. */
  async request(command) {
    await this.ensureReady()
    const child = this.child
    if (child === null || child.stdin === null) throw new Error('window-pin helper is not running')
    return await new Promise((resolve, reject) => {
      const waited = { resolve, reject, timer: null }
      waited.timer = setTimeout(() => {
        const index = this.pending.indexOf(waited)
        if (index >= 0) this.pending.splice(index, 1)
        reject(new Error('window-pin helper timed out'))
      }, CALL_TIMEOUT_MS)
      if (typeof waited.timer.unref === 'function') waited.timer.unref()
      this.pending.push(waited)
      try {
        child.stdin.write(command + '\n')
      } catch (error) {
        clearTimeout(waited.timer)
        const index = this.pending.indexOf(waited)
        if (index >= 0) this.pending.splice(index, 1)
        reject(error)
      }
    })
  }

  stop() {
    const child = this.child
    if (child === null) return
    try {
      child.stdin.write('quit\n')
      child.stdin.end()
    } catch {
      /* exiting anyway */
    }
    const timer = setTimeout(() => this.teardown(), 1500)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

async function readSaved() {
  try {
    const raw = await readFile(STATE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

async function writeSaved(topmost) {
  try {
    await mkdir(STATE_DIR, { recursive: true })
    await writeFile(STATE_FILE, JSON.stringify({ topmost, at: Date.now() }), 'utf8')
  } catch {
    /* the toggle itself already worked; a missing memory is not worth failing it */
  }
}

function sendJson(res, status, body) {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(typeof parsed === 'object' && parsed !== null ? parsed : {})
      } catch {
        reject(new Error('body is not JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** Build the browser-facing routes around one helper and one saved preference. */
function makeRoutes(helper) {
  const state = {
    restored: false,
  }

  async function warm() {
    await helper.ensureReady()
    const status = await helper.request('status')
    if (!state.restored) {
      state.restored = true
      const saved = await readSaved()
      if (saved !== null && saved.topmost === true && status.topmost !== true) {
        const applied = await helper.request('on')
        return { ok: applied.ok === true, topmost: applied.topmost === true, restored: true }
      }
    }
    return { ok: status.ok === true, topmost: status.topmost === true, restored: false }
  }

  async function apply(topmost) {
    const reply = await helper.request(topmost ? 'on' : 'off')
    const next = reply.topmost === true
    if (reply.ok === true) await writeSaved(next)
    return { ok: reply.ok === true, topmost: next }
  }

  const stateRoute = {
    kind: 'exact',
    path: `${API_PREFIX}/state`,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, supported: SUPPORTED, error: 'method-not-allowed' })
        return
      }
      if (!SUPPORTED) {
        sendJson(res, 200, { ok: false, supported: false, topmost: false, error: 'windows-only' })
        return
      }
      try {
        const result = await warm()
        sendJson(res, 200, { ok: true, supported: true, topmost: result.topmost, restored: result.restored })
      } catch (error) {
        sendJson(res, 503, { ok: false, supported: true, topmost: false, error: asciiOnly(error.message || error) })
      }
    },
  }

  const setRoute = {
    kind: 'exact',
    path: `${API_PREFIX}/set`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, supported: SUPPORTED, error: 'method-not-allowed' })
        return
      }
      if (!SUPPORTED) {
        sendJson(res, 200, { ok: false, supported: false, topmost: false, error: 'windows-only' })
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, supported: true, topmost: false, error: asciiOnly(error.message || error) })
        return
      }
      if (typeof body.on !== 'boolean') {
        sendJson(res, 400, { ok: false, supported: true, topmost: false, error: 'on must be a boolean' })
        return
      }
      try {
        const result = await apply(body.on)
        sendJson(res, 200, { ok: result.ok, supported: true, topmost: result.topmost })
      } catch (error) {
        sendJson(res, 503, { ok: false, supported: true, topmost: false, error: asciiOnly(error.message || error) })
      }
    },
  }

  const toggleRoute = {
    kind: 'exact',
    path: `${API_PREFIX}/toggle`,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, supported: SUPPORTED, error: 'method-not-allowed' })
        return
      }
      if (!SUPPORTED) {
        sendJson(res, 200, { ok: false, supported: false, topmost: false, error: 'windows-only' })
        return
      }
      try {
        const reply = await helper.request('toggle')
        const next = reply.topmost === true
        if (reply.ok === true) await writeSaved(next)
        sendJson(res, 200, { ok: reply.ok === true, supported: true, topmost: next })
      } catch (error) {
        sendJson(res, 503, { ok: false, supported: true, topmost: false, error: asciiOnly(error.message || error) })
      }
    },
  }

  return { routes: [stateRoute, setRoute, toggleRoute], warm, apply }
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

function makeTools(helper, operations) {
  return [
    {
      name: 'window_pin',
      description:
        'Keep the DSH Desktop window above every other window, or release it. ' +
        'Same switch as the pin button in the session header. Windows only.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'pin', 'unpin', 'toggle'],
            description: 'status reads the current state; pin keeps the window on top; unpin releases it; toggle flips it.',
          },
        },
        required: ['action'],
      },
      output: TEXT_OUTPUT,
      execute: async (args) => {
        const action = typeof args?.action === 'string' ? args.action : 'status'
        if (!SUPPORTED) return '窗口置顶只在 Windows 桌面版可用（当前平台不支持）。'
        if (action === 'status') {
          const result = await operations.warm()
          return result.topmost ? 'DSH 窗口当前已置顶。' : 'DSH 窗口当前没有置顶。'
        }
        const wantPinned = action === 'pin' ? true : action === 'unpin' ? false : null
        if (wantPinned === null) {
          const reply = await helper.request('toggle')
          return reply.topmost === true ? 'DSH 窗口已置顶。' : 'DSH 窗口已取消置顶。'
        }
        const result = await operations.apply(wantPinned)
        if (!result.ok) throw new Error('窗口置顶切换失败')
        return result.topmost ? 'DSH 窗口已置顶。' : 'DSH 窗口已取消置顶。'
      },
    },
  ]
}

export function apply(ctx) {
  const helper = new PinHelper()
  const operations = makeRoutes(helper)

  ctx.effect(() => {
    const disposers = operations.routes.map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'window-pin: routes')

  ctx.effect(() => {
    if (ctx.tools === undefined) return
    const disposers = makeTools(helper, operations).map((tool) => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'window-pin: tools')

  ctx.effect(() => () => helper.stop(), 'window-pin: helper')
}
