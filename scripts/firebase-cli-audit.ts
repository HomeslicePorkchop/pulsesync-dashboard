// Audits the pinned Firebase CLI in tools/firebase against the advisories
// accepted in tools/firebase/audit-known.json. Used by `npm run
// audit:firebase-cli` (the Firebase CLI audit workflow) and `npm run deploy`.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { advisories, compare, knownAdvisories, type Comparison } from './npm-audit.ts'

const dir = 'tools/firebase'
export const knownFile = `${dir}/audit-known.json`

export class AuditUnavailableError extends Error {}

/**
 * `npm audit --json`'s output for tools/firebase. Settings that would change
 * what's audited are fixed on the command line, which beats any .npmrc or
 * NPM_CONFIG_* variable: the lockfile's tree (what `npm ci` installs; nothing
 * is installed here) including optional packages, the public registry, and TLS
 * checks. npm exits non-zero when it finds anything, so that's not an error.
 */
function audit(): string {
  try {
    return execFileSync(
      'npm',
      [
        'audit',
        '--prefix',
        dir,
        '--json',
        '--package-lock-only',
        '--include=optional',
        '--registry=https://registry.npmjs.org/',
        '--strict-ssl=true',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (error) {
    const { stdout, stderr, message } = error as {
      stdout?: string
      stderr?: string
      message?: string
    }
    if (stdout?.trim()) return stdout
    const reason = stderr?.trim() || message || String(error)
    throw new AuditUnavailableError(`npm audit didn't run: ${reason.split('\n')[0]}`)
  }
}

/**
 * The report in npm audit's output. Throws AuditUnavailableError when npm
 * printed an error (such as the registry being unreachable) or no JSON;
 * whether a report is one it understands is for advisories() to say.
 */
export function auditReport(output: string): unknown {
  let report: unknown
  try {
    report = JSON.parse(output)
  } catch {
    throw new AuditUnavailableError(`npm audit printed no report: ${output.slice(0, 300)}`)
  }
  const { error, message } = (report ?? {}) as {
    error?: { summary?: unknown; detail?: unknown }
    message?: unknown
  }
  if (error) {
    const reason = [message, error.summary, error.detail].filter((part) => part).join(' ')
    throw new AuditUnavailableError(`npm audit failed: ${reason || JSON.stringify(report)}`)
  }
  return report
}

/**
 * The comparison, plus how many advisories were found. Throws
 * AuditUnavailableError when npm audit couldn't produce a report, and
 * AuditFormatError for one it doesn't understand or a malformed known list.
 */
export function auditFirebaseCli(): Comparison & { found: number } {
  const known = knownAdvisories(JSON.parse(readFileSync(knownFile, 'utf8')))
  const found = advisories(auditReport(audit()))
  return { ...compare(found, known), found: found.length }
}

/** One line per advisory that needs a decision: new, or more severe than when accepted. */
export function unaccepted({ added, escalated }: Comparison): string[] {
  return [
    ...added.map(
      (advisory) =>
        `${advisory.id} (${advisory.severity}) in ${advisory.package}: ${advisory.title} ${advisory.url}`,
    ),
    ...escalated.map(
      (advisory) =>
        `${advisory.id} in ${advisory.package} is now ${advisory.severity}, accepted as ${advisory.acceptedSeverity}: ${advisory.title} ${advisory.url}`,
    ),
  ]
}
