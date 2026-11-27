/**
 * dsh-doc-clipboard 的 Host 半边。
 *
 * 文档预览标签页把「当前文件绝对路径」交给工具栏插槽，但 Harness 对外的文件
 * 接口（workspaceFiles）只有读、没有任何写入口。所以这里注册一组本机路由，
 * 让 Client 半边的三个按钮能：
 *   1. 读系统剪贴板文本（页面侧读剪贴板在桌面端会被权限策略拒绝，作为兜底）；
 *   2. 用剪贴板文本整篇替换当前文件；
 *   3. 撤销上一次替换（只保留一步，与按钮语义一致）。
 *
 * 安全约束：
 *   - 只接受同源请求（Desktop 下是 dsh-app://app），并要求 JSON 请求体；
 *   - 写入只允许落在「包含该文件的已注册工作区」内，并沿用该会话的沙箱模式
 *     （会话是只读时照样拒绝写）；工作区之外一律拒绝；
 *   - 请求体与文本都有大小上限。
 */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

const run = promisify(execFile)

/**
 * 剪贴板子进程的环境。macOS 的 pbcopy/pbpaste 按进程 locale 编解码：由 App 启动
 * 的进程通常没有 LANG，此时非 ASCII 文本会被静默丢掉（写进去是空的、读出来是
 * 空串或乱码），所以这里显式指定 UTF-8 locale。
 */
const CLIPBOARD_ENV = process.platform === 'darwin'
  ? { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }
  : process.env

/** 需要的 Host 服务：Web 服务（注册路由）与文件系统（读写当前文件）。 */
export const inject = ['webServer', 'fs']

/** 路由前缀，与 client.js 中的 ROUTE 保持一致。 */
const PREFIX = '/dsh-doc-clipboard/v1'
/** 请求体上限。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024
/** 一次写入/读取的文本上限。 */
const MAX_TEXT_BYTES = 8 * 1024 * 1024
/** 剪贴板命令的读取上限。 */
const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024

/**
 * 单步撤销记录：每个文件只保留最近一次由本插件写入的内容。
 * 内存态，Harness 重启后清空（此时也没什么可撤销的了）。
 * @type {Map<string, { before: string | null, after: string, time: number }>}
 */
const lastWrite = new Map()

/** 带错误码的业务失败。 */
class RequestError extends Error {
  /**
   * @param {number} status - HTTP 状态码。
   * @param {string} code - 机器可读的错误码。
   * @param {string} message - 给用户看的说明。
   */
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * 写一份 JSON 响应。
 * @param {import('node:http').ServerResponse} res - 响应对象。
 * @param {number} status - HTTP 状态码。
 * @param {unknown} payload - 响应体。
 */
function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 读取并解析 JSON 请求体，超过上限直接拒绝。
 * @param {import('node:http').IncomingMessage} req - 请求对象。
 * @returns {Promise<Record<string, unknown>>} 解析后的对象。
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new RequestError(413, 'BODY_TOO_LARGE', '请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new RequestError(400, 'BAD_JSON', '请求体不是合法 JSON')
  }
}

/**
 * 判断请求是否来自同源页面。
 * @param {import('node:http').IncomingMessage} req - 请求对象。
 * @param {{ getOrigin(): string }} webServer - Web 服务，用于取本机源。
 * @returns {boolean} 是否放行。
 */
function originAllowed(req, webServer) {
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  let local = ''
  try {
    local = webServer.getOrigin()
  } catch {
    local = ''
  }
  return origin === local || origin === 'dsh-app://app'
}

/**
 * 收集已注册工作区根目录；注册表不可用时退回沙箱策略的兜底根。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @returns {string[]} 绝对路径列表。
 */
function workspaceRoots(ctx) {
  const roots = new Set()
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined) {
    try {
      for (const workspace of registry.list()) roots.add(path.resolve(workspace.path))
    } catch {
      // 注册表尚未就绪时不因此拒绝服务，仍可用沙箱根。
    }
  }
  if (roots.size === 0) {
    const policy = ctx.get('sandboxPolicy')
    if (policy !== undefined && typeof policy.workspaceRoot === 'string') roots.add(path.resolve(policy.workspaceRoot))
  }
  return [...roots]
}

/**
 * child 是否位于 parent 之内（parent 自身也算）。
 * @param {string} child - 绝对路径。
 * @param {string} parent - 绝对路径。
 * @returns {boolean} 是否包含。
 */
function within(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (rel.startsWith('..') === false && path.isAbsolute(rel) === false)
}

/**
 * 把请求里的路径解析成 FsTarget，并返回绝对路径。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {unknown} raw - 请求里的 path 字段。
 * @returns {Promise<{ target: { targetKey: string, displayPath: string }, absolutePath: string }>} 解析结果。
 */
async function resolveTarget(ctx, raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RequestError(400, 'NO_PATH', '缺少文件路径')
  }
  if (!path.isAbsolute(raw)) throw new RequestError(400, 'NOT_ABSOLUTE', '需要绝对路径')
  const target = await ctx.fs.resolve(raw)
  return { target, absolutePath: path.resolve(target.displayPath ?? raw) }
}

/**
 * 找到包含该文件的已注册工作区根；不在任何工作区内时拒绝读写。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {string} absolutePath - 目标文件绝对路径。
 * @returns {string} 该文件所属的工作区根。
 */
function workspaceRootOf(ctx, absolutePath) {
  const root = workspaceRoots(ctx).find((candidate) => within(absolutePath, candidate))
  if (root === undefined) {
    throw new RequestError(403, 'OUTSIDE_WORKSPACE', '这个文件不在已注册的工作区内')
  }
  return root
}

/**
 * 组装写入用的沙箱策略：模式沿用该会话（缺省 workspace-write），
 * 工作区根取包含该文件的工作区，避免会话与文件分属不同目录时被误拒。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {string} root - 文件所属工作区根。
 * @param {unknown} rawSessionId - 请求里的 sessionId。
 * @returns {{ mode: string, workspaceRoot: string, sessionId?: string }} 策略对象。
 */
function writePolicy(ctx, root, rawSessionId) {
  const sessionId = typeof rawSessionId === 'string' && rawSessionId !== '' ? rawSessionId : undefined
  let mode = 'workspace-write'
  const policyService = ctx.get('sandboxPolicy')
  const sessionStore = ctx.get('sessions')
  if (policyService !== undefined && sessionStore !== undefined && sessionId !== undefined) {
    try {
      const session = sessionStore.get(sessionId)
      if (session !== undefined) mode = policyService.resolve({ session }).mode
    } catch {
      // 解析失败退回部署默认的 workspace-write。
    }
  }
  if (mode === 'read-only') {
    throw new RequestError(403, 'READ_ONLY_SESSION', '当前会话是只读模式，不能写文件')
  }
  return sessionId === undefined ? { mode, workspaceRoot: root } : { mode, workspaceRoot: root, sessionId }
}

/**
 * 读取文件当前文本；文件不存在时返回 null。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {{ targetKey: string, displayPath: string }} target - 文件目标。
 * @returns {Promise<string | null>} 文本或 null。
 */
async function readCurrent(ctx, target) {
  const info = await ctx.fs.stat(target)
  if (info === undefined) return null
  if (info.type !== 'file') throw new RequestError(400, 'NOT_A_FILE', '目标不是普通文件')
  const text = await ctx.fs.readText(target)
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new RequestError(413, 'FILE_TOO_LARGE', '文件超过 8 MiB，暂不支持')
  }
  return text
}

/**
 * 把文件系统策略层的拒绝换成给用户看的话。
 * @param {unknown} error - 原始错误。
 * @returns {Error} 可回包的错误。
 */
function writeFailure(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/file access denied/i.test(message)) {
    return new RequestError(403, 'WRITE_DENIED', '写入被文件策略拒绝：当前会话可能是只读模式，或文件不属于该会话的工作区')
  }
  return error instanceof Error ? error : new Error(message)
}

/**
 * 用子进程把文本写进系统剪贴板。
 * @param {string} command - 可执行文件。
 * @param {string[]} args - 参数。
 * @param {string} text - 要写入的文本。
 * @returns {Promise<void>} 写入完成。
 */
function pipeToClipboard(command, args, text) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'], env: CLIPBOARD_ENV })
    let stderr = ''
    child.on('error', reject)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new RequestError(500, 'CLIPBOARD_WRITE_FAILED', stderr.trim() || `${command} 退出码 ${String(code)}`))
    })
    child.stdin.on('error', () => {
      // 命令提前退出时忽略 EPIPE，真正的失败由 close 报告。
    })
    child.stdin.end(text, 'utf8')
  })
}

/**
 * 读系统剪贴板文本。页面侧读取被权限拒绝时由按钮回退到这里。
 * @returns {Promise<string>} 剪贴板文本。
 */
async function readClipboard() {
  const options = { maxBuffer: MAX_CLIPBOARD_BYTES, encoding: 'utf8', env: CLIPBOARD_ENV }
  if (process.platform === 'darwin') {
    // 按字节读、自己按 UTF-8 解码，避免 pbpaste 受 locale 影响。
    const result = await run('pbpaste', [], { ...options, encoding: 'buffer' })
    return result.stdout.toString('utf8')
  }
  if (process.platform === 'win32') {
    return (await run('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard', '-Raw'], options)).stdout
  }
  const candidates = [
    ['wl-paste', ['-n']],
    ['xclip', ['-selection', 'clipboard', '-o']],
    ['xsel', ['--clipboard', '--output']],
  ]
  let lastError
  for (const [command, args] of candidates) {
    try {
      return (await run(command, args, options)).stdout
    } catch (error) {
      lastError = error
    }
  }
  throw new RequestError(501, 'CLIPBOARD_UNAVAILABLE', `读不到系统剪贴板：${lastError instanceof Error ? lastError.message : '缺少可用工具'}`)
}

/** 通过 JXA 读取 NSPasteboard 的 public.html；没有该类型时返回空串。 */
const JXA_READ_HTML = [
  "ObjC.import('AppKit');",
  "var d = $.NSPasteboard.generalPasteboard.dataForType('public.html');",
  "if (d.isNil()) ''",
  "else {",
  "  var s = $.NSString.alloc.initWithDataEncoding(d, $.NSUTF8StringEncoding);",
  "  s.isNil() ? '' : ObjC.unwrap(s)",
  "}",
].join("\n")

/**
 * 读剪贴板里的富文本 HTML。目前只有 macOS 支持；其它平台返回空串。
 * @returns {Promise<string>} HTML 源串，没有富文本时为空串。
 */
async function readClipboardHtml() {
  if (process.platform !== 'darwin') return ''
  try {
    const result = await run('osascript', ['-l', 'JavaScript', '-e', JXA_READ_HTML], {
      maxBuffer: MAX_CLIPBOARD_BYTES,
      encoding: 'utf8',
      env: CLIPBOARD_ENV,
    })
    return result.stdout.replace(/\r?\n$/, '')
  } catch {
    // osascript 不可用或被拒时当作没有富文本，由纯文本兜底。
    return ''
  }
}

/**
 * 写系统剪贴板文本（页面侧写入失败时的兜底）。
 * @param {string} text - 要写入的文本。
 * @returns {Promise<void>} 写入完成。
 */
async function writeClipboard(text) {
  if (process.platform === 'darwin') {
    await pipeToClipboard('pbcopy', [], text)
    return
  }
  if (process.platform === 'win32') {
    await pipeToClipboard('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value ([Console]::In.ReadToEnd())'], text)
    return
  }
  for (const [command, args] of [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]) {
    try {
      await pipeToClipboard(command, args, text)
      return
    } catch {
      // 换下一个工具。
    }
  }
  throw new RequestError(501, 'CLIPBOARD_UNAVAILABLE', '没有可用的系统剪贴板工具')
}

/**
 * 注册一条路由，统一处理请求体解析、同源检查与错误回包。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {string} name - 路由名。
 * @param {'GET' | 'POST'} method - 允许的方法。
 * @param {(body: Record<string, unknown>) => Promise<Record<string, unknown>>} operation - 业务处理。
 * @returns {() => void} 注销函数。
 */
function route(ctx, name, method, operation) {
  return ctx.webServer.register({
    kind: 'exact',
    path: `${PREFIX}/${name}`,
    handler: async (req, res) => {
      try {
        if (!originAllowed(req, ctx.webServer)) {
          sendJson(res, 403, { ok: false, code: 'BAD_ORIGIN', error: '只接受同源请求' })
          return
        }
        if (req.method !== method) {
          res.setHeader('allow', method)
          sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: `只支持 ${method}` })
          return
        }
        let body = {}
        if (method === 'POST') {
          const type = String(req.headers['content-type'] ?? '')
          if (!type.includes('application/json')) {
            sendJson(res, 415, { ok: false, code: 'BAD_CONTENT_TYPE', error: '需要 application/json 请求体' })
            return
          }
          body = await readJsonBody(req)
        }
        const payload = await operation(body)
        sendJson(res, 200, { ok: true, ...payload })
      } catch (error) {
        const status = error instanceof RequestError ? error.status : 500
        const code = error instanceof RequestError ? error.code : 'INTERNAL'
        const message = error instanceof Error ? error.message : String(error)
        sendJson(res, status, { ok: false, code, error: message })
      }
    },
  })
}

/**
 * 插件主体：登记六条路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 */
export function apply(ctx) {
  ctx.effect(() => {
    const disposers = [
      route(ctx, 'status', 'GET', async () => ({ version: '0.2.6' })),

      /** 读整个文件原文，供「复制到剪贴板」使用；同样只允许工作区内的文件。 */
      route(ctx, 'read', 'POST', async (body) => {
        const { target, absolutePath } = await resolveTarget(ctx, body.path)
        workspaceRootOf(ctx, absolutePath)
        const text = await readCurrent(ctx, target)
        if (text === null) throw new RequestError(404, 'NOT_FOUND', '文件不存在')
        return { path: absolutePath, text, bytes: Buffer.byteLength(text, 'utf8') }
      }),

      /** 用剪贴板文本整篇替换文件，并记下替换前内容供单步撤销。 */
      route(ctx, 'replace', 'POST', async (body) => {
        const { target, absolutePath } = await resolveTarget(ctx, body.path)
        if (typeof body.text !== 'string') throw new RequestError(400, 'NO_TEXT', '缺少要写入的文本')
        if (Buffer.byteLength(body.text, 'utf8') > MAX_TEXT_BYTES) {
          throw new RequestError(413, 'TEXT_TOO_LARGE', '文本超过 8 MiB，暂不支持')
        }
        const policy = writePolicy(ctx, workspaceRootOf(ctx, absolutePath), body.sessionId)
        const before = await readCurrent(ctx, target)
        try {
          await ctx.fs.writeText(target, body.text, undefined, undefined, policy)
        } catch (error) {
          throw writeFailure(error)
        }
        lastWrite.set(absolutePath, { before, after: body.text, time: Date.now() })
        return {
          path: absolutePath,
          bytes: Buffer.byteLength(body.text, 'utf8'),
          previousBytes: before === null ? 0 : Buffer.byteLength(before, 'utf8'),
        }
      }),

      /** 撤销上一次替换；只保留一步。 */
      route(ctx, 'undo', 'POST', async (body) => {
        const { target, absolutePath } = await resolveTarget(ctx, body.path)
        const entry = lastWrite.get(absolutePath)
        if (entry === undefined) return { empty: true }
        const policy = writePolicy(ctx, workspaceRootOf(ctx, absolutePath), body.sessionId)
        const current = await readCurrent(ctx, target)
        const changedSince = current !== entry.after
        try {
          if (entry.before === null) await ctx.fs.deleteFile(target, undefined, undefined, policy)
          else await ctx.fs.writeText(target, entry.before, undefined, undefined, policy)
        } catch (error) {
          throw writeFailure(error)
        }
        lastWrite.delete(absolutePath)
        return {
          restored: true,
          changedSince,
          bytes: entry.before === null ? 0 : Buffer.byteLength(entry.before, 'utf8'),
        }
      }),

      /** 读系统剪贴板：页面 API 被拒时的回退路径。 */
      route(ctx, 'clipboard', 'POST', async () => {
        const text = await readClipboard()
        if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
          throw new RequestError(413, 'CLIPBOARD_TOO_LARGE', '剪贴板内容超过 8 MiB，暂不支持')
        }
        const rich = await readClipboardHtml()
        const html = Buffer.byteLength(rich, 'utf8') > MAX_TEXT_BYTES ? '' : rich
        return { text, html }
      }),

      /** 写系统剪贴板：页面 API 不可用时的回退路径。 */
      route(ctx, 'copy', 'POST', async (body) => {
        const { target, absolutePath } = await resolveTarget(ctx, body.path)
        workspaceRootOf(ctx, absolutePath)
        const text = await readCurrent(ctx, target)
        if (text === null) throw new RequestError(404, 'NOT_FOUND', '文件不存在')
        await writeClipboard(text)
        return { bytes: Buffer.byteLength(text, 'utf8') }
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
      lastWrite.clear()
    }
  }, 'doc-clipboard: routes')
}
