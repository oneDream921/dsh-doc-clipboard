/**
 * dsh-doc-clipboard 的 Client 半边。
 *
 * 在文档预览标签页的工具栏（`sidebar.right.tab.document.actions`）里追加三个按钮：
 *   1. 粘贴进文件：读剪贴板文本，整篇替换当前文件；
 *   2. 复制原文：把当前文件磁盘上的原文写入剪贴板；
 *   3. 撤销：把该文件还原成上一次替换前的内容（只保留一步）。
 *
 * 这里不直接碰文件系统：所有读写都走 Host 半边的本机路由，因为 Harness 的
 * 文件 Remote 只有读、没有写。剪贴板优先用页面 API（dsh web 场景），
 * 被权限拒绝时回退到 Host 的系统剪贴板命令（Desktop 场景）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-doc-clipboard',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 文案命名空间，与 locale 注册保持一致。 */
    const NS = 'docClipboard'
    /** 路由基地址，与 index.js 的 PREFIX 保持一致。 */
    const ROUTE = 'dsh-doc-clipboard/v1/'
    /** 提示条保留时长。 */
    const NOTE_MS = 4000

    /** 明确是二进制/富文档的后缀：这些文件不给这三个按钮。 */
    const BINARY_SUFFIXES = [
      '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif',
      '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
      '.zip', '.gz', '.tar', '.7z', '.rar', '.dmg', '.pkg', '.exe', '.app',
      '.mp3', '.wav', '.flac', '.mp4', '.mov', '.webm', '.woff', '.woff2', '.ttf', '.otf', '.wasm',
    ]

    const zh = {
      paste: '用剪贴板替换整篇',
      pasteHint: '读剪贴板全文，替换当前文件的全部内容（可用右侧按钮撤销一步）',
      copy: '复制原文到剪贴板',
      copyHint: '把当前文件磁盘上的原文写入剪贴板',
      undo: '撤销上一次替换',
      undoHint: '把文件还原成上一次替换之前的内容（只保留一步）',
      replacing: '正在替换…',
      copying: '正在复制…',
      undoing: '正在撤销…',
      replaced: '已替换整篇（{n} 字符）',
      copied: '已复制原文（{n} 字符）',
      undone: '已撤销上一次替换',
      undoneChanged: '已撤销；文件在替换后被改过，以撤销结果为准',
      nothingToUndo: '没有可撤销的替换',
      emptyClipboard: '剪贴板是空的',
      emptyFile: '文件是空的，没有可复制的原文',
      confirmTitle: '用剪贴板替换整篇？',
      confirmBody: '将用剪贴板内容覆盖「{name}」的全部 {n} 个字符，替换后可以撤销一步。',
      cancel: '取消',
      confirmReplace: '替换',
      sourceHtml: '来源：剪贴板富文本，已转换为 Markdown',
      sourceText: '来源：剪贴板纯文本',
    }

    const en = {
      paste: 'Replace file with clipboard',
      pasteHint: 'Read the whole clipboard text and replace this file (one-step undo available)',
      copy: 'Copy file text to clipboard',
      copyHint: 'Copy this file’s text from disk to the clipboard',
      undo: 'Undo last replace',
      undoHint: 'Restore the content from before the last replace (single step)',
      replacing: 'Replacing…',
      copying: 'Copying…',
      undoing: 'Restoring…',
      replaced: 'Replaced ({n} characters)',
      copied: 'Copied ({n} characters)',
      undone: 'Restored the previous content',
      undoneChanged: 'Restored; the file changed afterwards, so this value wins',
      nothingToUndo: 'Nothing to undo',
      emptyClipboard: 'The clipboard is empty',
      emptyFile: 'The file is empty, nothing to copy',
      confirmTitle: 'Replace the whole file?',
      confirmBody: 'The clipboard text overwrites all {n} characters of “{name}”. One undo step is kept.',
      cancel: 'Cancel',
      confirmReplace: 'Replace',
      sourceHtml: 'Source: rich-text HTML, converted to Markdown',
      sourceText: 'Source: plain text',
    }

    /**
     * 调一条 Host 路由；失败时抛出带用户可读文案的错误。
     * @param {string} name - 路由名。
     * @param {unknown} [body] - JSON 请求体；缺省为 GET。
     * @returns {Promise<Record<string, any>>} 响应体。
     */
    async function call(name, body) {
      const url = new URL(ROUTE + name, document.baseURI).pathname
      const init = body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
      let response
      try {
        response = await fetch(url, init)
      } catch (error) {
        throw new Error(`连不上本机服务：${error instanceof Error ? error.message : String(error)}`)
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (data === null) throw new Error(`服务返回了无法解析的响应（HTTP ${String(response.status)}）`)
      if (data.ok !== true) throw new Error(typeof data.error === 'string' ? data.error : `请求失败（HTTP ${String(response.status)}）`)
      return data
    }

    /**
     * 读剪贴板：先试页面 API，被拒时回退到 Host 的系统剪贴板。
     * @returns {Promise<string>} 剪贴板文本。
     */
    async function readClipboard() {
      const api = typeof navigator === 'object' && navigator !== null ? navigator.clipboard : undefined
      // 页面能读到 HTML 时直接用（dsh web + 已授权）；桌面端会拒绝，走 Host。
      if (api !== undefined && typeof api.read === 'function') {
        try {
          const items = await api.read()
          let text = ''
          let html = ''
          for (const item of items) {
            if (item.types.includes('text/html')) html = await (await item.getType('text/html')).text()
            else if (item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text()
          }
          if (html !== '' || text !== '') return { text, html }
        } catch {
          // 权限被拒或无 read()，继续走 Host。
        }
      }
      if (api !== undefined && typeof api.readText === 'function') {
        try {
          const text = await api.readText()
          if (typeof text === 'string' && text !== '') return { text, html: '' }
        } catch {
          // 同上。
        }
      }
      const data = await call('clipboard', {})
      return {
        text: typeof data.text === 'string' ? data.text : '',
        html: typeof data.html === 'string' ? data.html : '',
      }
    }

    /**
     * 写剪贴板：先试页面 API，失败时回退到 Host 的系统剪贴板。
     * @param {string} text - 要写入的文本。
     * @param {string} path - 当前文件路径，Host 兜底时使用。
     * @returns {Promise<void>} 写入完成。
     */
    async function writeClipboard(text, path) {
      const api = typeof navigator === 'object' && navigator !== null ? navigator.clipboard : undefined
      if (api !== undefined && typeof api.writeText === 'function') {
        try {
          await api.writeText(text)
          return
        } catch {
          // 交给 Host 兜底。
        }
      }
      await call('copy', { path })
    }

    /** 只有这些后缀才把富文本转成 Markdown；其它文本文件保留纯文本，避免破坏代码。 */
    const MARKDOWN_SUFFIXES = ['.md', '.markdown']
    /** 没有任何可见内容的元素。 */
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'TITLE', 'HEAD'])
    /** 只产生行内文本的元素。 */
    const INLINE_TAGS = new Set([
      'B', 'STRONG', 'I', 'EM', 'CODE', 'A', 'IMG', 'SPAN', 'BR', 'SUB', 'SUP',
      'U', 'S', 'DEL', 'STRIKE', 'SMALL', 'MARK', 'ABBR', 'FONT', 'Q', 'CITE', 'TIME', 'LABEL',
    ])

    /**
     * 目标文件是否是 Markdown（决定要不要做富文本转换）。
     * @param {string} target - 绝对路径。
     * @returns {boolean} 是否 Markdown。
     */
    function isMarkdownPath(target) {
      const lower = String(target).toLowerCase()
      return MARKDOWN_SUFFIXES.some((suffix) => lower.endsWith(suffix))
    }

    /**
     * 折叠空白：行内多空格合一，行首行尾空格去掉，连续空行压成一段。
     * @param {string} text - 原始文本。
     * @returns {string} 规整后的文本。
     */
    function tidy(text) {
      return String(text)
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    /**
     * 一个节点内的行内 Markdown。
     * @param {Node} node - DOM 节点。
     * @returns {string} 行内文本。
     */
    function inlineOf(node) {
      if (node === null || node === undefined) return ''
      if (node.nodeType === 3) {
        return String(node.nodeValue ?? '').replace(/[\t\r\n]+/g, ' ').replace(/\u00a0/g, ' ')
      }
      if (node.nodeType !== 1) return ''
      const tag = String(node.tagName ?? '').toUpperCase()
      if (SKIP_TAGS.has(tag)) return ''
      const children = () => Array.from(node.childNodes ?? []).map(inlineOf).join('')
      switch (tag) {
        case 'BR':
          return '\n'
        case 'STRONG':
        case 'B': {
          const inner = tidy(children())
          return inner === '' ? '' : `**${inner}**`
        }
        case 'EM':
        case 'I': {
          const inner = tidy(children())
          return inner === '' ? '' : `*${inner}*`
        }
        case 'DEL':
        case 'S':
        case 'STRIKE': {
          const inner = tidy(children())
          return inner === '' ? '' : `~~${inner}~~`
        }
        case 'CODE': {
          const raw = String(node.textContent ?? '')
          if (raw === '') return ''
          if (!raw.includes('`')) return `\`${raw}\``
          return '`` ' + raw + ' ``'
        }
        case 'A': {
          const inner = tidy(children())
          const href = String(node.getAttribute?.('href') ?? '')
          return inner === '' ? '' : `[${inner}](${href})`
        }
        case 'IMG': {
          const src = String(node.getAttribute?.('src') ?? '')
          if (src === '') return ''
          return `![${String(node.getAttribute?.('alt') ?? '')}](${src})`
        }
        case 'SPAN': {
          const inner = children()
          const bold = /font-weight:\s*(bold|[6-9]00)/i.test(String(node.getAttribute?.('style') ?? ''))
          const trimmed = tidy(inner)
          return bold && trimmed !== '' ? `**${trimmed}**` : inner
        }
        default:
          return children()
      }
    }

    /**
     * 一组块级节点的 Markdown 片段。
     * @param {Node} parent - 容器节点。
     * @param {number} depth - 嵌套深度，列表缩进用。
     * @returns {string[]} 每个块一段。
     */
    function blocksOf(parent, depth) {
      const out = []
      let buffer = ''
      const flush = () => {
        const text = tidy(buffer)
        if (text !== '') out.push(text)
        buffer = ''
      }
      for (const node of Array.from(parent.childNodes ?? [])) {
        if (node.nodeType === 3) {
          buffer += String(node.nodeValue ?? '').replace(/[\t\r\n]+/g, ' ').replace(/\u00a0/g, ' ')
          continue
        }
        if (node.nodeType !== 1) continue
        const tag = String(node.tagName ?? '').toUpperCase()
        if (SKIP_TAGS.has(tag)) continue
        if (INLINE_TAGS.has(tag)) {
          buffer += inlineOf(node)
          continue
        }
        flush()
        const block = blockOf(node, depth, tag)
        if (block !== '') out.push(block)
      }
      flush()
      return out
    }

    /**
     * 单个块级节点的 Markdown。
     * @param {Node} node - 块级节点。
     * @param {number} depth - 嵌套深度。
     * @param {string} tag - 已归一化的标签名。
     * @returns {string} 该块的 Markdown；空块返回空串。
     */
    function blockOf(node, depth, tag) {
      const heading = /^H([1-6])$/.exec(tag)
      if (heading !== null) {
        const text = tidy(Array.from(node.childNodes ?? []).map(inlineOf).join(''))
        return text === '' ? '' : `${'#'.repeat(Number(heading[1]))} ${text}`
      }
      switch (tag) {
        case 'P': {
          const text = tidy(Array.from(node.childNodes ?? []).map(inlineOf).join(''))
          return text
        }
        case 'UL':
          return listOf(node, depth, false)
        case 'OL':
          return listOf(node, depth, true)
        case 'BLOCKQUOTE': {
          const inner = blocksOf(node, depth).join('\n\n')
          if (inner === '') return ''
          return inner.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n')
        }
        case 'PRE':
          return fenceOf(node)
        case 'HR':
          return '---'
        case 'TABLE':
          return tableOf(node)
        case 'IMG':
          return inlineOf(node)
        default:
          return blocksOf(node, depth).join('\n\n')
      }
    }

    /**
     * 列表（含嵌套）的 Markdown。
     * @param {Node} node - UL/OL 节点。
     * @param {number} depth - 嵌套深度。
     * @param {boolean} ordered - 是否有序列表。
     * @returns {string} 列表 Markdown。
     */
    function listOf(node, depth, ordered) {
      const items = []
      let index = ordered ? Number(node.getAttribute?.('start') ?? 1) || 1 : 1
      for (const child of Array.from(node.children ?? [])) {
        if (String(child.tagName ?? '').toUpperCase() !== 'LI') continue
        const marker = ordered ? `${index}. ` : '- '
        index += 1
        const parts = []
        const nested = []
        let buffer = ''
        const flush = () => {
          const text = tidy(buffer)
          if (text !== '') parts.push(text)
          buffer = ''
        }
        for (const inner of Array.from(child.childNodes ?? [])) {
          if (inner.nodeType === 1) {
            const innerTag = String(inner.tagName ?? '').toUpperCase()
            if (innerTag === 'UL' || innerTag === 'OL') {
              flush()
              const block = listOf(inner, depth + 1, innerTag === 'OL')
              if (block !== '') nested.push(block)
              continue
            }
            if (INLINE_TAGS.has(innerTag)) {
              buffer += inlineOf(inner)
              continue
            }
            flush()
            const block = blockOf(inner, depth + 1, innerTag)
            if (block !== '') parts.push(block)
            continue
          }
          buffer += String(inner.nodeValue ?? '').replace(/[\t\r\n]+/g, ' ').replace(/\u00a0/g, ' ')
        }
        flush()
        const first = parts.shift() ?? ''
        const lines = [`${marker}${first}`]
        for (const more of parts) {
          for (const line of more.split('\n')) lines.push(' '.repeat(marker.length) + line)
        }
        for (const block of nested) {
          for (const line of block.split('\n')) lines.push(' '.repeat(marker.length) + line)
        }
        items.push(lines.join('\n'))
      }
      return items.join('\n')
    }

    /**
     * 代码块：识别 ``` 围栏与 language- 语言标记。
     * @param {Node} node - PRE 节点。
     * @returns {string} 围栏代码块。
     */
    function fenceOf(node) {
      const code = node.querySelector?.('code') ?? null
      const raw = String(code !== null ? code.textContent : node.textContent ?? '')
      const className = String((code !== null ? code.className : '') || node.className || '')
      const language = (className.match(/language-([\w#+.-]+)/) ?? [])[1] ?? ''
      const body = raw.replace(/^\n+/, '').replace(/\s+$/, '')
      if (body === '') return ''
      const fence = body.includes('```') ? '````' : '```'
      return `${fence}${language}\n${body}\n${fence}`
    }

    /**
     * 表格：转成 GFM 表格；没有表头时把首行当表头（Markdown 语法要求）。
     * @param {Node} node - TABLE 节点。
     * @returns {string} 表格 Markdown。
     */
    function tableOf(node) {
      const rows = []
      for (const row of Array.from(node.querySelectorAll?.('tr') ?? [])) {
        const cells = []
        for (const cell of Array.from(row.children ?? [])) {
          const cellTag = String(cell.tagName ?? '').toUpperCase()
          if (cellTag !== 'TH' && cellTag !== 'TD') continue
          const text = tidy(Array.from(cell.childNodes ?? []).map(inlineOf).join('')).replace(/\|/g, '\\|')
          cells.push(text === '' ? ' ' : text)
        }
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length === 0) return ''
      const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
      const pad = (row) => Array.from({ length: width }, (_, position) => row[position] ?? ' ')
      const head = pad(rows[0])
      const lines = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`]
      for (const row of rows.slice(1)) lines.push(`| ${pad(row).join(' | ')} |`)
      return lines.join('\n')
    }

    /**
     * 把剪贴板里的富文本 HTML 转成 Markdown（类似 Typora 的粘贴）。
     * 未知标签递归取内容，保证不会整段丢失。
     * @param {string} html - 剪贴板 HTML。
     * @returns {string} Markdown；为空或解析失败时返回空串。
     */
    function htmlToMarkdown(html) {
      let body
      try {
        body = new DOMParser().parseFromString(html, 'text/html').body
      } catch {
        return ''
      }
      if (body === null || body === undefined) return ''
      const text = blocksOf(body, 0).join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
      return text === '' ? '' : `${text}\n`
    }

    /** 复制到剪贴板 / 撤销 / 粘贴 三个图标，统一 15×15 线稿风格。 */
    const icons = {
      paste: h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 2.5, width: 6.5, height: 9, rx: 1.4 }),
        h('path', { d: 'M11.8 5.2v4.1' }),
        h('path', { d: 'M10.2 7.9l1.6 1.6 1.6-1.6' }),
        h('path', { d: 'M11.8 13.6v-2.4' })),
      copy: h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 2.2, y: 2.2, width: 8, height: 8, rx: 1.4 }),
        h('path', { d: 'M5.8 13.8h6.6a1.4 1.4 0 0 0 1.4-1.4V5.8' })),
      undo: h('svg', { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4.2 6.4H9a3.4 3.4 0 0 1 0 6.8H6.2' }),
        h('path', { d: 'M6.4 3.8L3.6 6.4l2.8 2.6' })),
    }

    /** 组件级样式：跟随宿主主题 token，卸载即移除。 */
    const styles = `
/* 零宽锚点：在工具栏里不占任何横向空间，原生控件的位置与间距保持原样。 */
.dshdc-anchor { position: relative; flex: none; width: 0; height: 0; margin: 0 -4px; }
/* 浮动条：从锚点向右下落到文章右上角，宽度向左生长。 */
.dshdc-tools {
  position: absolute; top: 0; right: 0; z-index: 2;
  transform: translateY(34px);
  display: inline-flex; align-items: center; gap: 2px;
  padding: 1px 2px; white-space: nowrap;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
}
.dshdc-btn {
  display: inline-flex; flex: none; align-items: center; justify-content: center;
  width: 28px; height: 28px; padding: 6px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1; background: transparent; border: none;
  border-radius: var(--dsw-alias-radius-sm, 4px); cursor: pointer;
}
.dshdc-btn svg { width: 15px; height: 15px; }
.dshdc-btn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
}
.dshdc-btn:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.22)); }
.dshdc-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dshdc-btn:disabled { cursor: progress; opacity: 0.45; }
.dshdc-note {
  max-width: 220px; margin-right: 6px; overflow: hidden;
  color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; text-overflow: ellipsis;
}
.dshdc-note[data-kind='ok'] { color: var(--dsw-alias-state-success-primary); }
.dshdc-note[data-kind='error'] { color: var(--dsw-alias-state-error-primary); }
.dshdc-scrim {
  position: fixed; inset: 0; z-index: 60;
  display: flex; align-items: center; justify-content: center;
  background: color-mix(in oklab, var(--dsw-alias-bg-base) 55%, transparent);
  pointer-events: auto;
}
.dshdc-dialog {
  width: min(420px, calc(100vw - 48px)); padding: 18px 18px 14px;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  box-shadow: 0 12px 32px color-mix(in oklab, var(--dsw-alias-label-primary) 18%, transparent);
}
.dshdc-dialog-title { margin: 0 0 8px; color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 600; }
.dshdc-dialog-body { margin: 0 0 16px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.dshdc-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.dshdc-action {
  padding: 5px 12px; color: var(--dsw-alias-label-secondary); font-size: 12px;
  background: transparent; border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 6px; cursor: pointer;
}
.dshdc-action:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14)); }
.dshdc-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dshdc-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dshdc-dialog-source { margin: -10px 0 16px; color: var(--dsw-alias-label-secondary); font-size: 11px; opacity: 0.75; }
`

    /**
     * 确认框的跨组件状态：工具栏按钮负责打开，frame 级浮层负责渲染。
     * 浮层注册在 shell.overlay —— 所有列之上、本身点击穿透的那一层，
     * 所以弹窗不会再被右侧面板或滚动容器压住、裁掉。
     */
    const confirmStore = {
      state: null,
      listeners: new Set(),
      emit() {
        for (const listener of this.listeners) listener()
      },
      get() {
        return this.state
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      },
      open(next) {
        this.state = next
        this.emit()
      },
      close() {
        this.state = null
        this.emit()
      },
    }

    /**
     * 整篇覆盖前的确认框：Escape 或点遮罩取消，Tab 在两个按钮间循环。
     * @param {object} props - 文案、文件名、字符数与两个回调。
     * @returns {import('react').ReactElement} 对话框。
     */
    function ReplaceConfirm({ t, fileName, chars, source, onCancel, onConfirm }) {
      const cancelRef = React.useRef(null)
      const confirmRef = React.useRef(null)
      const cancel = React.useRef(onCancel)
      cancel.current = onCancel
      React.useEffect(() => {
        if (cancelRef.current !== null) cancelRef.current.focus()
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            cancel.current()
            return
          }
          if (event.key === 'Tab' && cancelRef.current !== null && confirmRef.current !== null) {
            event.preventDefault()
            const next = document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current
            next.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => { document.removeEventListener('keydown', onKeyDown, true) }
      }, [])
      return h('div', {
        className: 'dshdc-scrim',
        'data-dshdc-scrim': 'true',
        onMouseDown: (event) => { if (event.target === event.currentTarget) cancel.current() },
      },
      h('div', { className: 'dshdc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dshdc-confirm-title' },
        h('p', { className: 'dshdc-dialog-title', id: 'dshdc-confirm-title' }, t('confirmTitle')),
        h('p', { className: 'dshdc-dialog-body' }, t('confirmBody', { name: fileName, n: chars })),
        h('p', { className: 'dshdc-dialog-source' }, t(source === 'html' ? 'sourceHtml' : 'sourceText')),
        h('div', { className: 'dshdc-dialog-actions' },
          h('button', { type: 'button', className: 'dshdc-action', ref: cancelRef, 'data-dshdc-action': 'cancel', onClick: () => { cancel.current() } }, t('cancel')),
          h('button', { type: 'button', className: 'dshdc-action dshdc-danger', ref: confirmRef, 'data-dshdc-action': 'confirm', onClick: onConfirm }, t('confirmReplace')))))
    }

    /**
     * 三个按钮的本体。
     * @param {object} props - 插槽属性（标准 props + owner props）。
     * @param {string} props.absolutePath - 当前预览文件的绝对路径。
     * @param {(key: string, params?: Record<string, unknown>) => string} translate - 当前区域语言的翻译函数。
     * @param {{ subscribe(fn: () => void): () => void, getSnapshot(): { active: string } }} locale - 语言服务。
     * @returns {import('react').ReactElement} 工具栏内容。
     */
    function Tools({ absolutePath, sessionId, translate, locale }) {
      // 语言切换后重绘；bind 出来的 translate 每次调用都读当前语言。
      React.useSyncExternalStore(
        (subscribe) => locale.subscribe(subscribe),
        () => locale.getSnapshot().active,
        () => locale.getSnapshot().active,
      )
      const t = translate
      const [busy, setBusy] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [offset, setOffset] = React.useState(0)
      const anchorRef = React.useRef(null)
      const timer = React.useRef(0)

      React.useEffect(() => () => clearTimeout(timer.current), [])

      // 跟随正文列右边缘：右侧文件栏展开时正文变窄，浮动条随之左移（自适应）。
      React.useEffect(() => {
        const anchor = anchorRef.current
        if (anchor === null) return undefined
        const previewRoot = anchor.closest("[data-textpreview-url]") ?? anchor.closest("[data-textpreview-state]") ?? anchor.parentElement?.parentElement ?? null
        const content = previewRoot?.querySelector?.("[data-textpreview-content]") ?? null
        const measure = () => {
          const body = content?.firstElementChild ?? null
          if (body === null) {
            setOffset((previous) => (previous === 0 ? previous : 0))
            return
          }
          // 正文元素可能被预览重新挂载，换人时重新挂观察。
          if (observer !== null && body !== observedBody) {
            observedBody = body
            observer.observe(body)
          }
          const anchorRect = anchor.getBoundingClientRect()
          const bodyRect = body.getBoundingClientRect()
          // 让开正文的竖向滚动条，再留 8px 余量，避免压住滚动条。
          const scrollbar = Math.max(0, (body.offsetWidth ?? 0) - (body.clientWidth ?? 0))
          const next = Math.max(0, Math.round(anchorRect.right - bodyRect.right) + scrollbar + 8)
          setOffset((previous) => (previous === next ? previous : next))
        }
        let observedBody = null
        let observer = null
        const observeBody = () => {
          if (observer === null || content === null) return
          const body = content.firstElementChild ?? null
          if (body === null || body === observedBody) return
          observedBody = body
          observer.observe(body)
        }
        observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => { observeBody(); measure() }) : null
        // 关键：文件栏展开只让正文变窄、外层 row 不变宽，所以必须观察正文元素本身。
        if (observer !== null && content !== null) observer.observe(content)
        observeBody()
        measure()
        window.addEventListener("resize", measure)
        return () => {
          if (observer !== null) observer.disconnect()
          window.removeEventListener("resize", measure)
        }
      }, [])

      const announce = (kind, text) => {
        setNote({ kind, text })
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setNote(null), NOTE_MS)
      }

      const guard = async (name, work) => {
        if (busy !== null) return
        setBusy(name)
        try {
          await work()
        } catch (error) {
          announce('error', error instanceof Error ? error.message : String(error))
        } finally {
          setBusy(null)
        }
      }

      const paste = () => guard('paste', async () => {
        const clip = await readClipboard()
        // 像 Typora 一样：Markdown 文件优先吃富文本 HTML，转成 Markdown 再写入。
        let markdown = ''
        if (clip.html !== '' && isMarkdownPath(absolutePath)) {
          try {
            markdown = htmlToMarkdown(clip.html)
          } catch {
            markdown = ''
          }
        }
        const text = markdown !== '' ? markdown : clip.text
        if (text.length === 0) {
          announce('error', t('emptyClipboard'))
          return
        }
        // 整篇覆盖是破坏性操作，先弹确认框；确认后才真正写入。
        confirmStore.open({
          fileName: absolutePath.split(/[\\/]/).pop() ?? absolutePath,
          chars: text.length,
          source: markdown !== '' ? 'html' : 'text',
          onCancel: () => { confirmStore.close() },
          onConfirm: () => { confirmStore.close(); commitReplace(text) },
        })
      })

      const commitReplace = (text) => {
        void guard('paste', async () => {
          const result = await call('replace', { path: absolutePath, text, sessionId })
          announce('ok', t('replaced', { n: result.bytes ?? text.length }))
        })
      }

      const copy = () => guard('copy', async () => {
        const result = await call('read', { path: absolutePath })
        const text = typeof result.text === 'string' ? result.text : ''
        if (text.length === 0) {
          announce('error', t('emptyFile'))
          return
        }
        await writeClipboard(text, absolutePath)
        announce('ok', t('copied', { n: result.bytes ?? text.length }))
      })

      const undo = () => guard('undo', async () => {
        const result = await call('undo', { path: absolutePath, sessionId })
        if (result.empty === true) {
          announce('error', t('nothingToUndo'))
          return
        }
        announce('ok', result.changedSince === true ? t('undoneChanged') : t('undone'))
      })

      if (typeof absolutePath !== 'string' || absolutePath === '') return null
      const lower = absolutePath.toLowerCase()
      if (BINARY_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return null

      const button = (name, label, hint, onClick, icon) => h('button', {
        type: 'button',
        className: 'dshdc-btn',
        title: hint,
        'aria-label': label,
        'aria-busy': busy === name,
        disabled: busy !== null,
        'data-dshdc': name,
        onClick,
      }, icon)

      return h(React.Fragment, null,
        h('style', { key: 'style' }, styles),
        h('span', { className: 'dshdc-anchor', 'data-dshdc-anchor': 'true', ref: anchorRef },
          h('span', { className: 'dshdc-tools', 'data-dshdc-tools': 'true', style: { right: offset } },
            note !== null && h('span', { className: 'dshdc-note', 'data-kind': note.kind, role: 'status', 'aria-live': 'polite' }, note.text),
            button('copy', t('copy'), t('copyHint'), () => { void copy() }, icons.copy),
            button('paste', t('paste'), t('pasteHint'), () => { void paste() }, icons.paste),
            button('undo', t('undo'), t('undoHint'), () => { void undo() }, icons.undo))),
)))
    }

    return {
      /** 需要的客户端服务：插槽，以及语言与语言注册。 */
      inject: ['slots', 'locale'],
      /**
       * 注册字典与工具栏条目。
       * @param {import('@deepseek-ai/cordis').Context} ctx - 客户端插件上下文。
       */
      apply(ctx) {
        const translate = ctx.locale.bind(NS)
        /**
         * 浮层里的确认框；没有待确认操作时什么都不渲染。
         * @returns {import('react').ReactElement | null} 浮层内容。
         */
        function ConfirmLayer() {
          const state = React.useSyncExternalStore(
            (listener) => confirmStore.subscribe(listener),
            () => confirmStore.get(),
            () => confirmStore.get(),
          )
          if (state === null) return null
          return h(React.Fragment, null,
            h('style', { key: 'style' }, styles),
            h(ReplaceConfirm, { key: 'confirm', t: translate, ...state }))
        }
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'doc-clipboard: dictionaries')
        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register(
          { name: 'sidebar.right.tab.document.actions', id: 'doc-clipboard', order: 0 },
          (props) => Tools({ ...props, translate, locale: ctx.locale }),
        )), 'doc-clipboard: document actions')
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'doc-clipboard-dialog', order: 0 },
          ConfirmLayer,
        )), 'doc-clipboard: confirm layer')
      },
    }
  },
})
