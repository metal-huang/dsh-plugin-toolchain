// 零第三方依赖的结构化 cordis.patch.yml 迁移与逐行复验器 + __ModuleLoader__.load 词法迁移器。
// 支持：JSON 数组、顶层全流式 YAML 数组（可跨多行）、块内流式 YAML、块状 YAML（含单/双引号键）；
// 保留嵌套 config 原样，迁移后对所有顶层 insert 行执行结构化逐行复验。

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

// ---- 受限流式 YAML / JSON 递归下降解析器（支持单/双引号字符串、未引键、注释、嵌套对象/数组） ----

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

function readDoubleQuoted(s, state) {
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
      return JSON.parse(s.slice(start, state.i))
    }
    state.i += 1
  }
  throw new SyntaxError('Unterminated double-quoted string')
}

function readSingleQuoted(s, state) {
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
      return out
    }
    out += s[state.i]
    state.i += 1
  }
  throw new SyntaxError('Unterminated single-quoted string')
}

function parsePlainScalar(raw) {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null' || raw === '~') return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) return Number(raw)
  return raw
}

function readFlowPlain(s, state, stopChars) {
  const start = state.i
  while (state.i < s.length && !stopChars.includes(s[state.i])) state.i += 1
  const raw = s.slice(start, state.i).trim()
  if (!raw) throw new SyntaxError(`Unexpected token at ${start}`)
  return raw
}

function parseFlowArray(s, state) {
  state.i += 1
  const arr = []
  skipFlowWs(s, state)
  if (s[state.i] === ']') {
    state.i += 1
    return arr
  }
  while (state.i < s.length) {
    arr.push(parseFlowValue(s, state))
    skipFlowWs(s, state)
    if (s[state.i] === ',') {
      state.i += 1
      skipFlowWs(s, state)
      if (s[state.i] === ']') {
        state.i += 1
        return arr
      }
      continue
    }
    if (s[state.i] === ']') {
      state.i += 1
      return arr
    }
    throw new SyntaxError(`Expected "," or "]" at ${state.i}`)
  }
  throw new SyntaxError('Unterminated flow array')
}

function parseFlowObject(s, state) {
  state.i += 1
  const obj = {}
  skipFlowWs(s, state)
  if (s[state.i] === '}') {
    state.i += 1
    return obj
  }
  while (state.i < s.length) {
    const ch = s[state.i]
    const key =
      ch === '"'
        ? readDoubleQuoted(s, state)
        : ch === "'"
          ? readSingleQuoted(s, state)
          : readFlowPlain(s, state, ':,}\r\n')
    skipFlowWs(s, state)
    if (s[state.i] !== ':') throw new SyntaxError(`Expected ":" after key at ${state.i}`)
    state.i += 1
    obj[key] = parseFlowValue(s, state)
    skipFlowWs(s, state)
    if (s[state.i] === ',') {
      state.i += 1
      skipFlowWs(s, state)
      if (s[state.i] === '}') {
        state.i += 1
        return obj
      }
      continue
    }
    if (s[state.i] === '}') {
      state.i += 1
      return obj
    }
    throw new SyntaxError(`Expected "," or "}" at ${state.i}`)
  }
  throw new SyntaxError('Unterminated flow object')
}

function parseFlowValue(s, state) {
  skipFlowWs(s, state)
  const ch = s[state.i]
  if (ch === '[') return parseFlowArray(s, state)
  if (ch === '{') return parseFlowObject(s, state)
  if (ch === '"') return readDoubleQuoted(s, state)
  if (ch === "'") return readSingleQuoted(s, state)
  return parsePlainScalar(readFlowPlain(s, state, ',]}\r\n'))
}

function parseFlowDocument(text) {
  const state = { i: 0 }
  try {
    const value = parseFlowValue(text, state)
    skipFlowWs(text, state)
    return state.i === text.length ? { ok: true, value } : { ok: false, value: null }
  } catch {
    return { ok: false, value: null }
  }
}

function rewriteStructuredRow(row, ctx) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return
  if (typeof row.id === 'string') row.id = rewriteIdValue(row.id, ctx)
  if (typeof row.name === 'string') {
    const res = rewriteNameValue(row.name, ctx)
    row.name = res.value
    if (res.changed) ctx.rewrittenNames += 1
  }
}

function migrateStructuredPatchArray(parsed, ctx) {
  for (const op of parsed) {
    if (!op || typeof op !== 'object' || !Array.isArray(op.insert)) continue
    for (const row of op.insert) rewriteStructuredRow(row, ctx)
  }
  return JSON.stringify(parsed, null, 2) + '\n'
}

function tryMigrateFlowDocument(rawYaml, ctx) {
  const trimmed = rawYaml.trim()
  if (!trimmed.startsWith('[')) return null
  const parsed = parseFlowDocument(trimmed)
  if (!parsed.ok || !Array.isArray(parsed.value)) return null
  return migrateStructuredPatchArray(parsed.value, ctx)
}

// ---- 块状 YAML（支持引号键、流式行内 insert 数组与流式行对象） ----

const QUOTED_INSERT_OP_RE = /^-\s*(?:insert|'insert'|"insert"):\s*(?:#.*)?$/
const QUOTED_FLOW_INSERT_RE =
  /^(\s*-\s*(?:insert|'insert'|"insert"):\s*)(\[[\s\S]*\])(\s*(?:#.*)?)$/
const BLOCK_KEY_VAL_RE =
  /^(\s*(?:-\s+)?)(id|'id'|"id"|name|'name'|"name")(:\s*)(['"]?)([^'"#\r\n]+?)\4(\s*(?:#.*)?)$/

function stripQuotes(token) {
  if (token.length >= 2 && (token[0] === "'" || token[0] === '"') && token.at(-1) === token[0]) {
    return token.slice(1, -1)
  }
  return token
}

function rewriteFlowInsertLine(line, ctx) {
  const m = QUOTED_FLOW_INSERT_RE.exec(line)
  if (!m) return null
  const parsed = parseFlowDocument(m[2])
  if (!parsed.ok || !Array.isArray(parsed.value)) return null
  for (const row of parsed.value) rewriteStructuredRow(row, ctx)
  return `${m[1]}${JSON.stringify(parsed.value)}${m[3]}`
}

function rewriteBlockRowLine(line, ctx) {
  const flowRow = /^(\s*-\s*)(\{[\s\S]*\})(\s*(?:#.*)?)$/.exec(line)
  if (flowRow) {
    const parsed = parseFlowDocument(flowRow[2])
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return line
    rewriteStructuredRow(parsed.value, ctx)
    return `${flowRow[1]}${JSON.stringify(parsed.value)}${flowRow[3]}`
  }
  const kv = BLOCK_KEY_VAL_RE.exec(line)
  if (!kv) return line
  const [, prefix, rawKey, colon, quote, rawVal, tail] = kv
  const key = stripQuotes(rawKey)
  const val = rawVal.trim()
  if (key === 'id') {
    const nextId = rewriteIdValue(val, ctx)
    return `${prefix}${rawKey}${colon}${quote}${nextId}${quote}${tail}`
  }
  const res = rewriteNameValue(val, ctx)
  if (!res.changed) return line
  ctx.rewrittenNames += 1
  const q = quote || "'"
  return `${prefix}${rawKey}${colon}${q}${res.value}${q}${tail}`
}

function rewriteInsertBlockLine(line, indent, state, ctx) {
  const dashMatch = /^(\s*-\s+)/.exec(line)
  if (dashMatch) {
    if (state.rowDashIndent === null) {
      state.rowDashIndent = indent
      state.rowFieldIndent = dashMatch[1].length
    } else if (indent > state.rowDashIndent) {
      return line
    }
    return rewriteBlockRowLine(line, ctx)
  }
  if (state.rowFieldIndent === null && /^\s*(?:id|'id'|"id"|name|'name'|"name"):/.test(line)) {
    state.rowFieldIndent = indent
  }
  if (state.rowFieldIndent !== null && indent > state.rowFieldIndent) return line
  return rewriteBlockRowLine(line, ctx)
}

// ---- 迁移后结构化逐行复验（抽取所有顶层 insert 行的 id/name） ----

function processTopOpLine(line, trimmed, state) {
  state.flush()
  const flowM = QUOTED_FLOW_INSERT_RE.exec(line)
  if (flowM) {
    const parsed = parseFlowDocument(flowM[2])
    if (!parsed.ok || !Array.isArray(parsed.value)) return false
    for (const r of parsed.value) state.rows.push({ id: r?.id, name: r?.name })
    state.inInsert = false
    return true
  }
  state.inInsert = QUOTED_INSERT_OP_RE.test(trimmed)
  state.rowDashIndent = null
  state.rowFieldIndent = null
  return true
}

function processInsertChildLine(line, indent, state) {
  const dashMatch = /^(\s*-\s+)/.exec(line)
  if (dashMatch) {
    if (state.rowDashIndent === null) {
      state.rowDashIndent = indent
      state.rowFieldIndent = dashMatch[1].length
    } else if (indent > state.rowDashIndent) {
      return true
    }
    state.flush()
    const flowRow = /^(\s*-\s*)(\{[\s\S]*\})(\s*(?:#.*)?)$/.exec(line)
    if (flowRow) {
      const parsed = parseFlowDocument(flowRow[2])
      if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return false
      state.rows.push({ id: parsed.value.id, name: parsed.value.name })
      return true
    }
    state.current = {}
  } else if (state.rowFieldIndent !== null && indent > state.rowFieldIndent) {
    return true
  }
  const kv = BLOCK_KEY_VAL_RE.exec(line)
  if (kv && state.current) state.current[stripQuotes(kv[2])] = kv[5].trim()
  return true
}

function extractBlockInsertRows(rawYaml) {
  const state = {
    topOpIndent: null,
    inInsert: false,
    rowDashIndent: null,
    rowFieldIndent: null,
    rows: [],
    current: null,
    flush() {
      if (this.current) this.rows.push(this.current)
      this.current = null
    },
  }
  for (const line of rawYaml.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (state.topOpIndent === null && /^-\s+(?:[A-Za-z0-9_-]+|'[^']+'|"[^"]+"):/.test(trimmed)) {
      state.topOpIndent = indent
    }
    if (state.topOpIndent !== null && indent === state.topOpIndent && trimmed.startsWith('-')) {
      if (!processTopOpLine(line, trimmed, state)) return { parsed: false, rows: [] }
      continue
    }
    if (state.inInsert && !processInsertChildLine(line, indent, state)) {
      return { parsed: false, rows: [] }
    }
  }
  state.flush()
  return { parsed: state.topOpIndent !== null, rows: state.rows }
}

export function verifyMigratedPatchRows(content, oldPkgName) {
  const trimmed = String(content || '').trim()
  let rows = []
  let parsed = false
  if (trimmed.startsWith('[')) {
    const doc = parseFlowDocument(trimmed)
    if (doc.ok && Array.isArray(doc.value)) {
      parsed = true
      for (const op of doc.value) {
        if (op && typeof op === 'object' && Array.isArray(op.insert)) {
          for (const r of op.insert) rows.push({ id: r?.id, name: r?.name })
        }
      }
    }
  } else {
    const res = extractBlockInsertRows(content)
    parsed = res.parsed
    rows = res.rows
  }
  const remainingOldRows = []
  for (let i = 0; i < rows.length; i += 1) {
    if (matchesOldModule(rows[i]?.name, oldPkgName)) {
      remainingOldRows.push({ index: i, name: rows[i].name })
    }
  }
  return { parsed, totalInsertRows: rows.length, remainingOldRows }
}

/**
 * 结构化迁移 cordis.patch.yml 顶层 insert 行身份（id / name），支持 JSON 数组、
 * 顶层全流式 YAML、块内流式 YAML 与块状 YAML（含引号键）；迁移后逐行复验全部 insert 行。
 */
export function migrateCordisPatch(rawYaml, oldPkgName, newPkgName, newBundleId) {
  const ctx = { oldPkgName, newPkgName, newBundleId, rowIdMap: {}, rewrittenNames: 0 }
  const flowContent = tryMigrateFlowDocument(rawYaml, ctx)
  if (flowContent !== null) {
    return {
      content: flowContent,
      rowIdMap: ctx.rowIdMap,
      rewrittenNames: ctx.rewrittenNames,
      verified: verifyMigratedPatchRows(flowContent, oldPkgName),
    }
  }

  const lines = rawYaml.split(/\r?\n/)
  let topOpIndent = null
  let inInsert = false
  const state = { rowDashIndent: null, rowFieldIndent: null }
  const updatedLines = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line
    const indent = line.length - line.trimStart().length
    if (topOpIndent === null && /^-\s+(?:[A-Za-z0-9_-]+|'[^']+'|"[^"]+"):/.test(trimmed)) {
      topOpIndent = indent
    }
    if (topOpIndent !== null && indent === topOpIndent && trimmed.startsWith('-')) {
      const flowLine = rewriteFlowInsertLine(line, ctx)
      if (flowLine !== null) {
        inInsert = false
        return flowLine
      }
      inInsert = QUOTED_INSERT_OP_RE.test(trimmed)
      state.rowDashIndent = null
      state.rowFieldIndent = null
      return line
    }
    return inInsert ? rewriteInsertBlockLine(line, indent, state, ctx) : line
  })
  const content = updatedLines.join('\n')
  return {
    content,
    rowIdMap: ctx.rowIdMap,
    rewrittenNames: ctx.rewrittenNames,
    verified: verifyMigratedPatchRows(content, oldPkgName),
  }
}

// ---- __ModuleLoader__.load({ ... }) 全量词法扫描迁移（无 120 字符窗口限制） ----

function skipJsTrivia(src, pos) {
  let i = pos
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      i += 1
    } else if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
    } else if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? src.length : end + 2
    } else {
      break
    }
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

function readTopLevelPropKey(src, pos) {
  const ch = src[pos]
  if (ch === "'" || ch === '"') {
    const end = scanJsStringEnd(src, pos)
    return { key: src.slice(pos + 1, end - 1), end }
  }
  const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(pos))
  return m ? { key: m[0], end: pos + m[0].length } : null
}

function inspectTopLevelKeyValue(src, pos, oldPkgName, state) {
  const keyInfo = readTopLevelPropKey(src, pos)
  if (!keyInfo) return null
  const afterKey = skipJsTrivia(src, keyInfo.end)
  if (src[afterKey] !== ':') return { nextPos: keyInfo.end, matchedColon: false }
  const valStart = skipJsTrivia(src, afterKey + 1)
  if (keyInfo.key === 'id') {
    state.idExprStart = valStart
    if (src[valStart] === "'" || src[valStart] === '"') {
      const valEnd = scanJsStringEnd(src, valStart)
      if (src.slice(valStart + 1, valEnd - 1) === oldPkgName) {
        state.matchSpan = { start: valStart, end: valEnd, quote: src[valStart] }
      }
    }
  }
  return { nextPos: afterKey + 1, matchedColon: true }
}

const OPEN_DELIMS = new Set(['{', '[', '('])
const CLOSE_DELIMS = new Set(['}', ']', ')'])
const QUOTE_CHARS = new Set(["'", '"', '`'])

function stepDelimiterChar(ch, i, ctx) {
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

function scanObjectForIdReplacement(src, braceStart, oldPkgName) {
  let i = braceStart + 1
  const ctx = { depth: 1, expectKey: true, idExprStart: -1, idExprEnd: -1, matchSpan: null }
  while (i < src.length && ctx.depth > 0) {
    i = skipJsTrivia(src, i)
    if (i >= src.length) break
    const ch = src[i]
    if (ctx.depth === 1 && ctx.expectKey && ch !== '`') {
      const hit = inspectTopLevelKeyValue(src, i, oldPkgName, ctx)
      if (hit) {
        i = hit.nextPos
        if (hit.matchedColon) ctx.expectKey = false
        continue
      }
    }
    if (QUOTE_CHARS.has(ch)) {
      i = scanJsStringEnd(src, i)
      continue
    }
    stepDelimiterChar(ch, i, ctx)
    i += 1
  }
  const idExpr =
    ctx.idExprStart >= 0 && ctx.idExprEnd > ctx.idExprStart
      ? src.slice(ctx.idExprStart, ctx.idExprEnd)
      : ''
  return {
    endPos: i,
    matchSpan: ctx.matchSpan,
    unmigratedIdExpr: !ctx.matchSpan && idExpr.includes(oldPkgName),
  }
}

/**
 * 全量词法扫描迁移 `window.__ModuleLoader__.load({ ... id: '<oldPkgName>' ... })`（无字符窗口上限）。
 */
export function migrateModuleLoaderId(rawJs, oldPkgName, newPkgName) {
  if (!oldPkgName) {
    return { content: rawJs, changed: false, hasLoaderCall: false, unmigratedLoaderCall: false }
  }
  const callRe = /window\.__ModuleLoader__\.load\s*\(/g
  const replacements = []
  let hasLoaderCall = false
  let unmigratedLoaderCall = false
  let m
  while ((m = callRe.exec(rawJs)) !== null) {
    hasLoaderCall = true
    const bracePos = skipJsTrivia(rawJs, m.index + m[0].length)
    if (rawJs[bracePos] !== '{') {
      if (rawJs.slice(bracePos, bracePos + 200).includes(oldPkgName)) unmigratedLoaderCall = true
      continue
    }
    const scan = scanObjectForIdReplacement(rawJs, bracePos, oldPkgName)
    if (scan.matchSpan) replacements.push(scan.matchSpan)
    else if (scan.unmigratedIdExpr) unmigratedLoaderCall = true
    callRe.lastIndex = Math.max(callRe.lastIndex, scan.endPos)
  }
  if (replacements.length === 0) {
    return { content: rawJs, changed: false, hasLoaderCall, unmigratedLoaderCall }
  }
  let content = rawJs
  for (let idx = replacements.length - 1; idx >= 0; idx -= 1) {
    const sp = replacements[idx]
    content = `${content.slice(0, sp.start)}${sp.quote}${newPkgName}${sp.quote}${content.slice(sp.end)}`
  }
  return { content, changed: true, hasLoaderCall, unmigratedLoaderCall }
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
