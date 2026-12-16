import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ProcessManager } from '../dist/control-api/processManager.js'

const runner = fileURLToPath(new URL('../scripts/main/runManaged.js', import.meta.url))
const loginUtils = fileURLToPath(new URL('../dist/browser/auth/methods/LoginUtils.js', import.meta.url))
const completedRun = `
    console.log('__REWARDS_EVENT__ ' + JSON.stringify({
        version: 2, runId: process.env.REWARDS_RUN_ID, ts: new Date().toISOString(),
        user: 'MAIN', platform: 'MAIN', level: 'info', title: 'RUN-END', message: 'Completed all accounts',
        data: { kind: 'run', status: 'completed', accountsProcessed: 0, pointsGained: 0, pointsKnown: true,
                initialPoints: 0, currentBalance: 0, runtimeMinutes: 0.1 }
    }))
`

function fixture(t, script = '') {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-run-'))
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
    const entry = path.join(cwd, 'fake.cjs')
    fs.writeFileSync(entry, script)
    const manager = new ProcessManager({ command: process.execPath, cwd, args: [entry], historySize: 2 })
    const options = {
        cwd,
        timeout: 10000,
        env: {
            ...process.env,
            REWARDS_PROJECT_ROOT: cwd,
            REWARDS_MANAGED_ENTRY: entry,
            INTERACTIVE_STDIN: 'true',
            API_RUN_HISTORY: '2'
        }
    }
    const runCli = () =>
        spawnSync(process.execPath, [runner], { ...options, input: 'sample-input\n', encoding: 'utf8' })
    return { manager, runCli, cwd, options }
}

test('a running API sees CLI history and preserves it when saving the next job', async t => {
    const { manager, runCli, cwd, options } = fixture(t, completedRun)
    delete options.env.API_RUN_HISTORY
    fs.writeFileSync(path.join(cwd, '.env'), 'API_RUN_HISTORY=2\n')
    assert.equal(runCli().status, 0)
    const [first] = manager.getHistory()
    assert.ok(first?.runId)
    const done = once(manager, 'exit')
    manager.start()
    const [second] = await done
    assert.equal(second.status, 'completed')
    const records = () => JSON.parse(fs.readFileSync(manager.historyPath, 'utf8'))
    assert.deepEqual(
        records().map(item => item.runId),
        [second.runId, first.runId]
    )
    assert.equal(runCli().status, 0)
    assert.equal(records().length, 2)
    assert.equal(records()[1].runId, second.runId)
    assert.deepEqual(manager.getHistory(), records())
})

test('tracked CLI reports failure if the bot exits zero without a final run event', t => {
    const { manager, runCli } = fixture(t)
    const result = runCli()
    assert.equal(result.status, 1, result.stderr)
    const [entry] = JSON.parse(fs.readFileSync(manager.historyPath, 'utf8'))
    assert.equal(entry.exit.code, 0)
    assert.equal(entry.exit.status, 'interrupted')
})

test('two independent CLI writers preserve both summaries', async t => {
    const { manager, options } = fixture(t, completedRun)
    const jobs = [1, 2].map(() => once(spawn(process.execPath, [runner], { ...options, stdio: 'ignore' }), 'close'))
    assert.deepEqual(await Promise.all(jobs), [
        [0, null],
        [0, null]
    ])
    assert.equal(new Set(manager.getHistory().map(entry => entry.runId)).size, 2)
})

test('a failed history read preserves the file and retries unsaved summaries after recovery', async t => {
    const { manager, cwd } = fixture(t)
    fs.mkdirSync(path.join(cwd, 'config'))
    fs.writeFileSync(manager.historyPath, '[broken')
    const run = async () => {
        const done = once(manager, 'exit')
        manager.start()
        const [exit] = await done
        return exit.runId
    }
    const first = await run()
    assert.equal(fs.readFileSync(manager.historyPath, 'utf8'), '[broken')
    assert.equal(manager.getHistory()[0].runId, first)
    fs.writeFileSync(manager.historyPath, '[]')
    const second = await run()
    const saved = JSON.parse(fs.readFileSync(manager.historyPath, 'utf8'))
    assert.deepEqual(
        saved.map(entry => entry.runId),
        [second, first]
    )
})

test('only the foreground CLI forwards stdin to the job', async t => {
    const { manager, runCli, cwd } = fixture(
        t,
        `
        const { promptInput } = require(${JSON.stringify(loginUtils)})
        promptInput({ question: 'Sample question?', timeoutSeconds: 2 }).then(value => {
            require('node:fs').writeFileSync('received', String(value === 'sample-input'))
        })
    `
    )
    const received = () => fs.readFileSync(path.join(cwd, 'received'), 'utf8')
    const result = runCli()
    assert.equal(received(), 'true')
    assert.match(result.stdout, /Sample question/)
    assert.doesNotMatch(result.stdout, /sample-input/)
    const done = once(manager, 'exit')
    manager.start()
    await done
    assert.equal(received(), 'false')
})

test('a CLI summary survives a broken history file and is recovered exactly once after restart', t => {
    const { manager, runCli, cwd } = fixture(t, completedRun)
    fs.mkdirSync(path.dirname(manager.historyPath))
    fs.writeFileSync(manager.historyPath, '[broken')
    assert.equal(runCli().status, 0)
    assert.equal(fs.readFileSync(manager.historyPath, 'utf8'), '[broken')
    const pending = manager.historyPath + '.pending'
    const [file] = fs.readdirSync(pending)
    const queued = fs.readFileSync(path.join(pending, file))
    fs.writeFileSync(manager.historyPath, '[]')
    const restart = () => new ProcessManager({ command: process.execPath, cwd })
    assert.equal(restart().getHistory().length, 1)
    assert.deepEqual(fs.readdirSync(pending), [])
    fs.writeFileSync(path.join(pending, file), queued)
    assert.equal(restart().getHistory().length, 1)
    assert.deepEqual(fs.readdirSync(pending), [])
})

test('history polls reuse unchanged summaries and detect an atomic replacement', t => {
    const { manager, runCli } = fixture(t, completedRun)
    runCli()
    const read = t.mock.method(fs, 'readFileSync')
    for (let i = 0; i < 5; i++) assert.equal(manager.getHistory().length, 1)
    const reads = () => read.mock.calls.filter(call => call.arguments[0] === manager.historyPath).length
    assert.equal(reads(), 1)
    runCli()
    assert.equal(manager.getHistory().length, 2)
    assert.equal(reads(), 2)
})

test('idle ProcessManager recovers pending CLI summaries and retries after transient read errors', t => {
    const { manager, runCli } = fixture(t, completedRun)
    fs.mkdirSync(path.dirname(manager.historyPath), { recursive: true })
    fs.writeFileSync(manager.historyPath, '[broken')
    assert.equal(runCli().status, 0)
    const pendingDir = manager.historyPath + '.pending'
    assert.equal(fs.readdirSync(pendingDir).length, 1)

    // Poll while broken: must keep cached empty list and NOT poison historyVersion.
    assert.deepEqual(manager.getHistory(), [])

    // Repair run-history.json: next idle getHistory() recovers .pending without restart.
    fs.writeFileSync(manager.historyPath, '[]')
    assert.equal(manager.getHistory().length, 1)
    assert.deepEqual(fs.readdirSync(pendingDir), [])

    // Simulate a second pending summary appearing while main file mtime/size could otherwise match.
    const [recoveredEntry] = JSON.parse(fs.readFileSync(manager.historyPath, 'utf8'))
    const secondRunId = '00000000-0000-4000-8000-000000000099'
    const secondEntry = {
        ...recoveredEntry,
        runId: secondRunId,
        endedAt: new Date(Date.now() + 1000).toISOString()
    }
    fs.writeFileSync(path.join(pendingDir, `${secondRunId}.json`), JSON.stringify([secondEntry]))
    assert.equal(manager.getHistory().length, 2)
    assert.deepEqual(fs.readdirSync(pendingDir), [])
})

test('tracked CLI returns an error when neither history nor its recovery file can be written', t => {
    const { runCli, cwd } = fixture(t, completedRun)
    fs.writeFileSync(path.join(cwd, 'config'), 'blocked')
    const result = runCli()
    assert.equal(result.status, 1)
    assert.match(result.stdout + result.stderr, /Could not save run history or recovery file/)
})

test('tracked terminal prompts are visible before the user responds', async t => {
    const { options } = fixture(
        t,
        `
        const { promptInput } = require(${JSON.stringify(loginUtils)})
        Object.defineProperty(process.stdin, 'isTTY', { value: true })
        promptInput({ question: 'Ready?', timeoutSeconds: 3 }).then(answer => {
            if (answer !== 'yes') process.exitCode = 2
            else { ${completedRun} }
        })
    `
    )
    const child = spawn(process.execPath, [runner], options)
    let output = ''
    child.stdin.on('error', error => {
        if (error.code !== 'EPIPE') throw error
    })
    child.stdout.on('data', chunk => {
        output += chunk
        if (output.includes('Ready?') && !child.stdin.writableEnded) child.stdin.end('yes\n')
    })
    const [code] = await once(child, 'close')
    assert.equal(code, 0, output)
})
