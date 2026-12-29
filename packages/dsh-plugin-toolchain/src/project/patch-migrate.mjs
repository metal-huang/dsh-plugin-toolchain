// 零第三方依赖、字节保真的结构化 cordis.patch.yml 迁移与 Fail-Closed 全行复验器 + 全文件词法 __ModuleLoader__.load 迁移器。
// 核心原则：
// 1. 流式 YAML/JSON 仅原地替换已定位的 id/name 标量字节区间，绝不 JSON.stringify 重写 config（保真 YAML True / 0x10 等原生标量）；
// 2. 支持块状与行内流式操作混排（- insert: / - {insert: [...]} / - insert: [...] / 顶层 [{insert: [...]}] / 引号键）；
// 3. 遇到块标量（| / > / >-）或任意不可靠语法或迁移后任一顶层 insert 行的 id/name/非 config 区残留 oldPkgName 一律 fail-closed 阻断；
// 4. 客户端 __ModuleLoader__.load 从文件首字节做完整 JS 词法扫描（跳过注释/字符串/模板字面量），精准识别简写属性 { id } 与动态表达式。

const BLOCK_SCALAR_RE = /^[|>][0-9+-]*\s*(?:#.*)?$/
const QUOTED_INSERT_OP_RE = /^-\s*(?:insert|'insert'|"insert"):\s*(?:#.*)?$/
const QUOTED_FLOW_INSERT_RE = /^(\s*-\s*(?:insert|'insert'|"insert"):\s*)(\[[\s\S]*)$/
const INLINE_FLOW_OP_RE = /^(\s*-\s*)(\{[\s\S]*)$/
const BLOCK_KEY_VAL_RE = /^(\s*(?:-\s+)?)(id|'id'|"id"|name|'name'|"name")(:\s*)([\s\S]*?)\s*$/
const TOP_OP_HEAD_RE = /^-\s+(?:\{|(?:[A-Za-z0-9_-]+|'[^']+'|"[^"]+"):)/

function rewriteIdValue(oldId, { oldPkgName, newBundleId, rowIdMap }) {
  const oldPrefix = oldPkgName ? `${oldPkgName}:` : null
  let nextId = oldId
  if (oldPrefix && oldId.startsWith(oldPrefix)) {
    nextId = `${newBundleId}:${oldId.slice(oldPrefix.length)}`
  } else if (oldPkgName && oldId === oldPkgName) {
    nextId = newBundleId
  }
  if (nextId !== oldId) rowIdMap[oldId] = nextId
  return nextId
}

function rewriteNameValue(oldMod, { oldPkgName, newPkgName }) {
  if (!oldPkgName || typeof oldMod !== 'string') return { value: oldMod, changed: false }
  if (oldMod === oldPkgName) return { value: newPkgName, changed: true }
  if (oldMod.startsWith(`${oldPkgName}/`)) {
    return { value: `${newPkgName}${oldMod.slice(oldPkgName.length)}`, changed: true }
  }
  return { value: oldMod, changed: false }
}

function matchesOldModule(val, oldPkgName) {
  if (!oldPkgName || typeof val !== 'string') return false
  return val === oldPkgName || val.startsWith(`${oldPkgName}/`)
}

function matchesOldId(val, oldPkgName) {
  if (!oldPkgName || typeof val !== 'string') return false
  return val === oldPkgName || val.startsWith(`${oldPkgName}:`)
}

function stripQuotes(token) {
  if (token.length >= 2 && (token[0] === "'" || token[0] === '"') && token.at(-1) === token[0]) {
    return token.slice(1, -1)
  }
  return token
}

function formatFlowScalarReplacement(nextValue, quote) {
  if (quote === '"') return JSON.stringify(nextValue)
  if (quote === "'") return `'${String(nextValue).replace(/'/g, "''")}'`
  return `'${String(nextValue).replace(/'/g, "''")}'`
}

function applyByteEdits(text, edits) {
  if (edits.length === 0) return text
  const sorted = [...edits].sort((a, b) => b.start - a.start)
  let out = text
  for (const e of sorted) {
    out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`
  }
  return out
}

// ---- 带精确字节区间的受限流式 YAML / JSON AST 解析器 ----

function skipFlowWs(s, state) {
  while (state.i < s.length) {
    const ch = s[state.i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      state.i += 1
    } else if (ch === '#') {
      while (state.i < s.length && s[state.i] !== '\n') state.i += 1
    } else {
      break
    }
  }
}

function readDoubleQuotedNode(s, state) {
  const start = state.i
  state.i += 1
  while (state.i < s.length) {
    const ch = s[state.i]
    if (ch === '\\') {
      state.i += 2
      continue
    }
    if (ch === '"') {
      state.i += 1
      return {
        kind: 'scalar',
        value: JSON.parse(s.slice(start, state.i)),
        quote: '"',
        start,
        end: state.i,
      }
    }
    state.i += 1
  }
  throw new SyntaxError('Unterminated double-quoted string')
}

function readSingleQuotedNode(s, state) {
  const start = state.i
  state.i += 1
  let out = ''
  while (state.i < s.length) {
    if (s[state.i] === "'") {
      if (s[state.i + 1] === "'") {
        out += "'"
        state.i += 2
        continue
      }
      state.i += 1
      return { kind: 'scalar', value: out, quote: "'", start, end: state.i }
    }
    out += s[state.i]
    state.i += 1
  }
  throw new SyntaxError('Unterminated single-quoted string')
}

function readFlowPlainNode(s, state, stopChars) {
  const start = state.i
  while (state.i < s.length && !stopChars.includes(s[state.i])) state.i += 1
  let end = state.i
  while (end > start && /\s/.test(s[end - 1])) end -= 1
  const raw = s.slice(start, end)
  if (!raw) throw new SyntaxError(`Unexpected token at ${start}`)
  return { kind: 'scalar', value: raw, quote: '', start, end }
}

function parseFlowArrayNode(s, state) {
  const start = state.i
  state.i += 1
  const items = []
  skipFlowWs(s, state)
  if (s[state.i] === ']') {
    state.i += 1
    return { kind: 'array', items, start, end: state.i }
  }
  while (state.i < s.length) {
    items.push(parseFlowNode(s, state))
    skipFlowWs(s, state)
    if (s[state.i] === ',') {
      state.i += 1
      skipFlowWs(s, state)
      if (s[state.i] === ']') {
        state.i += 1
        return { kind: 'array', items, start, end: state.i }
      }
      continue
    }
    if (s[state.i] === ']') {
      state.i += 1
      return { kind: 'array', items, start, end: state.i }
    }
    throw new SyntaxError(`Expected "," or "]" at ${state.i}`)
  }
  throw new SyntaxError('Unterminated flow array')
}

function parseFlowObjectNode(s, state) {
  const start = state.i
  state.i += 1
  const entries = []
  skipFlowWs(s, state)
  if (s[state.i] === '}') {
    state.i += 1
    return { kind: 'object', entries, start, end: state.i }
  }
  while (state.i < s.length) {
    const ch = s[state.i]
    const keyNode =
      ch === '"'
        ? readDoubleQuotedNode(s, state)
        : ch === "'"
          ? readSingleQuotedNode(s, state)
          : readFlowPlainNode(s, state, ':,}\r\n')
    skipFlowWs(s, state)
    if (s[state.i] !== ':') throw new SyntaxError(`Expected ":" after key at ${state.i}`)
    state.i += 1
    const valNode = parseFlowNode(s, state)
    entries.push({ key: String(keyNode.value), keyNode, valNode })
    skipFlowWs(s, state)
    if (s[state.i] === ',') {
      state.i += 1
      skipFlowWs(s, state)
      if (s[state.i] === '}') {
        state.i += 1
        return { kind: 'object', entries, start, end: state.i }
      }
      continue
    }
    if (s[state.i] === '}') {
      state.i += 1
      return { kind: 'object', entries, start, end: state.i }
    }
    throw new SyntaxError(`Expected "," or "}" at ${state.i}`)
  }
  throw new SyntaxError('Unterminated flow object')
}

function parseFlowNode(s, state) {
  skipFlowWs(s, state)
  const ch = s[state.i]
  if (ch === '[') return parseFlowArrayNode(s, state)
  if (ch === '{') return parseFlowObjectNode(s, state)
  if (ch === '"') return readDoubleQuotedNode(s, state)
  if (ch === "'") return readSingleQuotedNode(s, state)
  return readFlowPlainNode(s, state, ',]}\r\n')
}

function parseFlowAt(text, offset = 0, requireEof = false) {
  const state = { i: offset }
  try {
    const node = parseFlowNode(text, state)
    skipFlowWs(text, state)
    if (requireEof && state.i !== text.length) return { ok: false, node: null, end: state.i }
    return { ok: true, node, end: state.i }
  } catch {
    return { ok: false, node: null, end: state.i }
  }
}

function collectFlowRowEdits(rowNode, ctx, edits, baseOffset = 0) {
  if (!rowNode || rowNode.kind !== 'object') return
  for (const entry of rowNode.entries) {
    if (entry.valNode.kind !== 'scalar') continue
    if (entry.key === 'id') {
      const nextId = rewriteIdValue(String(entry.valNode.value), ctx)
      if (nextId !== String(entry.valNode.value)) {
        edits.push({
          start: baseOffset + entry.valNode.start,
          end: baseOffset + entry.valNode.end,
          replacement: formatFlowScalarReplacement(nextId, entry.valNode.quote),
        })
      }
    } else if (entry.key === 'name') {
      const res = rewriteNameValue(String(entry.valNode.value), ctx)
      if (res.changed) {
        ctx.rewrittenNames += 1
        edits.push({
          start: baseOffset + entry.valNode.start,
          end: baseOffset + entry.valNode.end,
          replacement: formatFlowScalarReplacement(res.value, entry.valNode.quote),
        })
      }
    }
  }
}

function collectFlowOpEdits(opNode, ctx, edits, baseOffset = 0) {
  if (!opNode || opNode.kind !== 'object') return
  const insEntry = opNode.entries.find((e) => e.key === 'insert')
  if (!insEntry || insEntry.valNode.kind !== 'array') return
  for (const rowNode of insEntry.valNode.items) {
    collectFlowRowEdits(rowNode, ctx, edits, baseOffset)
  }
}

function extractFlowRowMeta(rowNode, configSpans, baseOffset = 0) {
  if (!rowNode || rowNode.kind !== 'object') return { id: null, name: null, unmigratable: true }
  let id = null
  let name = null
  let unmigratable = false
  for (const entry of rowNode.entries) {
    if (entry.key === 'config') {
      configSpans.push({
        start: baseOffset + entry.keyNode.start,
        end: baseOffset + entry.valNode.end,
      })
      continue
    }
    if (entry.key === 'id') {
      if (entry.valNode.kind === 'scalar') id = String(entry.valNode.value)
      else unmigratable = true
    } else if (entry.key === 'name') {
      if (entry.valNode.kind === 'scalar') name = String(entry.valNode.value)
      else unmigratable = true
    }
  }
  return { id, name, unmigratable }
}

function extractFlowOpRows(opNode, rows, configSpans, baseOffset = 0) {
  if (!opNode || opNode.kind !== 'object') return false
  for (const entry of opNode.entries) {
    if (entry.key !== 'insert') continue
    if (entry.valNode.kind !== 'array') return false
    for (const item of entry.valNode.items) {
      rows.push(extractFlowRowMeta(item, configSpans, baseOffset))
    }
  }
  return true
}

// ---- 块状 YAML 标量拆分与原地替换（同时支持块内混排流式操作与流式行） ----

function splitScalarAndComment(rawRest) {
  const s = rawRest.trim()
  if (!s) return { empty: true, blockScalar: false, quote: '', value: '', tail: '' }
  if (BLOCK_SCALAR_RE.test(s)) {
    return { empty: false, blockScalar: true, quote: '', value: s, tail: '' }
  }
  if (s[0] === "'" || s[0] === '"') {
    const parsed = parseFlowAt(s, 0, true)
    if (parsed.ok && parsed.node.kind === 'scalar') {
      return {
        empty: false,
        blockScalar: false,
        quote: parsed.node.quote,
        value: String(parsed.node.value),
        tail: s.slice(parsed.node.end),
      }
    }
    return { empty: false, blockScalar: true, quote: s[0], value: s, tail: '' }
  }
  const commentIdx = s.search(/\s+#/)
  const val = (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim()
  const tail = commentIdx >= 0 ? s.slice(commentIdx) : ''
  return { empty: false, blockScalar: false, quote: '', value: val, tail }
}

function rewriteInlineFlowLine(line, regex, isOpObject, ctx) {
  const m = regex.exec(line)
  if (!m) return null
  const parsed = parseFlowAt(m[2], 0, true)
  if (!parsed.ok) return null
  const edits = []
  if (isOpObject) collectFlowOpEdits(parsed.node, ctx, edits, 0)
  else if (parsed.node.kind === 'array') {
    for (const item of parsed.node.items) collectFlowRowEdits(item, ctx, edits, 0)
  } else {
    collectFlowRowEdits(parsed.node, ctx, edits, 0)
  }
  return `${m[1]}${applyByteEdits(m[2], edits)}`
}

function rewriteBlockKvLine(line, ctx) {
  const kv = BLOCK_KEY_VAL_RE.exec(line)
  if (!kv) return line
  const [, prefix, rawKey, colon, rest] = kv
  const key = stripQuotes(rawKey)
  const sc = splitScalarAndComment(rest)
  if (sc.empty || sc.blockScalar) return line
  if (key === 'id') {
    const nextId = rewriteIdValue(sc.value, ctx)
    if (nextId === sc.value) return line
    return `${prefix}${rawKey}${colon}${sc.quote}${nextId}${sc.quote}${sc.tail}`
  }
  const res = rewriteNameValue(sc.value, ctx)
  if (!res.changed) return line
  ctx.rewrittenNames += 1
  const q = sc.quote || "'"
  return `${prefix}${rawKey}${colon}${q}${res.value}${q}${sc.tail}`
}

function rewriteInsertChildLine(line, indent, state, ctx) {
  const dashMatch = /^(\s*-\s+)/.exec(line)
  if (dashMatch) {
    if (state.rowDashIndent === null) {
      state.rowDashIndent = indent
      state.rowFieldIndent = dashMatch[1].length
    } else if (indent > state.rowDashIndent) {
      return line
    }
    const inlineRow = rewriteInlineFlowLine(line, INLINE_FLOW_OP_RE, false, ctx)
    return inlineRow !== null ? inlineRow : rewriteBlockKvLine(line, ctx)
  }
  if (state.rowFieldIndent === null && /^\s*(?:id|'id'|"id"|name|'name'|"name"):/.test(line)) {
    state.rowFieldIndent = indent
  }
  if (state.rowFieldIndent !== null && indent > state.rowFieldIndent) return line
  return rewriteBlockKvLine(line, ctx)
}

// ---- 迁移后全量结构化复验（校验全部 insert 行的 id/name 与非 config 残余） ----

function stripSpans(text, spans) {
  if (spans.length === 0) return text
  const sorted = [...spans].sort((a, b) => b.start - a.start)
  let out = text
  for (const sp of sorted) out = `${out.slice(0, sp.start)}${out.slice(sp.end)}`
  return out
}

function verifyFlowDocument(content, oldPkgName) {
  const parsed = parseFlowAt(content.trim(), 0, true)
  if (!parsed.ok || parsed.node.kind !== 'array') {
    return {
      parsed: false,
      insertRows: [],
      remainingOldRows: [],
      remainingOldIdRows: [],
      unmigratableRows: [],
      nonConfigResidual: Boolean(oldPkgName && content.includes(oldPkgName)),
    }
  }
  const rows = []
  const configSpans = []
  let ok = true
  for (const opNode of parsed.node.items) {
    if (!extractFlowOpRows(opNode, rows, configSpans, 0)) ok = false
  }
  const stripped = stripSpans(content.trim(), configSpans)
  return buildVerificationSummary(ok, rows, stripped, oldPkgName)
}

function inspectTopBlockOpLine(line, trimmed, state) {
  state.flush()
  state.configIndent = null
  const opFlow = INLINE_FLOW_OP_RE.exec(line)
  if (opFlow) {
    const parsed = parseFlowAt(opFlow[2], 0, true)
    if (!parsed.ok) return false
    const spans = []
    if (!extractFlowOpRows(parsed.node, state.rows, spans, 0)) return false
    state.nonConfigLines.push(stripSpans(opFlow[2], spans))
    state.inInsert = false
    return true
  }
  const arrFlow = QUOTED_FLOW_INSERT_RE.exec(line)
  if (arrFlow) {
    const parsed = parseFlowAt(arrFlow[2], 0, true)
    if (!parsed.ok || parsed.node.kind !== 'array') return false
    const spans = []
    for (const item of parsed.node.items) {
      state.rows.push(extractFlowRowMeta(item, spans, 0))
    }
    state.nonConfigLines.push(stripSpans(arrFlow[2], spans))
    state.inInsert = false
    return true
  }
  state.inInsert = QUOTED_INSERT_OP_RE.test(trimmed)
  state.rowDashIndent = null
  state.rowFieldIndent = null
  state.nonConfigLines.push(trimmed)
  return true
}

function inspectBlockRowKv(line, state) {
  const kv = BLOCK_KEY_VAL_RE.exec(line)
  if (!kv || !state.current) return
  const key = stripQuotes(kv[2])
  const sc = splitScalarAndComment(kv[4])
  if (sc.blockScalar || sc.empty) {
    state.current.unmigratable = true
    return
  }
  state.current[key] = sc.value
}

function inspectInsertChildLine(line, trimmed, indent, state) {
  if (state.configIndent !== null) {
    if (indent > state.configIndent) return true
    state.configIndent = null
  }
  const dashMatch = /^(\s*-\s+)/.exec(line)
  if (dashMatch) {
    if (state.rowDashIndent === null) {
      state.rowDashIndent = indent
      state.rowFieldIndent = dashMatch[1].length
    } else if (indent > state.rowDashIndent) {
      state.nonConfigLines.push(trimmed)
      return true
    }
    state.flush()
    const inlineM = INLINE_FLOW_OP_RE.exec(line)
    if (inlineM) {
      const parsed = parseFlowAt(inlineM[2], 0, true)
      if (!parsed.ok) return false
      const spans = []
      state.rows.push(extractFlowRowMeta(parsed.node, spans, 0))
      state.nonConfigLines.push(stripSpans(inlineM[2], spans))
      return true
    }
    state.current = { id: null, name: null, unmigratable: false }
  } else if (state.rowFieldIndent !== null && indent > state.rowFieldIndent) {
    state.nonConfigLines.push(trimmed)
    return true
  }
  if (/^\s*(?:config|'config'|"config"):\s*(?:#.*)?$/.test(line)) {
    state.configIndent = indent
    return true
  }
  if (/^\s*(?:config|'config'|"config"):\s*\{/.test(line)) return true
  state.nonConfigLines.push(trimmed)
  inspectBlockRowKv(line, state)
  return true
}

function buildVerificationSummary(parsed, rows, nonConfigText, oldPkgName) {
  const remainingOldRows = []
  const remainingOldIdRows = []
  const unmigratableRows = []
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (r.unmigratable) unmigratableRows.push({ index: i })
    if (matchesOldModule(r.name, oldPkgName)) remainingOldRows.push({ index: i, name: r.name })
    if (matchesOldId(r.id, oldPkgName)) remainingOldIdRows.push({ index: i, id: r.id })
  }
  return {
    parsed,
    insertRows: rows.map((r) => ({ id: r.id, name: r.name })),
    remainingOldRows,
    remainingOldIdRows,
    unmigratableRows,
    nonConfigResidual: Boolean(oldPkgName && nonConfigText.includes(oldPkgName)),
  }
}

function stepBlockVerifyLine(line, state) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return true
  const indent = line.length - line.trimStart().length
  if (state.topOpIndent === null && TOP_OP_HEAD_RE.test(trimmed)) state.topOpIndent = indent
  if (state.topOpIndent !== null && indent === state.topOpIndent && trimmed.startsWith('-')) {
    return inspectTopBlockOpLine(line, trimmed, state)
  }
  if (state.inInsert) return inspectInsertChildLine(line, trimmed, indent, state)
  state.nonConfigLines.push(trimmed)
  return true
}

export function verifyMigratedPatchRows(content, oldPkgName) {
  const raw = String(content || '')
  if (raw.trim().startsWith('[')) return verifyFlowDocument(raw, oldPkgName)
  const state = {
    topOpIndent: null,
    inInsert: false,
    rowDashIndent: null,
    rowFieldIndent: null,
    configIndent: null,
    rows: [],
    current: null,
    nonConfigLines: [],
    flush() {
      if (this.current) this.rows.push(this.current)
      this.current = null
    },
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!stepBlockVerifyLine(line, state)) {
      return buildVerificationSummary(false, state.rows, raw, oldPkgName)
    }
  }
  state.flush()
  return buildVerificationSummary(
    state.topOpIndent !== null,
    state.rows,
    state.nonConfigLines.join('\n'),
    oldPkgName,
  )
}

/**
 * 字节保真迁移 cordis.patch.yml 顶层 insert 行（id / name），支持 JSON、顶层全流式 YAML、
 * 块状与流式操作混排及引号键；迁移后对所有行及非 config 文本做 Fail-Closed 复验。
 */
export function migrateCordisPatch(rawYaml, oldPkgName, newPkgName, newBundleId) {
  const ctx = { oldPkgName, newPkgName, newBundleId, rowIdMap: {}, rewrittenNames: 0 }
  const preVerified = verifyMigratedPatchRows(rawYaml, oldPkgName)
  const trimmedDoc = String(rawYaml || '').trim()
  if (trimmedDoc.startsWith('[')) {
    const startOffset = rawYaml.indexOf('[')
    const parsed = parseFlowAt(rawYaml, startOffset, true)
    let content = rawYaml
    if (parsed.ok && parsed.node.kind === 'array') {
      const edits = []
      for (const opNode of parsed.node.items) collectFlowOpEdits(opNode, ctx, edits, 0)
      content = applyByteEdits(rawYaml, edits)
    }
    return {
      content,
      rowIdMap: ctx.rowIdMap,
      rewrittenNames: ctx.rewrittenNames,
      sourceInsertRows: preVerified.insertRows,
      verified: verifyMigratedPatchRows(content, oldPkgName),
    }
  }

  let topOpIndent = null
  let inInsert = false
  const state = { rowDashIndent: null, rowFieldIndent: null }
  const updatedLines = rawYaml.split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line
    const indent = line.length - line.trimStart().length
    if (topOpIndent === null && TOP_OP_HEAD_RE.test(trimmed)) topOpIndent = indent
    if (topOpIndent !== null && indent === topOpIndent && trimmed.startsWith('-')) {
      const inlineOp = rewriteInlineFlowLine(line, INLINE_FLOW_OP_RE, true, ctx)
      if (inlineOp !== null) {
        inInsert = false
        return inlineOp
      }
      const inlineArr = rewriteInlineFlowLine(line, QUOTED_FLOW_INSERT_RE, false, ctx)
      if (inlineArr !== null) {
        inInsert = false
        return inlineArr
      }
      inInsert = QUOTED_INSERT_OP_RE.test(trimmed)
      state.rowDashIndent = null
      state.rowFieldIndent = null
      return line
    }
    return inInsert ? rewriteInsertChildLine(line, indent, state, ctx) : line
  })
  const content = updatedLines.join('\n')
  return {
    content,
    rowIdMap: ctx.rowIdMap,
    rewrittenNames: ctx.rewrittenNames,
    sourceInsertRows: preVerified.insertRows,
    verified: verifyMigratedPatchRows(content, oldPkgName),
  }
}

// ---- 全文件词法扫描迁移 window.__ModuleLoader__.load({ ... })（跳过注释/字符串/模板字面量，识别简写 { id }） ----

const OPEN_DELIMS = new Set(['{', '[', '('])
const CLOSE_DELIMS = new Set(['}', ']', ')'])
const QUOTE_CHARS = new Set(["'", '"', '`'])
const IDENT_START_RE = /[A-Za-z_$]/
const IDENT_CONT_RE = /[A-Za-z0-9_$]/

function skipJsTrivia(src, pos) {
  let i = pos
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) i += 1
    else if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
    } else if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? src.length : end + 2
    } else break
  }
  return i
}

function scanJsStringEnd(src, start) {
  const q = src[start]
  let i = start + 1
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === q) return i + 1
    i += 1
  }
  return src.length
}

function readIdent(src, pos) {
  if (!IDENT_START_RE.test(src[pos] || '')) return null
  let end = pos + 1
  while (end < src.length && IDENT_CONT_RE.test(src[end])) end += 1
  return { text: src.slice(pos, end), end }
}

function matchLoaderCallOpenParen(src, pos) {
  const w = readIdent(src, pos)
  if (!w || w.text !== 'window') return -1
  let i = skipJsTrivia(src, w.end)
  if (src[i] !== '.') return -1
  const ml = readIdent(src, skipJsTrivia(src, i + 1))
  if (!ml || ml.text !== '__ModuleLoader__') return -1
  i = skipJsTrivia(src, ml.end)
  if (src[i] !== '.') return -1
  const ld = readIdent(src, skipJsTrivia(src, i + 1))
  if (!ld || ld.text !== 'load') return -1
  i = skipJsTrivia(src, ld.end)
  return src[i] === '(' ? i : -1
}

function readTopLevelPropKey(src, pos) {
  const ch = src[pos]
  if (ch === "'" || ch === '"') {
    const end = scanJsStringEnd(src, pos)
    return { key: src.slice(pos + 1, end - 1), end, quoted: true }
  }
  const id = readIdent(src, pos)
  return id ? { key: id.text, end: id.end, quoted: false } : null
}

function inspectTopLevelProperty(src, pos, oldPkgName, ctx) {
  const keyInfo = readTopLevelPropKey(src, pos)
  if (!keyInfo) return null
  const afterKey = skipJsTrivia(src, keyInfo.end)
  const nextCh = src[afterKey]
  if (!keyInfo.quoted && keyInfo.key === 'id' && (nextCh === ',' || nextCh === '}')) {
    ctx.shorthandId = true
    return { nextPos: afterKey, consumedColon: false }
  }
  if (nextCh !== ':') return { nextPos: keyInfo.end, consumedColon: false }
  const valStart = skipJsTrivia(src, afterKey + 1)
  if (keyInfo.key === 'id') {
    ctx.sawIdProp = true
    ctx.idExprStart = valStart
    if (src[valStart] === "'" || src[valStart] === '"') {
      const valEnd = scanJsStringEnd(src, valStart)
      if (src.slice(valStart + 1, valEnd - 1) === oldPkgName) {
        ctx.matchSpan = { start: valStart, end: valEnd, quote: src[valStart] }
      }
    }
  }
  return { nextPos: afterKey + 1, consumedColon: true }
}

function stepObjectDelim(ch, i, ctx) {
  if (OPEN_DELIMS.has(ch)) {
    ctx.depth += 1
    return
  }
  if (CLOSE_DELIMS.has(ch)) {
    if (ctx.depth === 1 && ctx.idExprStart >= 0 && ctx.idExprEnd < 0) ctx.idExprEnd = i
    ctx.depth -= 1
    return
  }
  if (ctx.depth === 1 && ch === ',') {
    if (ctx.idExprStart >= 0 && ctx.idExprEnd < 0) ctx.idExprEnd = i
    ctx.expectKey = true
  }
}

function summarizeLoaderObjectScan(src, endPos, oldPkgName, ctx) {
  const idExpr =
    ctx.idExprStart >= 0 && ctx.idExprEnd > ctx.idExprStart
      ? src.slice(ctx.idExprStart, ctx.idExprEnd).trim()
      : ''
  const isNonLiteralId =
    ctx.shorthandId || (ctx.sawIdProp && !ctx.matchSpan && !/^['"][^'"]*['"]$/.test(idExpr))
  return {
    endPos,
    matchSpan: ctx.matchSpan,
    unmigratedId:
      !ctx.matchSpan &&
      (idExpr.includes(oldPkgName) || (isNonLiteralId && src.includes(oldPkgName))),
  }
}

function scanLoaderObjectArg(src, braceStart, oldPkgName) {
  let i = braceStart + 1
  const ctx = {
    depth: 1,
    expectKey: true,
    sawIdProp: false,
    shorthandId: false,
    idExprStart: -1,
    idExprEnd: -1,
    matchSpan: null,
  }
  while (i < src.length && ctx.depth > 0) {
    i = skipJsTrivia(src, i)
    if (i >= src.length) break
    const ch = src[i]
    if (ctx.depth === 1 && ctx.expectKey && ch !== '`') {
      const hit = inspectTopLevelProperty(src, i, oldPkgName, ctx)
      if (hit) {
        i = hit.nextPos
        if (hit.consumedColon) ctx.expectKey = false
        continue
      }
    }
    if (QUOTE_CHARS.has(ch)) {
      i = scanJsStringEnd(src, i)
      continue
    }
    stepObjectDelim(ch, i, ctx)
    i += 1
  }
  return summarizeLoaderObjectScan(src, i, oldPkgName, ctx)
}

export function migrateModuleLoaderId(rawJs, oldPkgName, newPkgName) {
  if (!oldPkgName) {
    return { content: rawJs, changed: false, hasLoaderCall: false, unmigratedLoaderCall: false }
  }
  const replacements = []
  let hasLoaderCall = false
  let unmigratedLoaderCall = false
  let i = 0
  while (i < rawJs.length) {
    i = skipJsTrivia(rawJs, i)
    if (i >= rawJs.length) break
    const ch = rawJs[i]
    if (QUOTE_CHARS.has(ch)) {
      i = scanJsStringEnd(rawJs, i)
      continue
    }
    if (ch === 'w') {
      const openParen = matchLoaderCallOpenParen(rawJs, i)
      if (openParen >= 0) {
        hasLoaderCall = true
        const argPos = skipJsTrivia(rawJs, openParen + 1)
        if (rawJs[argPos] === '{') {
          const scan = scanLoaderObjectArg(rawJs, argPos, oldPkgName)
          if (scan.matchSpan) replacements.push(scan.matchSpan)
          else if (scan.unmigratedId) unmigratedLoaderCall = true
          i = Math.max(openParen + 1, scan.endPos)
          continue
        }
        if (rawJs.includes(oldPkgName)) unmigratedLoaderCall = true
        i = openParen + 1
        continue
      }
    }
    i += 1
  }
  if (replacements.length === 0) {
    return { content: rawJs, changed: false, hasLoaderCall, unmigratedLoaderCall }
  }
  const edits = replacements.map((sp) => ({
    start: sp.start,
    end: sp.end,
    replacement: `${sp.quote}${newPkgName}${sp.quote}`,
  }))
  return {
    content: applyByteEdits(rawJs, edits),
    changed: true,
    hasLoaderCall,
    unmigratedLoaderCall,
  }
}

function normalizeRelEntry(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  return clean && !clean.startsWith('/') && !clean.includes('..') ? clean : null
}

/** 解析插件声明的所有客户端入口相对路径（兼容 exports["./client"] 字符串/条件对象与 dsh.client）。 */
export function resolveClientEntryRelPaths(pkg) {
  const paths = new Set(['client.js', 'src/client.js'])
  const clientExp = pkg?.exports?.['./client']
  if (typeof clientExp === 'string') {
    const norm = normalizeRelEntry(clientExp)
    if (norm) paths.add(norm)
  } else if (clientExp && typeof clientExp === 'object' && !Array.isArray(clientExp)) {
    for (const key of ['import', 'default', 'browser', 'module']) {
      const norm = normalizeRelEntry(clientExp[key])
      if (norm) paths.add(norm)
    }
  }
  if (typeof pkg?.dsh?.client === 'string') {
    const norm = normalizeRelEntry(pkg.dsh.client)
    if (norm) paths.add(norm)
  }
  return paths
}
