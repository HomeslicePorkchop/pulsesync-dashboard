// `npm run audit:firebase-cli`, and the Firebase CLI audit workflow: fails on
// any advisory in the pinned Firebase CLI that isn't accepted in
// tools/firebase/audit-known.json, whatever its severity, or that's more severe
// than when it was accepted. Known advisories no longer reported are listed so
// the file can be trimmed, but don't fail it.
import {
  auditFirebaseCli,
  AuditUnavailableError,
  knownFile,
  unaccepted,
} from './firebase-cli-audit.ts'

let result
try {
  result = auditFirebaseCli()
} catch (error) {
  if (!(error instanceof AuditUnavailableError)) throw error
  console.error(`${error.message}\nIs npm installed and the registry reachable? Try again later.`)
  process.exit(1)
}

const problems = unaccepted(result)
console.log(
  `${result.found} advisories in tools/firebase, ${result.found - result.added.length} of them known (${knownFile}).`,
)
if (result.gone.length > 0) {
  console.log(`No longer reported, so they can come out of ${knownFile}: ${result.gone.join(', ')}`)
}
if (problems.length > 0) {
  console.error(`\n${problems.length} not accepted:`)
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    `\nUpdate the CLI if a release fixes them. Otherwise check whether a Hosting deploy reaches them, and record them in ${knownFile} with why they're accepted (see the README's Deployment section).`,
  )
  process.exit(1)
}
