// 7 个只读 DSH Agent 工具的静态 JSON Schema 定义（入参与出参契约）。
import { AUDIT_OUTPUT_SCHEMA, SECURITY_SUMMARY_SCHEMA } from './audit-tool.mjs'
import { PLAN_TOOL_OUTPUT_SCHEMAS } from './adapters/plan-tools.mjs'

export const NULLABLE_STRING = { oneOf: [{ type: 'string' }, { type: 'null' }] }

export const CHECK_ITEM_SCHEMA = (statuses) => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: statuses },
    name: { type: 'string' },
    detail: { type: 'string' },
    fix: { type: 'string' },
  },
  required: ['status', 'name', 'detail', 'fix'],
})

export const MANIFEST_OBJECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: NULLABLE_STRING,
    version: NULLABLE_STRING,
    enginesDsh: NULLABLE_STRING,
    enginesNode: NULLABLE_STRING,
    hasBundle: { type: 'boolean' },
    patchPath: NULLABLE_STRING,
    patchExists: { type: 'boolean' },
    hasClient: { type: 'boolean' },
    clientEntry: NULLABLE_STRING,
    clientExists: { type: 'boolean' },
    testedOn: { type: 'array', items: { type: 'string' } },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'name',
    'version',
    'enginesDsh',
    'enginesNode',
    'hasBundle',
    'patchPath',
    'patchExists',
    'hasClient',
    'clientEntry',
    'clientExists',
    'testedOn',
    'issues',
  ],
}

export const TOOL_PARAMETER_SCHEMAS = Object.freeze({
  dsh_toolchain_diagnose: {
    type: 'object',
    additionalProperties: false,
    properties: {
      profileDir: {
        type: 'string',
        description: 'Non-empty path to the target DSH profile directory.',
      },
      plugin: { type: 'string', description: 'Optional plugin package name to inspect.' },
      dshCli: { type: 'string', description: 'Optional dsh CLI command or path.' },
      dump: {
        type: 'boolean',
        description: 'Also run async read-only `dsh --dump-config` (default false).',
      },
    },
    required: ['profileDir'],
  },
  dsh_toolchain_publish_check: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dir: {
        type: 'string',
        description: 'Target plugin package directory (defaults to session cwd when available).',
      },
    },
  },
  dsh_toolchain_compat: {
    type: 'object',
    additionalProperties: false,
    properties: {
      mode: {
        type: 'string',
        enum: ['manifest', 'runtime'],
        description:
          'Inspection mode: "manifest" (default, pure FS) or "runtime" (async CLI probe).',
      },
      dir: {
        type: 'string',
        description:
          'Plugin package directory for mode="manifest" (defaults to session cwd when available).',
      },
      dshCli: {
        type: 'string',
        description: 'Optional dsh CLI command or path for mode="runtime".',
      },
    },
  },
  dsh_toolchain_preflight: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dir: {
        type: 'string',
        description:
          'Target directory containing node_modules (defaults to session cwd when available).',
      },
    },
  },
  dsh_toolchain_audit_package: {
    type: 'object',
    additionalProperties: false,
    properties: {
      packageSpec: {
        type: 'string',
        description:
          'Remote npm package spec (e.g. "dsh-ops" or "@scope/pkg@1.2.3"). Mutually exclusive with dir.',
      },
      dir: {
        type: 'string',
        description: 'Local plugin directory to audit. Mutually exclusive with packageSpec.',
      },
      depsTree: {
        type: 'boolean',
        description:
          'Recursively inspect transitive preinstall/install/postinstall hooks via static packument GETs (default false).',
      },
      registry: {
        type: 'string',
        description:
          'Optional npm registry URL (https:// or loopback http://127.0.0.1|localhost only; defaults to https://registry.npmjs.org).',
      },
      timeoutMs: {
        type: 'integer',
        description: 'Request timeout budget in milliseconds (1000..60000, default 15000).',
      },
    },
  },
})

export const TOOL_OUTPUT_SCHEMAS = Object.freeze({
  dsh_toolchain_diagnose: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      isProfileDir: { type: 'boolean' },
      resolvedDir: { type: 'string' },
      plugin: NULLABLE_STRING,
      issueCount: { type: 'integer' },
      noteCount: { type: 'integer' },
      issues: { type: 'array', items: { type: 'string' } },
      notes: { type: 'array', items: { type: 'string' } },
      checks: { type: 'array', items: CHECK_ITEM_SCHEMA(['ok', 'warn', 'bad']) },
      dshVersion: NULLABLE_STRING,
      dumpStatus: {
        type: 'string',
        enum: ['not_requested', 'ok', 'warnings', 'skipped', 'failed', 'unavailable'],
      },
      dumpReason: NULLABLE_STRING,
      dumpWarnings: { type: 'array', items: { type: 'string' } },
      summary: { type: 'string' },
    },
    required: [
      'ok',
      'isProfileDir',
      'resolvedDir',
      'plugin',
      'issueCount',
      'noteCount',
      'issues',
      'notes',
      'checks',
      'dshVersion',
      'dumpStatus',
      'dumpReason',
      'dumpWarnings',
      'summary',
    ],
  },
  dsh_toolchain_publish_check: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      resolvedDir: { type: 'string' },
      mode: { type: 'string', const: 'static' },
      packSkippedNote: { type: 'string' },
      errorCount: { type: 'integer' },
      warningCount: { type: 'integer' },
      errors: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
      checks: { type: 'array', items: CHECK_ITEM_SCHEMA(['ok', 'warn', 'error']) },
      security: SECURITY_SUMMARY_SCHEMA,
      summary: { type: 'string' },
    },
    required: [
      'ok',
      'resolvedDir',
      'mode',
      'packSkippedNote',
      'errorCount',
      'warningCount',
      'errors',
      'warnings',
      'checks',
      'security',
      'summary',
    ],
  },
  dsh_toolchain_audit_package: AUDIT_OUTPUT_SCHEMA,
  dsh_toolchain_compat: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string', const: 'manifest' },
          verdict: { type: 'string', enum: ['OK', 'INVALID_MANIFEST'] },
          summary: { type: 'string' },
          resolvedDir: { type: 'string' },
          manifest: MANIFEST_OBJECT_SCHEMA,
        },
        required: ['ok', 'mode', 'verdict', 'summary', 'resolvedDir', 'manifest'],
      },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string', const: 'runtime' },
          verdict: {
            type: 'string',
            enum: ['OK', 'COMPATIBLE_UNTESTED', 'UNSUPPORTED', 'UNKNOWN', 'UNAVAILABLE'],
          },
          summary: { type: 'string' },
          dshCli: NULLABLE_STRING,
          cliSource: { type: 'string', enum: ['explicit', 'env', 'path', 'none'] },
          version: NULLABLE_STRING,
          capabilities: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hasDumpConfig: { type: 'boolean' },
              hasDumpConfigSchema: { type: 'boolean' },
              hasPluginCommand: { type: 'boolean' },
              enginesRange: { type: 'string' },
              testedOn: { type: 'array', items: { type: 'string' } },
              satisfiesRange: { type: 'boolean' },
            },
            required: [
              'hasDumpConfig',
              'hasDumpConfigSchema',
              'hasPluginCommand',
              'enginesRange',
              'testedOn',
              'satisfiesRange',
            ],
          },
        },
        required: [
          'ok',
          'mode',
          'verdict',
          'summary',
          'dshCli',
          'cliSource',
          'version',
          'capabilities',
        ],
      },
    ],
  },
  dsh_toolchain_preflight: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'string', enum: ['ok', 'mismatch', 'skipped_no_node_modules'] },
      checked: { type: 'boolean' },
      resolvedDir: { type: 'string' },
      platform: { type: 'string' },
      hasNodeModules: { type: 'boolean' },
      problemCount: { type: 'integer' },
      problems: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string' },
            pkg: { type: 'string' },
            detail: { type: 'string' },
          },
          required: ['type', 'pkg', 'detail'],
        },
      },
      summary: { type: 'string' },
    },
    required: [
      'ok',
      'status',
      'checked',
      'resolvedDir',
      'platform',
      'hasNodeModules',
      'problemCount',
      'problems',
      'summary',
    ],
  },
  ...PLAN_TOOL_OUTPUT_SCHEMAS,
})
