const { describe, it } = require('node:test')
const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const {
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
} = require('./agent_completion_check.js')

const SCRIPT = path.join(__dirname, 'agent_completion_check.js')

describe('parseArgs', () => {
  it('accepts each supported agent', () => {
    for (const agent of ['antigravity', 'claude', 'codex']) {
      assert.deepStrictEqual(parseArgs([`--agent=${agent}`]), { agent })
    }
  })

  it('rejects an unknown agent', () => {
    assert.throws(() => parseArgs(['--agent=cursor']), /unknown agent/)
  })

  it('rejects a missing --agent flag', () => {
    assert.throws(() => parseArgs([]), /missing --agent/)
  })
})

describe('parseInput', () => {
  it('parses a JSON object', () => {
    assert.deepStrictEqual(parseInput('{"stop_hook_active":true}'), { stop_hook_active: true })
  })

  it('returns {} for empty, invalid or non-object input', () => {
    assert.deepStrictEqual(parseInput(''), {})
    assert.deepStrictEqual(parseInput('not json'), {})
    assert.deepStrictEqual(parseInput('[1,2]'), {})
    assert.deepStrictEqual(parseInput('null'), {})
  })
})

describe('shouldSkip', () => {
  it('honours the AGENT_COMPLETION_CHECK=0 kill switch for every agent', () => {
    for (const agent of ['antigravity', 'claude', 'codex']) {
      assert.match(shouldSkip(agent, {}, { AGENT_COMPLETION_CHECK: '0' }), /disabled/)
    }
  })

  it('antigravity: skips when continuationActive is set', () => {
    assert.match(shouldSkip('antigravity', { continuationActive: true, terminationReason: 'NO_TOOL_CALL' }, {}), /already continued/)
  })

  it('antigravity: skips non-normal termination reasons', () => {
    for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
      assert.match(shouldSkip('antigravity', { terminationReason: reason }, {}), new RegExp(reason))
    }
  })

  it('antigravity: runs on NO_TOOL_CALL or when reason is absent', () => {
    assert.strictEqual(shouldSkip('antigravity', { terminationReason: 'NO_TOOL_CALL' }, {}), null)
    assert.strictEqual(shouldSkip('antigravity', {}, {}), null)
  })

  it('claude/codex: skips when stop_hook_active is set, runs otherwise', () => {
    for (const agent of ['claude', 'codex']) {
      assert.match(shouldSkip(agent, { stop_hook_active: true }, {}), /already continued/)
      assert.strictEqual(shouldSkip(agent, { stop_hook_active: false }, {}), null)
      assert.strictEqual(shouldSkip(agent, {}, {}), null)
    }
  })

  it('claude/codex: ignore the antigravity-only fields', () => {
    assert.strictEqual(shouldSkip('claude', { continuationActive: true, terminationReason: 'ERROR' }, {}), null)
  })
})

describe('parsePorcelainZ', () => {
  it('returns modified, added and untracked paths', () => {
    const out = ' M README.md\0M  script/start.sh\0A  new.js\0?? docs/new file.md\0'
    assert.deepStrictEqual(parsePorcelainZ(out), ['README.md', 'script/start.sh', 'new.js', 'docs/new file.md'])
  })

  it('keeps the new path of a rename and skips the original', () => {
    const out = 'R  renamed.md\0original.md\0 M other.md\0'
    assert.deepStrictEqual(parsePorcelainZ(out), ['renamed.md', 'other.md'])
  })

  it('drops deletions', () => {
    const out = 'D  gone.md\0 D also-gone.md\0 M kept.md\0'
    assert.deepStrictEqual(parsePorcelainZ(out), ['kept.md'])
  })

  it('returns [] for a clean tree', () => {
    assert.deepStrictEqual(parsePorcelainZ(''), [])
  })
})

describe('formatAllow / formatBlock', () => {
  it('uses the Antigravity Stop contract', () => {
    assert.deepStrictEqual(formatAllow('antigravity'), { decision: '' })
    assert.deepStrictEqual(formatBlock('antigravity', 'why'), { decision: 'continue', reason: 'why' })
  })

  it('uses the Claude Code / Codex Stop contract', () => {
    for (const agent of ['claude', 'codex']) {
      assert.deepStrictEqual(formatAllow(agent), {})
      assert.deepStrictEqual(formatBlock(agent, 'why'), { decision: 'block', reason: 'why' })
    }
  })
})

describe('tail / buildReason', () => {
  it('leaves short output untouched', () => {
    assert.strictEqual(tail('abc\n\n'), 'abc')
  })

  it('truncates long output to the last TAIL_CHARS characters', () => {
    const long = 'x'.repeat(TAIL_CHARS + 500) + 'END'
    const out = tail(long)
    assert.match(out, /^…\[truncated 503 chars\]…\n/)
    assert.ok(out.endsWith('END'))
  })

  it('focuses node:test output on the failing-tests recap', () => {
    const out = '✔ a\n✔ b\n✖ failing tests:\n\n✖ c\n  null !== 1\n'
    assert.strictEqual(focusOutput(out), '✖ failing tests:\n\n✖ c\n  null !== 1\n')
    assert.strictEqual(focusOutput('plain output'), 'plain output')
  })

  it('lists every failure with its command and hint', () => {
    const reason = buildReason([
      { name: 'Node unit tests', command: 'npm run -s test:unit', output: 'boom' },
      { name: 'pre-commit (changed files)', command: 'pre-commit run --files a.md', hint: 'auto-fixers may have rewritten files', output: 'lint' }
    ])
    assert.match(reason, /^Completion check failed/)
    assert.match(reason, /### Node unit tests\n\$ npm run -s test:unit\nboom/)
    assert.match(reason, /### pre-commit \(changed files\)\n\$ pre-commit run --files a\.md\nauto-fixers may have rewritten files\nlint/)
  })
})

describe('CLI (fail-open contract)', () => {
  function runCli (args, input, env = {}) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      input,
      encoding: 'utf8',
      env: { ...process.env, ...env }
    })
  }

  it('prints exactly one allow JSON object when disabled', () => {
    const cases = [
      ['antigravity', { decision: '' }],
      ['claude', {}],
      ['codex', {}]
    ]
    for (const [agent, expected] of cases) {
      const res = runCli([`--agent=${agent}`], '{"cwd":"/tmp"}', { AGENT_COMPLETION_CHECK: '0' })
      assert.strictEqual(res.status, 0)
      assert.deepStrictEqual(JSON.parse(res.stdout), expected)
    }
  })

  it('allows the stop when the loop guard is set', () => {
    const res = runCli(['--agent=codex'], '{"stop_hook_active":true}')
    assert.strictEqual(res.status, 0)
    assert.deepStrictEqual(JSON.parse(res.stdout), {})
  })

  it('fails open on an unknown agent and garbage stdin', () => {
    const res = runCli(['--agent=nope'], 'garbage')
    assert.strictEqual(res.status, 0)
    assert.deepStrictEqual(JSON.parse(res.stdout), {})
    assert.match(res.stderr, /internal error, failing open/)
  })

  it('fails open outside a git repository', () => {
    const res = runCli(['--agent=antigravity'], JSON.stringify({ cwd: '/', terminationReason: 'NO_TOOL_CALL' }), {
      GIT_CEILING_DIRECTORIES: '/'
    })
    assert.strictEqual(res.status, 0)
    assert.deepStrictEqual(JSON.parse(res.stdout), { decision: '' })
  })
})
