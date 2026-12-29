// DSH 0.4.0-rc.1 官方 tools.register 契约校验（1:1 对齐 core/tools/src/entries.ts、json-schema.ts 与 util/values）：
// - 注册硬条件：output { schema, render, presentationMeta? } + assertSupportedJsonSchema(output.schema)
//   （含无损 JSON 校验：纯普通对象/稠密数组/禁 -0/NaN/undefined/Date/稀疏数组）、timeoutMs 正有限数、禁保留名 run_code、禁同作用域重名；
// - parameters：与官方注册行为一致接受 `{}` 与含 `minLength` 等非子集关键字的对象（仅记非阻断 warning，不误杀注册），
//   仅拒绝缺失 `parameters` 或误用旧 `inputSchema`；空字符串 `description: ""` 同样接受并记非阻断 warning。

const RUN_CODE_NAME = 'run_code'
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const CONSTRAINT_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])
const ONE_OF_SIBLING_KEYWORDS = [
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
]
const TYPE_SPECIFIC_KEYWORDS = {
  properties: ['object'],
  required: ['object'],
  additionalProperties: ['object'],
  items: ['array'],
  enum: ['string', 'number', 'integer', 'boolean', 'null'],
  const: ['string', 'number', 'integer', 'boolean', 'null'],
}

function hasIntrinsicConstructor(prototype, name) {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor')
  const ctor = descriptor?.value
  if (typeof ctor !== 'function') return false
  try {
    return (
      ctor.name === name &&
      ctor.prototype === prototype &&
      Function.prototype.toString.call(ctor) ===
        Function.prototype.toString.call(name === 'Array' ? Array : Object)
    )
  } catch {
    return false
  }
}

function isIntrinsicObjectPrototype(value) {
  return (
    value === Object.prototype ||
    (Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object'))
  )
}

function hasPlainObjectPrototype(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const proto = Object.getPrototypeOf(value)
    return proto === null || (typeof proto === 'object' && isIntrinsicObjectPrototype(proto))
  } catch {
    return false
  }
}

function hasPlainArrayPrototype(value) {
  try {
    const proto = Object.getPrototypeOf(value)
    if (proto === Array.prototype) return true
    if (!Array.isArray(proto) || !hasIntrinsicConstructor(proto, 'Array')) return false
    const objProto = Object.getPrototypeOf(proto)
    return typeof objProto === 'object' && objProto !== null && isIntrinsicObjectPrototype(objProto)
  } catch {
    return false
  }
}

function hasOnlyEnumerableStringKeys(value) {
  try {
    return Reflect.ownKeys(value).every(
      (key) => typeof key === 'string' && Object.prototype.propertyIsEnumerable.call(value, key),
    )
  } catch {
    return false
  }
}

export function isPlainObject(value) {
  return hasPlainObjectPrototype(value) && hasOnlyEnumerableStringKeys(value)
}

export function isPlainJsonArray(value) {
  if (!Array.isArray(value)) return false
  try {
    if (!hasPlainArrayPrototype(value) || Reflect.ownKeys(value).length !== value.length + 1) {
      return false
    }
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) return false
    }
    return true
  } catch {
    return false
  }
}

function isJsonNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

function isLosslessJsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return isJsonNumber(value)
  if (typeof value !== 'object' || ancestors.has(value)) return false
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return isPlainJsonArray(value) && value.every((item) => isLosslessJsonValue(item, ancestors))
    }
    if (!isPlainObject(value)) return false
    return Object.keys(value).every((k) => isLosslessJsonValue(value[k], ancestors))
  } catch {
    return false
  } finally {
    ancestors.delete(value)
  }
}

function isScalarOfType(type, value) {
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return isJsonNumber(value)
  if (type === 'integer') return isJsonNumber(value) && Number.isInteger(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'null') return value === null
  return false
}

function checkScalarConstraints(node, schemaType, path, violations) {
  const hasEnum = Object.hasOwn(node, 'enum')
  const enumValid =
    isPlainJsonArray(node.enum) &&
    node.enum.length > 0 &&
    node.enum.every((v) => isScalarOfType(schemaType, v))
  if (hasEnum && !enumValid) {
    violations.push(`${path}.enum must be a non-empty dense array of ${schemaType} values`)
  }
  if (!Object.hasOwn(node, 'const')) return
  if (!isScalarOfType(schemaType, node.const)) {
    violations.push(`${path}.const must be a ${schemaType} value`)
  } else if (hasEnum && enumValid && !node.enum.includes(node.const)) {
    violations.push(`${path}.const must be one of ${path}.enum`)
  }
}

function checkObjectKeywords(node, path, violations, seen) {
  const hasProps = Object.hasOwn(node, 'properties')
  if (hasProps && !isPlainObject(node.properties)) {
    violations.push(`${path}.properties must be a plain object of schemas`)
  } else if (hasProps) {
    for (const [key, child] of Object.entries(node.properties)) {
      validateSchemaNode(child, `${path}.properties.${key}`, violations, seen)
    }
  }
  if (Object.hasOwn(node, 'required')) {
    const req = node.required
    if (!isPlainJsonArray(req) || req.some((k) => typeof k !== 'string')) {
      violations.push(`${path}.required must be a dense array of strings`)
    } else {
      const declared = isPlainObject(node.properties) ? node.properties : {}
      for (const k of req) {
        if (!Object.hasOwn(declared, k)) {
          violations.push(`${path}.required names "${k}" which is not in properties`)
        }
      }
    }
  }
  if (
    Object.hasOwn(node, 'additionalProperties') &&
    typeof node.additionalProperties !== 'boolean'
  ) {
    violations.push(`${path}.additionalProperties must be a boolean`)
  }
}

function checkNodeKeywords(node, path, violations) {
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.has(key)) continue
    if (ANNOTATION_KEYWORDS.has(key)) {
      if (!isLosslessJsonValue(node[key])) {
        violations.push(`${path}.${key} annotation must be lossless JSON data`)
      }
      continue
    }
    violations.push(`${path}.${key} is not a supported JSON Schema keyword`)
  }
  if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') {
    violations.push(`${path}.description must be a string`)
  }
  if (Object.hasOwn(node, 'title') && typeof node.title !== 'string') {
    violations.push(`${path}.title must be a string`)
  }
}

function checkOneOfBranch(node, path, violations, seen) {
  for (const key of ONE_OF_SIBLING_KEYWORDS) {
    if (Object.hasOwn(node, key)) violations.push(`${path}.${key} is not supported beside oneOf`)
  }
  if (!isPlainJsonArray(node.oneOf) || node.oneOf.length < 2) {
    violations.push(`${path}.oneOf must be a dense array of at least two schemas`)
    return
  }
  for (let i = 0; i < node.oneOf.length; i += 1) {
    validateSchemaNode(node.oneOf[i], `${path}.oneOf[${i}]`, violations, seen)
  }
}

function checkTypedBranch(node, path, violations, seen) {
  if (typeof node.type !== 'string' || !SCHEMA_TYPES.has(node.type)) {
    violations.push(`${path}.type must be one of ${[...SCHEMA_TYPES].join('/')}`)
    return
  }
  for (const [key, allowed] of Object.entries(TYPE_SPECIFIC_KEYWORDS)) {
    if (Object.hasOwn(node, key) && !allowed.includes(node.type)) {
      violations.push(`${path}.${key} is not supported on type "${node.type}"`)
    }
  }
  if (node.type === 'object') checkObjectKeywords(node, path, violations, seen)
  else if (node.type === 'array' && Object.hasOwn(node, 'items')) {
    validateSchemaNode(node.items, `${path}.items`, violations, seen)
  } else if (node.type !== 'object' && node.type !== 'array') {
    checkScalarConstraints(node, node.type, path, violations)
  }
}

function validateSchemaNode(node, path, violations, seen) {
  if (!isPlainObject(node)) {
    violations.push(`${path} must be a plain schema object`)
    return
  }
  if (seen.has(node)) {
    violations.push(`${path} is circular`)
    return
  }
  seen.add(node)
  try {
    checkNodeKeywords(node, path, violations)
    const hasType = Object.hasOwn(node, 'type')
    const hasOneOf = Object.hasOwn(node, 'oneOf')
    if (hasType && hasOneOf) {
      violations.push(`${path} cannot declare both type and oneOf`)
      return
    }
    if (hasOneOf) {
      checkOneOfBranch(node, path, violations, seen)
      return
    }
    if (hasType) {
      checkTypedBranch(node, path, violations, seen)
      return
    }
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`)
    }
  } finally {
    seen.delete(node)
  }
}

export function assertSupportedJsonSchema(schema, label = 'schema') {
  const violations = []
  validateSchemaNode(schema, label, violations, new Set())
  if (violations.length > 0) {
    throw new TypeError(`Unsupported JSON schema (${label}): ${violations.join('; ')}`)
  }
}

export function assertObjectJsonSchema(schema, label = 'parameters') {
  const violations = []
  validateSchemaNode(schema, label, violations, new Set())
  if (violations.length === 0 && (!isPlainObject(schema) || schema.type !== 'object')) {
    violations.push(`${label}.type must be "object"`)
  }
  if (violations.length > 0) {
    throw new TypeError(`Unsupported JSON schema (${label}): ${violations.join('; ')}`)
  }
}

function assertToolOutput(def, name) {
  const out = def.output
  if (
    !out ||
    typeof out !== 'object' ||
    typeof out.render !== 'function' ||
    (out.presentationMeta !== undefined && typeof out.presentationMeta !== 'function')
  ) {
    throw new TypeError(
      `Tool "${name}" must declare "output: { schema, render, presentationMeta? }"`,
    )
  }
  assertSupportedJsonSchema(out.schema, `tool "${name}" output.schema`)
}

function checkToolParameters(def, name, warnings) {
  const isObjectParam = Boolean(
    def.parameters && typeof def.parameters === 'object' && !Array.isArray(def.parameters),
  )
  if (!isObjectParam) {
    const hasLegacyInput = Boolean(
      def.inputSchema && typeof def.inputSchema === 'object' && !Array.isArray(def.inputSchema),
    )
    const hint = hasLegacyInput ? ' (found legacy "inputSchema"; DSH expects "parameters")' : ''
    throw new TypeError(`Tool "${name}" requires an object "parameters" schema${hint}`)
  }
  // 与官方 entries.ts 一致：注册时不强拦 `{}`、非普通对象或额外 JSON Schema 约束（如 minLength），仅输出非阻断提示。
  try {
    assertObjectJsonSchema(def.parameters, `tool "${name}" parameters`)
  } catch (err) {
    warnings.push({
      code: 'parameters-schema-subset',
      tool: name,
      detail: err?.message || String(err),
    })
  }
}

function assertToolNameAndTimeout(def, registeredNames, warnings) {
  if (typeof def.name !== 'string' || !def.name.trim()) {
    throw new TypeError('tools.register requires a non-empty string "name"')
  }
  const name = def.name
  if (name !== name.trim()) {
    warnings.push({
      code: 'whitespace-tool-name',
      tool: name,
      detail: `Tool name ${JSON.stringify(name)} contains leading or trailing whitespace.`,
    })
  }
  if (name === RUN_CODE_NAME) {
    throw new Error(`Tool name "${RUN_CODE_NAME}" is reserved and cannot be registered`)
  }
  if (registeredNames && registeredNames.has(name)) {
    throw new Error(`Duplicate tool registration "${name}" in the same scope`)
  }
  if (
    def.timeoutMs !== undefined &&
    (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0)
  ) {
    throw new TypeError(`Tool "${name}" timeoutMs must be a positive finite number`)
  }
  return name
}

/**
 * 校验单个工具定义是否符合 DSH 0.4.0-rc.1 官方注册契约；返回非阻断提示列表。
 */
export function assertOfficialToolDefinition(def, registeredNames = null) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw new TypeError('tools.register requires a tool definition object')
  }
  const warnings = []
  const name = assertToolNameAndTimeout(def, registeredNames, warnings)
  if (typeof def.description !== 'string') {
    throw new TypeError(`Tool "${name}" requires a string "description"`)
  }
  checkToolParameters(def, name, warnings)
  if (typeof def.execute !== 'function') {
    throw new TypeError(`Tool "${name}" requires an "execute" function`)
  }
  assertToolOutput(def, name)

  if (def.description.trim() === '') {
    warnings.push({
      code: 'blank-tool-description',
      tool: name,
      detail: `Tool "${name}" has an empty description (accepted by DSH, but adding a concise description improves model tool selection).`,
    })
  }
  return warnings
}
