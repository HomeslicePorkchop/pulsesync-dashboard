import { describe, expect, it } from 'vitest'
import { auditReport, AuditUnavailableError, unaccepted } from './firebase-cli-audit.ts'

describe('auditReport', () => {
  it('returns the report', () => {
    const report = { auditReportVersion: 2, vulnerabilities: {} }
    expect(auditReport(JSON.stringify(report))).toEqual(report)
  })

  it('says why npm failed, such as an unreachable registry', () => {
    const output = JSON.stringify({
      message:
        'request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED',
      error: { summary: '', detail: '' },
    })
    expect(() => auditReport(output)).toThrow(
      new AuditUnavailableError(
        'npm audit failed: request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED',
      ),
    )
  })

  it('shows the whole error when npm gives no reason', () => {
    expect(() => auditReport('{"error":{"code":"ENOLOCK"}}')).toThrow(/ENOLOCK/)
  })

  it.each(['', 'npm ERR! something'])('refuses output that isn’t JSON: %j', (output) => {
    expect(() => auditReport(output)).toThrow(AuditUnavailableError)
  })
})

describe('unaccepted', () => {
  const advisory = {
    id: 'GHSA-p96f-8xj2-g85p',
    package: 'tar',
    severity: 'critical',
    title: 'node-tar: something',
    url: 'https://github.com/advisories/GHSA-p96f-8xj2-g85p',
  }

  it('lists new advisories, then ones more severe than when accepted', () => {
    expect(
      unaccepted({
        added: [{ ...advisory, id: 'GHSA-new0-0000-0000', severity: 'low' }],
        escalated: [{ ...advisory, acceptedSeverity: 'moderate' }],
        gone: ['GHSA-gone-0000-0000'],
      }),
    ).toEqual([
      'GHSA-new0-0000-0000 (low) in tar: node-tar: something https://github.com/advisories/GHSA-p96f-8xj2-g85p',
      'GHSA-p96f-8xj2-g85p in tar is now critical, accepted as moderate: node-tar: something https://github.com/advisories/GHSA-p96f-8xj2-g85p',
    ])
  })

  it('lists nothing when everything is accepted, even if some went away', () => {
    expect(unaccepted({ added: [], escalated: [], gone: ['GHSA-gone-0000-0000'] })).toEqual([])
  })
})
