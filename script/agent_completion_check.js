// Agent completion check — shared Stop-hook entrypoint for Antigravity
// (.agents/hooks.json), Claude Code (.claude/settings.json) and Codex
// (.codex/hooks.json).
//
// When an agent tries to end its turn with a dirty working tree, run the
// repo's fast quality gates (Node + Python unit tests, pre-commit on the
// changed files). On failure, block the stop ONCE and hand the failure tails
// back to the agent; the second stop attempt in the same turn is allowed
// (loop guard: `continuationActive` / `stop_hook_active`).
//
// Contract: always print exactly one JSON object on stdout and exit 0, even
// on internal errors, so every agent fails open. Diagnostics go to stderr.
//
// Usage:  node script/agent_completion_check.js --agent=<antigravity|claude|codex>
// Disable: AGENT_COMPLETION_CHECK=0

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const AGENTS = ['antigravity', 'claude', 'codex']
const TAIL_CHARS = 3000
const MAX_BUFFER = 64 * 1024 * 1024

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  let agent = null
  for (const arg of argv) {
    const m = /^--agent=(.*)$/.exec(arg)
    if (m) agent = m[1]
  }
  if (!agent) throw new Error(`missing --agent=<${AGENTS.join('|')}>`)
  if (!AGENTS.includes(agent)) throw new Error(`unknown agent "${agent}"; expected one of ${AGENTS.join(', ')}`)
  return { agent }
}

function parseInput (text) {
  if (!text || !text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// Returns a human-readable skip reason, or null when the check should run.
function shouldSkip (agent, input, env) {
  if (env.AGENT_COMPLETION_CHECK === '0') return 'disabled via AGENT_COMPLETION_CHECK=0'
  if (agent === 'antigravity') {
    if (input.continuationActive) return 'already continued once this turn'
    if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
      return `termination reason ${input.terminationReason}`
    }
    return null
  }
  if (input.stop_hook_active) return 'already continued once this turn'
  return null
}

// Parses `git status --porcelain=v1 -z --untracked-files=all` output into the
// list of paths that still exist in the work tree (deletions dropped).
// In -z mode a rename/copy entry is `XY <new>\0<old>\0`.
function parsePorcelainZ (text) {
  const parts = text.split('\0')
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const file = entry.slice(3)
    if (x === 'R' || x === 'C') i++ // skip the original path
    if (x === 'D' || y === 'D') continue
    files.push(file)
  }
  return files
}

function formatAllow (agent) {
  return agent === 'antigravity' ? { decision: '' } : {}
}

function formatBlock (agent, reason) {
  return agent === 'antigravity'
    ? { decision: 'continue', reason }
    : { decision: 'block', reason }
}

function tail (text, max = TAIL_CHARS) {
  const trimmed = (text || '').trimEnd()
  if (trimmed.length <= max) return trimmed
  return `…[truncated ${trimmed.length - max} chars]…\n${trimmed.slice(-max)}`
}

// node:test prints a "failing tests:" recap at the end; when present, start
// there so the agent sees failures instead of a wall of passing tests.
const NODE_FAILURE_MARKER = '✖ failing tests:'
function focusOutput (text) {
  const idx = (text || '').lastIndexOf(NODE_FAILURE_MARKER)
  return idx === -1 ? text : text.slice(idx)
}

// failures: [{ name, command, output, hint? }]
function buildReason (failures) {
  const sections = failures.map((f) => {
    const lines = [`### ${f.name}`, `$ ${f.command}`]
    if (f.hint) lines.push(f.hint)
    if (f.output) lines.push(tail(focusOutput(f.output)))
    return lines.join('\n')
  })
  return [
    'Completion check failed (script/agent_completion_check.js). Fix the issues below before finishing.',
    'This check blocks only once per turn; if a failure is unrelated to your change, say so explicitly in your final message.',
    '',
    sections.join('\n\n')
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Impure helpers
// ---------------------------------------------------------------------------

function run (cmd, args, opts) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER, ...opts })
}

function hasCommand (name) {
  return run('sh', ['-c', `command -v ${name}`]).status === 0
}

function repoRoot (cwd) {
  const res = run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'])
  if (res.status !== 0) return null
  return res.stdout.trim()
}

function changedFiles (root) {
  const res = run('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (res.status !== 0) throw new Error(`git status failed: ${res.stderr}`)
  return parsePorcelainZ(res.stdout).filter((f) => fs.existsSync(path.join(root, f)))
}

function runGate ({ name, cmd, args, root, timeoutMs, hint, env }) {
  const started = Date.now()
  const res = run(cmd, args, { cwd: root, timeout: timeoutMs, env: { ...process.env, ...env } })
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const command = [cmd, ...args].join(' ')
  process.stderr.write(`[completion-check] ${name}: exit=${res.status} (${seconds}s)\n`)
  if (res.error && res.error.code === 'ETIMEDOUT') {
    return { name, command, output: `timed out after ${timeoutMs / 1000}s\n${res.stdout || ''}${res.stderr || ''}` }
  }
  if (res.error) return { name, command, output: String(res.error) }
  if (res.status !== 0) return { name, command, hint, output: `${res.stdout || ''}${res.stderr || ''}` }
  return null
}

function evaluate (root) {
  const files = changedFiles(root)
  if (files.length === 0) return { skipped: 'working tree clean' }

  const failures = []

  if (!fs.existsSync(path.join(root, 'node_modules', 'jsdom'))) {
    failures.push({
      name: 'Node dependencies',
      command: 'test -d node_modules/jsdom',
      hint: 'node_modules is missing or incomplete — run `npm ci` and re-run `npm run test:unit`.'
    })
  } else {
    const f = runGate({ name: 'Node unit tests', cmd: 'npm', args: ['run', '-s', 'test:unit'], root, timeoutMs: 180_000 })
    if (f) failures.push(f)
  }

  if (hasCommand('python3')) {
    const f = runGate({
      name: 'Python unit tests',
      cmd: 'python3',
      args: ['-m', 'unittest', 'discover', '-s', 'script', '-p', 'test_*.py'],
      root,
      timeoutMs: 120_000,
      // Don't leave script/__pycache__ behind and re-dirty the tree.
      env: { PYTHONDONTWRITEBYTECODE: '1' }
    })
    if (f) failures.push(f)
  } else {
    process.stderr.write('[completion-check] python3 not found; skipping Python unit tests\n')
  }

  if (hasCommand('pre-commit')) {
    const f = runGate({
      name: 'pre-commit (changed files)',
      cmd: 'pre-commit',
      args: ['run', '--color=never', '--files', ...files],
      root,
      timeoutMs: 420_000,
      hint: 'Note: auto-fixers (prettier, markdownlint --fix, shfmt, trailing-whitespace, end-of-file-fixer) may have rewritten files — review `git diff` and re-run.'
    })
    if (f) failures.push(f)
  } else {
    process.stderr.write('[completion-check] pre-commit not found; skipping lint gate\n')
  }

  return { files, failures }
}

function readStdin () {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function main () {
  let agent = 'claude'
  let output
  try {
    agent = parseArgs(process.argv.slice(2)).agent
    const input = parseInput(readStdin())
    const skip = shouldSkip(agent, input, process.env)
    if (skip) {
      process.stderr.write(`[completion-check] skipped: ${skip}\n`)
      output = formatAllow(agent)
    } else {
      const root = repoRoot(input.cwd || process.cwd())
      if (!root) throw new Error('not inside a git repository')
      const result = evaluate(root)
      if (result.skipped) {
        process.stderr.write(`[completion-check] skipped: ${result.skipped}\n`)
        output = formatAllow(agent)
      } else if (result.failures.length === 0) {
        process.stderr.write(`[completion-check] passed (${result.files.length} changed files)\n`)
        output = formatAllow(agent)
      } else {
        output = formatBlock(agent, buildReason(result.failures))
      }
    }
  } catch (err) {
    process.stderr.write(`[completion-check] internal error, failing open: ${err && err.stack ? err.stack : err}\n`)
    output = formatAllow(AGENTS.includes(agent) ? agent : 'claude')
  }
  process.stdout.write(`${JSON.stringify(output)}\n`)
  process.exitCode = 0
}

if (require.main === module) main()

module.exports = {
  AGENTS,
  TAIL_CHARS,
  parseArgs,
  parseInput,
  shouldSkip,
  parsePorcelainZ,
  formatAllow,
  formatBlock,
  tail,
  focusOutput,
  buildReason
}
