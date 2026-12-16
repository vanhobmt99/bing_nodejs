import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { resolveAccountSelection } from '../dist/control-api/accounts.js'
import { deleteStoredSessions } from '../dist/control-api/sessionStore.js'
import { loadAccountSettings } from '../scripts/lib/env.js'

const require = createRequire(import.meta.url)
const { validateAccounts } = require('../dist/config/Validator.js')
const { beginSessionJob, checkStorage } = require('../dist/config/Preflight.js')
const { openSessionDb, ensureSessionSchema } = require('../scripts/lib/sessionDatabase.cjs')
const { resolveConfigOverrides } = require('../dist/config/ConfigEnvOverrides.js')
const { defaultConfig } = require('../dist/config/Defaults.js')
const { AccountRunner } = require('../dist/core/AccountRunner.js')
const { AccountState } = require('../dist/core/AccountState.js')
const Utils = require('../dist/util/Utils.js').default

function workspace(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-guards-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

test('duplicate accounts are rejected after selection without disclosing their address', () => {
    const env = { ACCOUNT_2_EMAIL: 'example@example.test', ACCOUNT_7_EMAIL: ' Example@Example.test ' }
    assert.throws(() => validateAccounts(loadAccountSettings(env)), /Duplicate account at positions 1 and 2/)
    assert.throws(() => resolveAccountSelection({}, env), { code: 'BAD_REQUEST' })
    assert.equal(resolveAccountSelection({ excludedAccountIndexes: [7] }, env).accounts.length, 1)
    assert.equal(validateAccounts(loadAccountSettings({ ...env, ACCOUNT_7_EMAIL: 'second@example.test' })).length, 2)
})

test('session job lock excludes other processes and API deletion and releases on exit', t => {
    const sessionPath = workspace(t)
    const db = openSessionDb(path.join(sessionPath, 'sessions.db'))
    ensureSessionSchema(db)
    db.close()
    const probe = `
        const { beginSessionJob } = require(${JSON.stringify(require.resolve('../dist/config/Preflight.js'))})
        try { beginSessionJob({sessionPath:process.argv[1]}); process.exit(0) }
        catch(error) { process.exit(error.code === 'RUN_ACTIVE' ? 2 : 3) }
    `
    const other = () => spawnSync(process.execPath, ['-e', probe, sessionPath], { timeout: 5000 }).status
    const release = beginSessionJob({ sessionPath })
    try {
        assert.equal(other(), 2)
        assert.throws(() => deleteStoredSessions(sessionPath, sessionPath, 'sample@example.test'), {
            code: 'RUN_ACTIVE'
        })
    } finally {
        release()
    }
    assert.equal(other(), 0)
    beginSessionJob({ sessionPath })()
})

test('preflight warns on low disk and refuses a corrupt SQLite database without changing it', t => {
    const sessionPath = workspace(t)
    const warnings = []
    t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }))
    checkStorage(sessionPath, message => warnings.push(message))
    assert.match(warnings[0], /Low disk space/)
    const db = path.join(sessionPath, 'sessions.db')
    fs.writeFileSync(db, 'not a database')
    assert.throws(() => beginSessionJob({ sessionPath }), /SQLite check failed/)
    assert.equal(fs.readFileSync(db, 'utf8'), 'not a database')
})

test('configuration check uses synthetic settings and never creates a session directory', t => {
    const cwd = workspace(t)
    fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify(defaultConfig))
    fs.writeFileSync(path.join(cwd, '.env'), 'ACCOUNT_1_EMAIL=sample@example.test\nACCOUNT_1_PASSWORD=private-value\n')
    const check = value =>
        spawnSync(process.execPath, [require.resolve('../dist/config/Preflight.js')], {
            cwd,
            encoding: 'utf8',
            env: { SystemRoot: process.env.SystemRoot, CONFIG_ACCOUNT_TIMEOUT: value }
        })
    const valid = check('90m')
    assert.equal(valid.status, 0, valid.stderr)
    assert.match(valid.stdout, /accountTimeout=90m/)
    assert.doesNotMatch(valid.stdout + valid.stderr, /example.test|private-value/)
    assert.equal(check('invalid').status, 1)
    assert.equal(fs.existsSync(path.join(cwd, 'sessions')), false)
    assert.equal(resolveConfigOverrides(defaultConfig, { CONFIG_ACCOUNT_TIMEOUT: '0' }).accountTimeout, '0')
})

test('expired saved cookies produce one warning without disclosing their contents', async t => {
    const sessionPath = workspace(t)
    const { closeSessionStore } = require('../dist/session/SessionStore.js')
    const BrowserManager = require('../dist/browser/BrowserManager.js').default
    const account = { email: 'sample@example.test', proxy: { url: '' }, saveFingerprint: { desktop: true } }
    const db = openSessionDb(path.join(sessionPath, 'sessions.db'))
    try {
        ensureSessionSchema(db)
        const stored = JSON.stringify({
            cookies: [{ domain: '.bing.com', expires: 1, name: 'example', value: 'synthetic-value' }],
            origins: []
        })
        db.prepare('INSERT INTO sessions(email,platform,storage_state,updated_at) VALUES (?,?,?,?)').run(
            account.email,
            'desktop',
            stored,
            Date.now()
        )
    } finally {
        db.close()
    }
    const warnings = []
    const browser = Object.assign(Object.create(BrowserManager.prototype), {
        bot: {
            config: { sessionPath, headless: true },
            isMobile: false,
            logger: { debug() {}, warn: (_, title, message) => warnings.push(message) }
        },
        rootAccountEmail: account.email,
        rootBrowser: { isConnected: () => true },
        generateFingerprint: async () => {
            throw new Error('end fixture')
        },
        closeBrowserProcess: async () => {}
    })
    try {
        await assert.rejects(browser.createBrowser(account), /end fixture/)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /expiry cleanup/)
        assert.doesNotMatch(warnings[0], /synthetic-value/)
    } finally {
        closeSessionStore()
    }
})

test('a timeout aborts only the current account and waits for browser cleanup', async () => {
    const state = new AccountState()
    const closed = []
    const bot = {
        cancellation: new AbortController(),
        accountState: state,
        get signal() {
            return state.signal
        },
        logger: { debug() {}, warn() {} },
        userData: {},
        browser: { userAgentManager: { reset() {} } },
        resetRewardsPageStates() {},
        attemptedPunchcardChildren: new Set(),
        rewards: { reset() {} },
        utils: new Utils(),
        config: { accountTimeout: 25, experimental: {} },
        sessions: {
            signIn: () =>
                new Promise((resolve, reject) =>
                    state.signal.addEventListener('abort', () => reject(new Error('closed')), { once: true })
                ),
            manager: {
                closeBrowserProcess: async () => {
                    await new Promise(resolve => setImmediate(resolve))
                    closed.push('process')
                }
            },
            closeAll: async () => closed.push('sessions')
        }
    }
    const runner = new AccountRunner(bot, () => assert.fail('workflow must not start'))
    await assert.rejects(runner.run({ email: 'sample@example.test' }), /Account timeout after 25ms/)
    assert.deepEqual(closed, ['process', 'sessions'])
    assert.equal(bot.cancellation.signal.aborted, false)
    state.reset()
    assert.equal(state.signal.aborted, false)
})

test('a worker crash preserves its earlier account and marks only missing results as failed', t => {
    const cwd = workspace(t)
    const script = path.join(cwd, 'cluster.cjs')
    const root = path.resolve('dist')
    fs.writeFileSync(
        script,
        `
        const root = ${JSON.stringify(root)}
        const { RunCoordinator } = require(root + '/core/RunCoordinator.js')
        const { AccountRunner } = require(root + '/core/AccountRunner.js')
        const Utils = require(root + '/util/Utils.js').default
        AccountRunner.prototype.run = async account => {
            if (account.email === 'second@example.test') process.exit(9)
            return {initialPoints:100,collectedPoints:5,pointsKnown:true}
        }
        const bot = {
            config:{clusters:2,accountDelay:{min:0,max:0}},utils:new Utils(), cancellation:new AbortController(),
            accountState:{reset(){}},accountIssues:new Map(),userData:{},activityResults:[],
            sessions:{manager:{activeBrowserCount:0}},
            logger:{debug(){},info(_,title,message){if(title==='ACCOUNT-RESOURCES')console.log(message)},warn(){},error(){},
                event(_,title,message,data){console.log(JSON.stringify({title,message,data}))}}
        }
        const coordinator = new RunCoordinator(bot,()=>{})
        coordinator.accounts=['first','second','third'].map(name=>({email:name+'@example.test',geoLocale:'US',langCode:'en',proxy:{url:''}}))
        coordinator.run().catch(error=>{console.error(error);process.exit(2)})
    `
    )
    const result = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 1, result.stderr)
    const events = result.stdout
        .split(/\r?\n/)
        .filter(line => line.startsWith('{'))
        .map(line => JSON.parse(line))
    const end = events.find(item => item.title === 'RUN-END')
    assert.equal(end.data.status, 'interrupted')
    assert.equal(end.data.completion.accounts.completed, 2)
    assert.equal(end.data.completion.accounts.failed, 1)
    assert.match(end.message, /unverifiedPoints=1/)
    assert.deepEqual(
        events.filter(item => item.data.status === 'failed').map(item => item.data.email),
        ['second@example.test']
    )
    assert.match(result.stdout, /nodeRssMiB=.*nodeCpuPercent=.*browsers=0/)
})

test('resolveSessionDirectory anchors relative sessionPath to projectRoot when cwd lacks config.json, and BrowserSessions.close skips disconnected browsers', async t => {
    const { resolveSessionDirectory } = require('../scripts/lib/sessionDatabase.cjs')
    const { BrowserSessions } = require('../dist/browser/BrowserSessions.js')

    const tempProject = workspace(t)
    const outsideCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-outside-cwd-'))
    t.after(() => fs.rmSync(outsideCwd, { recursive: true, force: true }))
    fs.writeFileSync(path.join(tempProject, 'config.json'), '{}')

    const prevCwd = process.cwd()
    try {
        process.chdir(outsideCwd)
        assert.equal(resolveSessionDirectory('sessions', tempProject), path.join(tempProject, 'sessions'))
        fs.writeFileSync(path.join(outsideCwd, 'config.json'), '{}')
        assert.equal(resolveSessionDirectory('sessions', tempProject), path.join(outsideCwd, 'sessions'))
    } finally {
        process.chdir(prevCwd)
    }

    let cookiesRead = false
    const sessions = Object.assign(Object.create(BrowserSessions.prototype), {
        owned: new Map(),
        bot: {
            isMobile: false,
            logger: { debug() {}, warn() {}, error() {} }
        }
    })
    const disconnectedContext = {
        browser: () => ({ isConnected: () => false }),
        cookies: async () => {
            cookiesRead = true
            return []
        },
        close: () => new Promise(() => {})
    }
    const startedAt = Date.now()
    await sessions.close(disconnectedContext, 'timeout@example.test')
    assert.equal(cookiesRead, false)
    assert.ok(Date.now() - startedAt < 500)
})
