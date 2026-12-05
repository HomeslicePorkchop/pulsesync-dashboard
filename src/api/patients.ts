import { PagingError, unwrap, type ApiClient, type Patient } from './client'
import type { operations } from './schema'

type PatientsQuery = Omit<
  NonNullable<operations['listPatients']['parameters']['query']>,
  'limit' | 'after'
>

/** The most pages followed: 100,000 patients at the API's 1000 a page, far beyond any ward. */
export const maxPatientPages = 100

/**
 * Every patient `GET /v1/patients` lists for `query`, a page at a time,
 * following `next` until it's null. Kept in the server's order: its IDs sort
 * by the database's collation, which JS string order needn't match.
 */
export async function listPatients(
  client: ApiClient,
  query: PatientsQuery,
  signal: AbortSignal,
): Promise<Patient[]> {
  const patients: Patient[] = []
  // A cursor seen before, or pages without end, would page forever.
  const seen = new Set<string>()
  let after: string | undefined
  for (let pages = 1; ; pages++) {
    const page = await unwrap(
      client.GET('/v1/patients', { params: { query: { ...query, after } }, signal }),
    )
    patients.push(...page.patients)
    // An API from before paging sends no `next`.
    if (!page.next) return patients
    if (seen.has(page.next) || pages >= maxPatientPages) throw new PagingError('GET /v1/patients')
    seen.add(page.next)
    after = page.next
  }
}
