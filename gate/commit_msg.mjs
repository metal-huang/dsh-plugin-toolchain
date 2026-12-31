/** commit-msg gate — delegated to versioned dsh-plugin-gate-kit. */
import { checkCommitMsgFile } from 'dsh-plugin-gate-kit'

const file = process.argv[2]
if (file === undefined) {
  console.error('usage: node gate/commit_msg.mjs <commit-msg-file>')
  process.exit(1)
}
const { ok } = checkCommitMsgFile(file)
if (!ok) process.exit(1)
