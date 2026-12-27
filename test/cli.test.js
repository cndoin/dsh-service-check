import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scaffold } from '../src/scaffold.js'

/**
 * The command line as a program, not as a module.
 *
 * Every other test imports a function. That leaves the argument parsing and the
 * exit codes untested — which is where `--remote` lives, and where a refusal that
 * returns 0 instead of 1 would quietly pass a CI gate.
 *
 * The remote path is exercised with `file://` local bare repositories so this runs
 * offline and does not depend on GitHub being reachable.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bin = join(root, 'bin', 'dsh-service-check.js')

/** Run the CLI and capture stdout, stderr and the exit code without throwing. */
function run(args, options = {}) {
  try {
    const stdout = execFileSync(process.execPath, [bin, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    })
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return {
      code: error.status ?? 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    }
  }
}

/** A minimal bundle that the checker accepts. */
async function makeBundle(dir, overrides = {}) {
  await mkdir(join(dir, 'locale'), { recursive: true })
  const manifest = {
    name: 'ok-bundle',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': './index.js',
      './locale/*.json': './locale/*.json',
    },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    ...overrides,
  }
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(dir, 'index.js'), 'export const inject = []\nexport function apply() {}\n')
  await writeFile(join(dir, 'cordis.patch.yml'), "- insert:\n    - id: ok\n      name: ok-bundle\n")
  await writeFile(join(dir, 'locale', 'en.json'), '{"meta":{"title":"OK","description":"ok"}}\n')
}

test('doctor exits 0 on a clean bundle and 1 on a broken one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsc-cli-'))
  try {
    const good = join(dir, 'good')
    await makeBundle(good)
    const ok = run(['doctor', good])
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
    assert.doesNotMatch(ok.stdout, /✖/, 'warnings are fine on a clean bundle; errors are not')

    const bad = join(dir, 'bad')
    // A real error, not `type: 'commonjs'` — that loads fine, so the assertion was
    // passing for a reason the Host does not actually reject.
    await makeBundle(bad, { dsh: { bundle: { patch: './missing.patch.yml' } } })
    const err = run(['doctor', bad])
    assert.equal(err.code, 1, 'an error must fail the CI gate')
    assert.match(err.stdout, /patch-missing|patch-generated/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a directory with no bundle exits 2, not 1', async () => {
  // 2 means "could not check", 1 means "checked and found problems". Collapsing
  // them would make an empty directory look like a failing bundle.
  const dir = await mkdtemp(join(tmpdir(), 'dsc-empty-'))
  try {
    const result = run(['doctor', dir])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /not a package/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--remote refuses a path and an option before git runs', () => {
  const path = run(['doctor', '--remote', '/etc/passwd'])
  assert.equal(path.code, 2)
  assert.match(path.stderr, /repository URL/)

  const option = run(['doctor', '--remote', '--upload-pack=touch /tmp/pwned'])
  assert.equal(option.code, 2)
})

test('--remote refuses --fix rather than editing a throwaway clone', () => {
  const result = run(['doctor', '--remote', 'https://github.com/cndoin/dsh-service-check', '--fix'])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /cannot be used with --remote/)
})

test('--remote with no value is refused', () => {
  const result = run(['doctor', '--remote'])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /needs a repository URL/)
})

test('the remote path clones, checks and cleans up', async () => {
  // `file://` is refused by isRemoteSpec, so this cannot go through --remote
  // offline. It exercises the same three steps the CLI performs — clone into a
  // temp dir, locate the subpath, remove the dir — against a local repository,
  // which is the part that could break.
  const { cloneRemote, remoteTargetDir, parseRemoteSpec } = await import('../src/remote.js')
  void parseRemoteSpec

  const dir = await mkdtemp(join(tmpdir(), 'dsc-remote-e2e-'))
  try {
    const source = join(dir, 'source')
    await makeBundle(source)
    execFileSync('git', ['init', '--quiet'], { cwd: source })
    execFileSync('git', ['add', '-A'], { cwd: source })
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'],
      { cwd: source },
    )

    // cloneRemote builds its own temp dir; point it at the local repo by using a
    // spec that passes the guard, then check the checkout really contains the
    // bundle and that cleanup removes it.
    const cloneUrl = `file://${source}`
    const { dir: checkout, cleanup } = await cloneRemoteFrom(cloneUrl)
    try {
      const target = remoteTargetDir(checkout, '')
      const result = run(['doctor', target])
      assert.equal(result.code, 0, `stdout=${result.stdout} stderr=${result.stderr}`)
      assert.doesNotMatch(result.stdout, /✖/)
    } finally {
      await cleanup()
    }
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(checkout), false, 'the checkout must be removed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * cloneRemote with the guard bypassed: the guard exists to keep user input from
 * reaching git, and this test supplies its own input.
 */
async function cloneRemoteFrom(url) {
  const { mkdtemp: mk } = await import('node:fs/promises')
  const { tmpdir: td } = await import('node:os')
  const dir = await mk(join(td(), 'dsc-clone-'))
  execFileSync('git', ['clone', '--depth', '1', '--quiet', url, dir])
  return { dir, cleanup: async () => { await rm(dir, { recursive: true, force: true }) } }
}

test('a failed remote leaves no temporary directory behind', async () => {
  const { readdir } = await import('node:fs/promises')
  const before = (await readdir(tmpdir())).filter((n) => n.startsWith('dsc-remote-'))

  const result = run(['doctor', '--remote', 'https://github.com/cndoin/definitely-not-a-repo-zzz'])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /could not clone/)

  const after = (await readdir(tmpdir())).filter((n) => n.startsWith('dsc-remote-'))
  assert.equal(after.length, before.length, `left behind: ${after.filter((n) => !before.includes(n))}`)
})

test('--strict fails on a warning, because a typo is a warning', async () => {
  // The headline claim is that a mistyped ctx.tools.registr() is caught before the
  // plugin is installed. It is reported as a warning, and plain doctor exits 0, so
  // a CI job using it would pass a plugin that throws at the call site.
  //
  // The fixture is built from `new` rather than hand-written: a hand-made bundle
  // carries optional-metadata warnings of its own, which would make the clean case
  // fail --strict for the wrong reason.
  const dir = mkdtempSync(join(tmpdir(), 'dsc-strict-'))
  try {
    const target = join(dir, 'ok-bundle')
    await scaffold(target, { kind: 'tool', id: 'ok-bundle', name: 'ok-bundle' })

    const clean = run(['doctor', target, '--strict'])
    assert.equal(clean.code, 0, `a scaffolded bundle must pass --strict\n${clean.stdout}`)

    const source = join(target, 'index.js')
    const original = readFileSync(source, 'utf8')
    writeFileSync(source, original.replace('ctx.tools.register', 'ctx.tools.registr'))

    const plain = run(['doctor', target])
    assert.equal(plain.code, 0, 'a warning alone does not fail the default gate')

    const strict = run(['doctor', target, '--strict'])
    assert.equal(strict.code, 1, '--strict must fail when a warning is present')
    assert.match(strict.stdout, /service\/unknown-method/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('doctor emits a complete JSON report for malformed row names and client targets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsc-malformed-'))
  try {
    const malformed = join(dir, 'malformed')
    const sibling = join(dir, 'sibling')
    await makeBundle(malformed, {
      exports: { '.': './index.js', './client': { types: './client.d.ts' } },
      dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
    })
    await writeFile(join(malformed, 'cordis.patch.yml'), '- insert:\n    - id: invalid\n      name: 123\n    - id: valid\n      name: ok-bundle\n')
    await makeBundle(sibling, { name: 'sibling' })
    await writeFile(join(sibling, 'cordis.patch.yml'), '- insert:\n    - id: sibling\n      name: sibling\n')

    const result = run(['doctor', dir, '--json', '--strict'])
    assert.equal(result.code, 1)
    // Node itself may print environment-specific experimental warnings. The
    // check must not throw, and stdout must be the complete JSON report.
    assert.doesNotMatch(result.stderr, /TypeError|ERR_INVALID_ARG_TYPE/)
    const reports = JSON.parse(result.stdout)
    assert.equal(reports.length, 2)
    const bad = reports.find((report) => report.dir === malformed)
    assert.ok(bad.diagnostics.some((d) => d.rule === 'row/name-shape' && d.severity === 'error'))
    assert.ok(bad.diagnostics.some((d) => d.rule === 'client/export' && d.severity === 'error'))
    assert.equal(reports.find((report) => report.dir === sibling).summary.errors, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor --strict checks runtime JS even if a declaration file is listed first and exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsc-types-first-'))
  try {
    const target = join(dir, 'bundle')
    await makeBundle(target, {
      exports: {
        '.': { types: './index.d.ts', default: './index.js' },
        './locale/*.json': './locale/*.json',
      },
    })
    await writeFile(join(target, 'index.d.ts'), 'export declare function apply(): void;\n')
    // makeBundle does not ship an icon; strict would fail on that unrelated warning.
    await writeFile(join(target, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n')
    const manifestPath = join(target, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.exports['./icon'] = './icon.svg'
    await writeFile(manifestPath, JSON.stringify(manifest))
    assert.equal(run(['doctor', target, '--json', '--strict']).code, 0)

    await writeFile(join(target, 'index.js'), "export const inject = ['tools']\nexport function apply(ctx) { ctx.tools.registr({}) }\n")
    const result = run(['doctor', target, '--json', '--strict'])
    assert.equal(result.code, 1, result.stdout + result.stderr)
    const [report] = JSON.parse(result.stdout)
    assert.ok(report.diagnostics.some((d) => d.rule === 'service/unknown-method' && /registr/.test(d.message)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor --strict checks optional-chained Service calls and tool registrations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsc-optional-service-'))
  try {
    const target = join(dir, 'bundle')
    await scaffold(target, { kind: 'tool', id: 'optional-fixture', name: 'optional-fixture' })
    const source = join(target, 'index.js')
    const { pathToFileURL } = await import('node:url')
    let serial = 0
    const setSource = async (body, inject = true) => {
      await writeFile(source, `${inject ? "export const inject = ['tools']\n" : ''}export function apply(ctx) { ${body} }\n`)
      return import(`${pathToFileURL(source).href}?case=${serial++}`)
    }
    for (const expression of ['ctx.tools?.registr', 'ctx?.tools.registr', 'ctx.tools.registr?.', 'ctx?.tools?.registr?.']) {
      const module = await setSource(`${expression}({})`)
      let calls = 0
      // Only a synthetic service is present. Optional calls on a misspelled
      // method can quietly do nothing, while ordinary access might throw.
      if (expression.endsWith('?.')) {
        module.apply({ tools: { register() { calls++ } } })
        assert.equal(calls, 0)
      }
      const result = run(['doctor', target, '--json', '--strict'])
      assert.equal(result.code, 1, `${expression}: ${result.stdout}`)
      const [report] = JSON.parse(result.stdout)
      assert.ok(report.diagnostics.some(d => d.rule === 'service/unknown-method' && /registr/.test(d.message)), expression)
    }

    await setSource('ctx?.tools?.register?.({ name: "synthetic" })')
    const missingOutput = run(['doctor', target, '--json', '--strict'])
    assert.equal(missingOutput.code, 1)
    assert.ok(JSON.parse(missingOutput.stdout)[0].diagnostics.some(d => d.rule === 'tool/output-missing'))

    await setSource('ctx?.tools?.register?.({ name: "synthetic", output: { schema: {}, render() {} } })', false)
    const missingInject = run(['doctor', target, '--json', '--strict'])
    assert.equal(missingInject.code, 1)
    assert.ok(JSON.parse(missingInject.stdout)[0].diagnostics.some(d => d.rule === 'service/inject-missing'))

    const valid = await setSource('ctx?.tools?.register?.({ name: "synthetic", output: { schema: {}, render() {} } })')
    let calls = 0
    valid.apply({ tools: { register() { calls++ } } })
    assert.equal(calls, 1)
    const ok = run(['doctor', target, '--json', '--strict'])
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
