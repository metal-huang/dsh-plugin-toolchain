// 结构化迁移 cordis.patch.yml（支持 JSON 数组、流式 YAML 与块状 YAML，保留嵌套 config 与注释）
// 以及按 exports["./client"] / dsh.client 识别客户端入口路径。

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

function rewriteJsonInsertRow(row, ctx) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return
  if (typeof row.id === 'string') row.id = rewriteIdValue(row.id, ctx)
  if (typeof row.name === 'string') {
    const res = rewriteNameValue(row.name, ctx)
    row.name = res.value
    if (res.changed) ctx.rewrittenNames += 1
  }
}

function tryMigrateJsonPatch(rawYaml, ctx) {
  const trimmed = rawYaml.trim()
  if (!trimmed.startsWith('[')) return null
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  for (const op of parsed) {
    if (!op || typeof op !== 'object' || !Array.isArray(op.insert)) continue
    for (const row of op.insert) rewriteJsonInsertRow(row, ctx)
  }
  return {
    content: JSON.stringify(parsed, null, 2) + '\n',
    rowIdMap: ctx.rowIdMap,
    rewrittenNames: ctx.rewrittenNames,
  }
}

function splitTopLevelFlowItems(inner) {
  const items = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '{' || ch === '[') {
      depth += 1
    } else if (ch === '}' || ch === ']') {
      depth -= 1
    } else if (ch === ',' && depth === 0) {
      items.push(inner.slice(start, i))
      start = i + 1
    }
  }
  items.push(inner.slice(start))
  return items
}

function rewriteFlowEntry(entry, ctx) {
  const idMatch = /^(\s*['"]?id['"]?\s*:\s*)(['"]?)([^'"\s,}]+)\2(\s*)$/.exec(entry)
  if (idMatch) {
    const [, head, q, oldId, tail] = idMatch
    const nextId = rewriteIdValue(oldId, ctx)
    return `${head}${q}${nextId}${q}${tail}`
  }
  const nameMatch = /^(\s*['"]?name['"]?\s*:\s*)(['"]?)([^'"\s,}]+)\2(\s*)$/.exec(entry)
  if (nameMatch) {
    const [, head, q, oldMod, tail] = nameMatch
    const res = rewriteNameValue(oldMod, ctx)
    if (res.changed) ctx.rewrittenNames += 1
    const quote = q || "'"
    return res.changed ? `${head}${quote}${res.value}${quote}${tail}` : entry
  }
  return entry
}

function rewriteSingleFlowObject(objText, ctx) {
  const m = /^(\s*\{)([\s\S]*)(\}\s*)$/.exec(objText)
  if (!m) return objText
  const rewritten = splitTopLevelFlowItems(m[2])
    .map((part) => rewriteFlowEntry(part, ctx))
    .join(',')
  return `${m[1]}${rewritten}${m[3]}`
}

function rewriteFlowInsertArray(line, ctx) {
  const m = /^(\s*-\s*insert:\s*\[)([\s\S]*)(\]\s*(?:#.*)?)$/.exec(line)
  if (!m) return null
  const rewritten = splitTopLevelFlowItems(m[2])
    .map((item) => rewriteSingleFlowObject(item, ctx))
    .join(',')
  return `${m[1]}${rewritten}${m[3]}`
}

function rewriteBlockRowLine(line, ctx) {
  const flowRow = /^(\s*-\s*)(\{[\s\S]*\})(\s*(?:#.*)?)$/.exec(line)
  if (flowRow) {
    return `${flowRow[1]}${rewriteSingleFlowObject(flowRow[2], ctx)}${flowRow[3]}`
  }
  const idMatch = line.match(/^(\s*-?\s*id:\s*)(['"]?)([^\s'"#]+)\2(\s*(?:#.*)?)$/)
  if (idMatch) {
    const [, head, quote, oldId, tail] = idMatch
    const nextId = rewriteIdValue(oldId, ctx)
    return `${head}${quote}${nextId}${quote}${tail}`
  }
  const nameMatch = line.match(/^(\s*-?\s*name:\s*)(['"]?)([^\s'"#]+)\2(\s*(?:#.*)?)$/)
  if (nameMatch) {
    const [, head, quote, oldMod, tail] = nameMatch
    const res = rewriteNameValue(oldMod, ctx)
    if (res.changed) ctx.rewrittenNames += 1
    const q = quote || "'"
    return res.changed ? `${head}${q}${res.value}${q}${tail}` : line
  }
  return line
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
  if (state.rowFieldIndent === null && /^\s*(?:id|name):/.test(line)) {
    state.rowFieldIndent = indent
  }
  if (state.rowFieldIndent !== null && indent > state.rowFieldIndent) return line
  return rewriteBlockRowLine(line, ctx)
}

/**
 * 结构化迁移 cordis.patch.yml 顶层 insert 行身份（id / name），支持 JSON 数组、
 * 单行/流式 YAML 与块状 YAML；嵌套在 config 内的键原样保留。
 */
export function migrateCordisPatch(rawYaml, oldPkgName, newPkgName, newBundleId) {
  const ctx = { oldPkgName, newPkgName, newBundleId, rowIdMap: {}, rewrittenNames: 0 }
  const jsonResult = tryMigrateJsonPatch(rawYaml, ctx)
  if (jsonResult) return jsonResult

  const lines = rawYaml.split(/\r?\n/)
  let topOpIndent = null
  let inInsert = false
  const state = { rowDashIndent: null, rowFieldIndent: null }
  const updatedLines = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line
    const indent = line.length - line.trimStart().length
    if (topOpIndent === null && /^-\s+[A-Za-z0-9_-]+:/.test(trimmed)) topOpIndent = indent
    if (topOpIndent !== null && indent === topOpIndent && trimmed.startsWith('-')) {
      const flowLine = rewriteFlowInsertArray(line, ctx)
      if (flowLine !== null) {
        inInsert = false
        return flowLine
      }
      inInsert = /^-\s*insert:\s*(?:#.*)?$/.test(trimmed)
      state.rowDashIndent = null
      state.rowFieldIndent = null
      return line
    }
    return inInsert ? rewriteInsertBlockLine(line, indent, state, ctx) : line
  })
  return {
    content: updatedLines.join('\n'),
    rowIdMap: ctx.rowIdMap,
    rewrittenNames: ctx.rewrittenNames,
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
