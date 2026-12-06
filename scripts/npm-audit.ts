// Reads `npm audit --json` reports and compares their advisories with a list
// of known ones (see scripts/firebase-cli-audit.ts). Anything that doesn't look
// like the report this expects throws, so a changed format can't pass as a
// clean audit.

export interface Advisory {
  /** The GitHub advisory ID, e.g. GHSA-p96f-8xj2-g85p. */
  id: string
  /** The package the advisory is about. */
  package: string
  severity: string
  title: string
  url: string
}

export interface KnownAdvisory {
  package: string
  /** Its severity when it was accepted: a higher one makes it new again. */
  severity: string
  /** Why it's accepted. */
  note: string
}

/** Known advisories by ID, as in tools/firebase/audit-known.json. */
export type KnownAdvisories = Record<string, KnownAdvisory>

const severities = ['info', 'low', 'moderate', 'high', 'critical']
const advisoryUrl = /\/(GHSA(?:-[0-9a-z]{4}){3})$/

export class AuditFormatError extends Error {}

function fail(message: string, value: unknown): never {
  throw new AuditFormatError(`${message}: ${JSON.stringify(value)?.slice(0, 300)}`)
}

/**
 * The advisories in an `npm audit --json` report (auditReportVersion 2), once
 * each. A package affected only through another one lists that package's name
 * instead of an advisory, so it adds nothing.
 */
export function advisories(report: unknown): Advisory[] {
  const { auditReportVersion, vulnerabilities, metadata } = (report ?? {}) as {
    auditReportVersion?: unknown
    vulnerabilities?: unknown
    metadata?: { vulnerabilities?: { total?: unknown } }
  }
  if (typeof report !== 'object' || report === null || auditReportVersion !== 2) {
    fail('Not an npm audit report (version 2)', report)
  }
  if (typeof vulnerabilities !== 'object' || vulnerabilities === null) {
    fail('No vulnerabilities in the npm audit report', report)
  }
  const found = new Map<string, Advisory>()
  for (const vulnerability of Object.values(vulnerabilities)) {
    const via = (vulnerability as { via?: unknown }).via
    if (!Array.isArray(via)) fail('A vulnerability without "via"', vulnerability)
    for (const entry of via) {
      if (typeof entry === 'string') continue
      const { name, severity, title, url } = (entry ?? {}) as Record<string, unknown>
      const id = typeof url === 'string' ? advisoryUrl.exec(url)?.[1] : undefined
      if (!id || typeof name !== 'string' || !severities.includes(severity as string)) {
        fail('An advisory without a GHSA URL, package or severity', entry)
      }
      found.set(id, {
        id,
        package: name,
        severity: severity as string,
        title: String(title),
        url: url as string,
      })
    }
  }
  const total = metadata?.vulnerabilities?.total
  if (typeof total !== 'number' || (total > 0 && found.size === 0)) {
    fail(`npm counted ${String(total)} vulnerable packages but no advisories were read`, metadata)
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** The known advisories from tools/firebase/audit-known.json's contents. */
export function knownAdvisories(file: unknown): KnownAdvisories {
  const known = (file as { advisories?: unknown } | null)?.advisories
  if (typeof known !== 'object' || known === null) fail('No "advisories" object', file)
  for (const [id, entry] of Object.entries(known)) {
    const { package: name, severity, note } = (entry ?? {}) as Record<string, unknown>
    if (
      typeof name !== 'string' ||
      !severities.includes(severity as string) ||
      typeof note !== 'string' ||
      note.trim() === ''
    ) {
      fail(`Known advisory ${id} needs a package, severity and note`, entry)
    }
  }
  return known as KnownAdvisories
}

export interface Comparison {
  /** Reported but not known. */
  added: Advisory[]
  /** Known, but now reported at a higher severity than when accepted. */
  escalated: (Advisory & { acceptedSeverity: string })[]
  /** Known but no longer reported. */
  gone: string[]
}

export function compare(found: Advisory[], known: KnownAdvisories): Comparison {
  const foundIds = new Set(found.map((advisory) => advisory.id))
  const rank = (severity: string) => severities.indexOf(severity)
  return {
    added: found.filter((advisory) => !Object.hasOwn(known, advisory.id)),
    escalated: found.flatMap((advisory) => {
      if (!Object.hasOwn(known, advisory.id)) return []
      const acceptedSeverity = known[advisory.id].severity
      return rank(advisory.severity) > rank(acceptedSeverity)
        ? [{ ...advisory, acceptedSeverity }]
        : []
    }),
    gone: Object.keys(known)
      .filter((id) => !foundIds.has(id))
      .sort(),
  }
}
