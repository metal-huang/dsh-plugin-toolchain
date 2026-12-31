// @ts-check
/**
 * Conventional Commits subject & commit-msg file validation.
 */

import { readFileSync } from 'node:fs'
import { createLogger } from './shared.mjs'

export const DEFAULT_COMMIT_TYPES = Object.freeze([
  'feat',
  'fix',
  'refactor',
  'docs',
  'test',
  'chore',
  'perf',
  'ci',
  'build',
  'style',
  'revert',
])

const GIT_GENERATED_RE = /^(Merge |Revert "|fixup! |squash! |amend! )/
const SUBJECT_SHAPE_RE = /^([a-z]+)(\([^)]*\))?!?: (.+)$/
const DEFAULT_MAX_LENGTH = 72

/**
 * Validate Conventional Commit shape, type, and description rules.
 * @param {string} subject
 * @param {readonly string[]} types
 * @returns {string[]}
 */
function checkSubjectShape(subject, types) {
  const match = SUBJECT_SHAPE_RE.exec(subject)
  if (match === null) return ['subject must look like `type(scope): description`']

  const problems = []
  const [, type, , description] = match
  if (!types.includes(type)) problems.push(`type "${type}" is not one of: ${types.join(', ')}`)
  if (description.trim().length === 0) problems.push('description is empty')
  if (description.endsWith('.')) problems.push('description must not end with a period')
  return problems
}

/**
 * Validate a commit subject line (or squash-merge PR title).
 * Returns an array of human-readable problem descriptions; empty means valid.
 *
 * @param {string} subject
 * @param {{
 *   allowGitGenerated?: boolean,
 *   types?: readonly string[],
 *   maxLength?: number,
 * }} [options]
 * @returns {string[]}
 */
export function validateCommitSubject(
  subject,
  { allowGitGenerated = true, types = DEFAULT_COMMIT_TYPES, maxLength = DEFAULT_MAX_LENGTH } = {},
) {
  if (typeof subject !== 'string' || subject.trim() === '') {
    return ['subject must not be empty']
  }
  if (allowGitGenerated && GIT_GENERATED_RE.test(subject)) return []

  const problems = checkSubjectShape(subject, types)
  if (maxLength > 0 && subject.length > maxLength) {
    problems.push(`subject is ${subject.length} chars, limit is ${maxLength}`)
  }
  return problems
}

/**
 * Validate a Git commit-msg file (stripping `#` comment lines and checking the first line).
 *
 * @param {string} msgFile
 * @param {{
 *   allowGitGenerated?: boolean,
 *   types?: readonly string[],
 *   maxLength?: number,
 *   silent?: boolean,
 * }} [opts]
 * @returns {{ ok: boolean, subject: string, problems: string[] }}
 */
export function checkCommitMsgFile(msgFile, opts = {}) {
  const {
    allowGitGenerated = true,
    types = DEFAULT_COMMIT_TYPES,
    maxLength = DEFAULT_MAX_LENGTH,
    silent = false,
  } = opts
  const logger = createLogger(silent)

  if (!msgFile) {
    const problems = ['commit message file path is required']
    logger.error('commit-msg failed: commit message file path is required')
    return { ok: false, subject: '', problems }
  }

  const lines = readFileSync(msgFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'))

  const subject = (lines[0] ?? '').trim()
  const problems = validateCommitSubject(subject, { allowGitGenerated, types, maxLength })

  if (problems.length > 0) {
    logger.error('commit-msg failed:')
    for (const problem of problems) logger.error(`  - ${problem}`)
    logger.error(`\nsubject: ${subject}`)
  }

  return { ok: problems.length === 0, subject, problems }
}
