// `npm run deploy`: checks, builds and uploads the dashboard to Firebase
// Hosting. Refuses to deploy:
// - anything but a clean checkout of main that matches origin/main, so only
//   reviewed code goes live;
// - settings the app would refuse at start-up, or an API without HTTPS (the
//   loopback exception is for development only);
// - a Firebase CLI with an advisory not accepted in tools/firebase/audit-known.json
//   (it runs with the deployer's Firebase login).
// The release is labelled with the commit and the API host, since the API URL
// can come from outside the commit (.env.production.local, the shell).
// The settings are read as vite.config.ts and `vite build` read them: the
// production env files, then the shell's VITE_* variables. Keep them in step.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { loadEnv } from 'vite'
import { loadConfig } from '../src/config.ts'
import { auditFirebaseCli, unaccepted } from './firebase-cli-audit.ts'

/**
 * The Firebase CLI, installed from tools/firebase's lockfile so its whole
 * dependency tree is pinned (see the README's Deployment section).
 */
const firebaseToolsDir = 'tools/firebase'
const firebase = join(firebaseToolsDir, 'node_modules', '.bin', 'firebase')

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { stdio: 'inherit' })

/** A failed command's first line of output, for a problem line instead of a stack trace. */
function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr?.trim()
  return (stderr || (error instanceof Error ? error.message : String(error))).split('\n')[0]
}

const problems: string[] = []

try {
  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') {
    problems.push('Not on main: deploy from a checkout of main')
  } else if (git('status', '--porcelain') !== '') {
    problems.push('The working tree has changes: commit or remove them')
  } else {
    git('fetch', '--quiet', 'origin', 'main')
    if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) {
      problems.push("main doesn't match origin/main: pull (or push) first")
    }
  }
} catch (error) {
  problems.push(`Couldn't check main against origin/main: ${firstLine(error)}`)
}

const result = loadConfig(loadEnv('production', process.cwd(), 'VITE_'))
if (!result.ok) {
  problems.push(...result.problems)
} else if (new URL(result.config.apiBaseUrl).protocol !== 'https:') {
  problems.push('VITE_API_BASE_URL must use https:// for a deployed build')
}

try {
  for (const advisory of unaccepted(auditFirebaseCli())) {
    problems.push(`Firebase CLI advisory not accepted: ${advisory}`)
  }
} catch (error) {
  problems.push(`Couldn't audit the Firebase CLI: ${firstLine(error)}`)
}

if (problems.length > 0 || !result.ok) {
  console.error('Not deploying. Fix these first (see the README):')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

const { apiBaseUrl, firebase: app } = result.config
const commit = git('rev-parse', '--short', 'HEAD')
console.log(
  `Deploying ${commit}: API ${apiBaseUrl}, Firebase project ${app.projectId}, app ${app.appId}`,
)
// From the lockfile, so the bundle is built from exactly what was reviewed.
// No install scripts, as in CI.
run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund')
// No install scripts: they'd only build re2's native addon, which the CLI
// falls back without, and they'd run code from the CLI's dependency tree.
run('npm', 'ci', '--prefix', firebaseToolsDir, '--ignore-scripts', '--no-audit', '--no-fund')
run('npm', 'run', 'build')
run(
  firebase,
  'deploy',
  '--only',
  'hosting',
  // Always the .firebaserc default, whatever `firebase use` says for this folder.
  '--project',
  'default',
  '--message',
  `${commit} api=${new URL(apiBaseUrl).host}`,
)
