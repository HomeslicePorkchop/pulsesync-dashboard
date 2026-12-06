import { describe, expect, it } from 'vitest'
import {
  advisories,
  AuditFormatError,
  compare,
  knownAdvisories,
  type KnownAdvisories,
} from './npm-audit.ts'

const tarAdvisory = {
  source: 1,
  name: 'tar',
  dependency: 'tar',
  title: 'node-tar: something',
  url: 'https://github.com/advisories/GHSA-p96f-8xj2-g85p',
  severity: 'moderate',
  range: '<=8.0.1',
}

const uuidAdvisory = {
  name: 'uuid',
  title: 'uuid: something',
  url: 'https://github.com/advisories/GHSA-w5hq-g745-h8pq',
  severity: 'moderate',
}

const report = {
  auditReportVersion: 2,
  vulnerabilities: {
    tar: { name: 'tar', severity: 'moderate', via: [tarAdvisory] },
    // Affected only through tar: names it, adds no advisory of its own.
    'node-gyp': { name: 'node-gyp', severity: 'moderate', via: ['tar'] },
    // The same advisory reported for a second copy of the package.
    'other-tar': { name: 'tar', severity: 'moderate', via: [tarAdvisory] },
    uuid: { name: 'uuid', severity: 'moderate', via: [uuidAdvisory] },
  },
  metadata: { vulnerabilities: { total: 4 } },
}

const clean = {
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: { vulnerabilities: { total: 0 } },
}

describe('advisories', () => {
  it('lists each advisory once, by ID', () => {
    expect(advisories(report)).toEqual([
      {
        id: 'GHSA-p96f-8xj2-g85p',
        package: 'tar',
        severity: 'moderate',
        title: 'node-tar: something',
        url: 'https://github.com/advisories/GHSA-p96f-8xj2-g85p',
      },
      {
        id: 'GHSA-w5hq-g745-h8pq',
        package: 'uuid',
        severity: 'moderate',
        title: 'uuid: something',
        url: 'https://github.com/advisories/GHSA-w5hq-g745-h8pq',
      },
    ])
  })

  it('finds nothing in a clean report', () => {
    expect(advisories(clean)).toEqual([])
  })

  it.each([
    ['an npm error', { error: { code: 'ENOTFOUND', summary: 'request failed' } }],
    ['null', null],
    ['a string', 'not json'],
    ['another report version', { ...report, auditReportVersion: 3 }],
    ['a report without vulnerabilities', { auditReportVersion: 2, metadata: report.metadata }],
    [
      'an advisory without a GHSA URL',
      { ...report, vulnerabilities: { uuid: { via: [{ ...uuidAdvisory, url: undefined }] } } },
    ],
    [
      'an advisory URL ending in a slash',
      {
        ...report,
        vulnerabilities: { uuid: { via: [{ ...uuidAdvisory, url: `${uuidAdvisory.url}/` }] } },
      },
    ],
    [
      'an advisory with an unknown severity',
      { ...report, vulnerabilities: { uuid: { via: [{ ...uuidAdvisory, severity: 'severe' }] } } },
    ],
    ['a vulnerability without "via"', { ...report, vulnerabilities: { uuid: { name: 'uuid' } } }],
    [
      'vulnerable packages counted but no advisories read',
      { ...clean, metadata: { vulnerabilities: { total: 3 } } },
    ],
    ['no count of vulnerable packages', { ...clean, metadata: {} }],
  ])('refuses %s', (_, notReport) => {
    expect(() => advisories(notReport)).toThrow(AuditFormatError)
  })
})

describe('knownAdvisories', () => {
  it('reads the advisories', () => {
    const known = { 'GHSA-p96f-8xj2-g85p': { package: 'tar', severity: 'moderate', note: 'why' } }
    expect(knownAdvisories({ $comment: 'x', advisories: known })).toEqual(known)
  })

  it.each([
    ['no advisories', {}],
    ['a missing note', { advisories: { 'GHSA-x': { package: 'tar', severity: 'moderate' } } }],
    [
      'a blank note',
      { advisories: { 'GHSA-x': { package: 'tar', severity: 'moderate', note: ' ' } } },
    ],
    [
      'an unknown severity',
      { advisories: { 'GHSA-x': { package: 'tar', severity: 'bad', note: 'x' } } },
    ],
  ])('refuses %s', (_, file) => {
    expect(() => knownAdvisories(file)).toThrow(AuditFormatError)
  })
})

describe('compare', () => {
  const known: KnownAdvisories = {
    'GHSA-p96f-8xj2-g85p': { package: 'tar', severity: 'moderate', note: 'not reached' },
    'GHSA-gone-0000-0000': { package: 'glob', severity: 'moderate', note: 'fixed since' },
  }

  it('reports advisories that aren’t known, and known ones that went away', () => {
    expect(compare(advisories(report), known)).toEqual({
      added: [expect.objectContaining({ id: 'GHSA-w5hq-g745-h8pq' })],
      escalated: [],
      gone: ['GHSA-gone-0000-0000'],
    })
  })

  it('reports a known advisory that became more severe', () => {
    const found = advisories(report).map((advisory) =>
      advisory.package === 'tar' ? { ...advisory, severity: 'critical' } : advisory,
    )
    expect(compare(found, known).escalated).toEqual([
      expect.objectContaining({
        id: 'GHSA-p96f-8xj2-g85p',
        severity: 'critical',
        acceptedSeverity: 'moderate',
      }),
    ])
  })

  it('accepts a known advisory that became less severe', () => {
    const lower = {
      ...known,
      'GHSA-p96f-8xj2-g85p': { ...known['GHSA-p96f-8xj2-g85p'], severity: 'high' },
    }
    expect(compare(advisories(report), lower).escalated).toEqual([])
  })

  it('reports nothing when every advisory is known', () => {
    const result = compare(advisories(report), {
      ...known,
      'GHSA-w5hq-g745-h8pq': { package: 'uuid', severity: 'moderate', note: 'n/a' },
    })
    expect([...result.added, ...result.escalated]).toEqual([])
  })

  it('isn’t fooled by an ID matching an Object.prototype property', () => {
    const found = [{ id: 'constructor', package: 'x', severity: 'low', title: 'x', url: 'x' }]
    expect(compare(found, {}).added).toEqual(found)
  })
})
