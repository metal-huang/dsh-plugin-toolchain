// DSH 0.4.0-rc.1 官方 tools.register 契约校验（与 core/tools/src/entries.ts & json-schema.ts 双向对齐）。
// - 接受空字符串 description（与官方一致），但以非阻断 warning 提示作者补全；
// - 严格拒绝保留名 `run_code`、同作用域重名、非正有限数 timeoutMs、非函数 presentationMeta、
//   以及 parameters/output.schema 中不符合官方 JSON Schema 子集的声明。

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

export function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isScalarOfType(type, value) {
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'integer') return Number.isInteger(value) && Number.isFinite(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'null') return value === null
  return false
}

function checkScalarConstraints(node, schemaType, path, violations) {
  const hasEnum = Object.hasOwn(node, 'enum')
  const enumValid =
    Array.isArray(node.enum) &&
    node.enum.length > 0 &&
    node.enum.every((v) => isScalarOfType(schemaType, v))
  if (hasEnum && !enumValid) {
    violations.push(`${path}.enum must be a non-empty array of ${schemaType} values`)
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
    violations.push(`${path}.properties must be an object of schemas`)
  } else if (hasProps) {
    for (const [key, child] of Object.entries(node.properties)) {
      validateSchemaNode(child, `${path}.properties.${key}`, violations, seen)
    }
  }
  if (Object.hasOwn(node, 'required')) {
    const req = node.required
    if (!Array.isArray(req) || req.some((k) => typeof k !== 'string')) {
      violations.push(`${path}.required must be an array of strings`)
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
    if (!CONSTRAINT_KEYWORDS.has(key) && !ANNOTATION_KEYWORDS.has(key)) {
      violations.push(`${path}.${key} is not a supported JSON Schema keyword`)
    }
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
  if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
    violations.push(`${path}.oneOf must be an array of at least two schemas`)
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
    violations.push(`${path} must be a schema object`)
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
    !isPlainObject(out) ||
    typeof out.render !== 'function' ||
    (out.presentationMeta !== undefined && typeof out.presentationMeta !== 'function')
  ) {
    throw new TypeError(
      `Tool "${name}" must declare "output: { schema, render, presentationMeta? }"`,
    )
  }
  assertSupportedJsonSchema(out.schema, `tool "${name}" output.schema`)
}

function assertToolParameters(def, name) {
  if (!isPlainObject(def.parameters)) {
    const hint = isPlainObject(def.inputSchema)
      ? ' (found legacy "inputSchema"; DSH expects "parameters")'
      : ''
    throw new TypeError(`Tool "${name}" requires an object "parameters" schema${hint}`)
  }
  assertObjectJsonSchema(def.parameters, `tool "${name}" parameters`)
}

/**
 * 校验单个工具定义是否符合 DSH 0.4.0-rc.1 官方注册契约；返回非阻断提示列表。
 */
export function assertOfficialToolDefinition(def, registeredNames = null) {
  if (!isPlainObject(def)) {
    throw new TypeError('tools.register requires a tool definition object')
  }
  if (typeof def.name !== 'string' || !def.name.trim()) {
    throw new TypeError('tools.register requires a non-empty string "name"')
  }
  const name = def.name.trim()
  if (name === RUN_CODE_NAME) {
    throw new Error(`Tool name "${RUN_CODE_NAME}" is reserved and cannot be registered`)
  }
  if (registeredNames && registeredNames.has(name)) {
    throw new Error(`Duplicate tool registration "${name}" in the same scope`)
  }
  if (typeof def.description !== 'string') {
    throw new TypeError(`Tool "${name}" requires a string "description"`)
  }
  assertToolParameters(def, name)
  if (typeof def.execute !== 'function') {
    throw new TypeError(`Tool "${name}" requires an "execute" function`)
  }
  if (
    def.timeoutMs !== undefined &&
    (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0)
  ) {
    throw new TypeError(`Tool "${name}" timeoutMs must be a positive finite number`)
  }
  assertToolOutput(def, name)

  const warnings = []
  if (def.description.trim() === '') {
    warnings.push({
      code: 'blank-tool-description',
      tool: name,
      detail: `Tool "${name}" has an empty description (accepted by DSH, but adding a concise description improves model tool selection).`,
    })
  }
  return warnings
}
