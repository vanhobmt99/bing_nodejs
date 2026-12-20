import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { createSearchDiagnosticLog } from '../dist/control-api/searchDiagnosticLog.js'
import { isDomainEvent } from '../dist/control-api/logs/domainEvents.js'
import { ProcessManager } from '../dist/control-api/processManager.js'

const require = createRequire(import.meta.url)
const { Logger } = require('../dist/logging/Logger.js')
const { logSearchDiagnostic } = require('../dist/logging/SearchDiagnostic.js')
const { LoginSession } = require('../dist/browser/auth/LoginSession.js')
const { SearchProgress } = require('../dist/rewards/shared/search/SearchProgress.js')
const { BrowserSearch } = require('../dist/rewards/browser/search/BrowserSearch.js')

function entry(data = {}) {
    return {
        ts: new Date().toISOString(),
        receivedAt: new Date().toISOString(),
        user: 'diagnostic@example.test',
        platform: 'MOBILE',
        level: 'warn',
        runId: 'diagnostic-run',
        data: { kind: 'search-diagnostic', stage: 'progress', status: 'no-credit', reason: 'batch-measured', ...data }
    }
}

function directory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-search-diagnostics-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

test('diagnostic log whitelists fields, preserves null versus zero, and redacts credential-shaped values', t => {
    const file = path.join(directory(t), 'events.jsonl')
    const write = createSearchDiagnosticLog(file)
    write(
        entry({
            pointsGained: 0,
            remaining: null,
            password: 'never-export',
            cookie: '_U=private',
            source: 'https://user:secret@proxy.test/?token=private'
        })
    )
    const text = fs.readFileSync(file, 'utf8')
    const record = JSON.parse(text)
    assert.equal(record.pointsGained, 0)
    assert.equal(record.remaining, null)
    assert.equal(record.device, 'mobile')
    assert.equal(record.runId, 'diagnostic-run')
    assert.doesNotMatch(text, /never-export|_U=private|user:secret|token=private/)
    assert.equal(record.password, undefined)
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('diagnostic log rotates and retains only three archives', t => {
    const dir = directory(t)
    const file = path.join(dir, 'events.jsonl')
    const write = createSearchDiagnosticLog(file, { maxBytes: 1 })
    for (let attempt = 1; attempt <= 8; attempt++) write(entry({ attempt }))
    assert.deepEqual(fs.readdirSync(dir).sort(), ['events.jsonl', 'events.jsonl.1', 'events.jsonl.2', 'events.jsonl.3'])
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).attempt, 8)
    assert.equal(JSON.parse(fs.readFileSync(`${file}.3`, 'utf8')).attempt, 5)
})

test('invalid events are excluded and disk errors are nonfatal with bounded warnings', t => {
    const dir = directory(t)
    const file = path.join(dir, 'events.jsonl')
    const write = createSearchDiagnosticLog(file)
    for (const data of [{ stage: 'unknown-stage' }, { batchPoints: -1 }, { attempt: 0.5 }]) {
        assert.equal(isDomainEvent(entry(data).data), false)
        write(entry(data))
    }
    write({ ...entry(), platform: 'MAIN' })
    assert.equal(fs.existsSync(file), false)
    fs.writeFileSync(file, 'not a directory')
    const warnings = []
    const blocked = createSearchDiagnosticLog(path.join(file, 'child'), {
        onWarning: message => warnings.push(message)
    })
    assert.doesNotThrow(() => {
        blocked(entry())
        blocked(entry())
    })
    assert.equal(warnings.length, 1)
})

test('diagnostic events reach the Control API log file while debug logging and console output are disabled', t => {
    const cwd = directory(t)
    const manager = new ProcessManager({ command: process.execPath, cwd })
    const logger = new Logger({
        config: {
            debugLogs: false,
            errorDiagnostics: false,
            consoleLogFilter: { enabled: true, mode: 'whitelist', levels: ['error'] },
            webhook: { webhookLogFilter: { enabled: false } }
        },
        currentAccountEmail: 'diagnostic@example.test',
        userData: {},
        isMobile: true
    })
    const oldControl = process.env.REWARDS_CONTROL_EVENTS
    const oldRun = process.env.REWARDS_RUN_ID
    const original = console.log
    process.env.REWARDS_CONTROL_EVENTS = '1'
    process.env.REWARDS_RUN_ID = 'diagnostic-run'
    console.log = line => manager._handleLine('stdout', line)
    try {
        logSearchDiagnostic({ logger }, true, { stage: 'signin', status: 'unverified', reason: 'no-signin-evidence' })
        logSearchDiagnostic({ logger }, false, {
            stage: 'quota',
            status: 'unavailable',
            reason: 'pc-search-placeholder',
            attempt: 2,
            remaining: null
        })
    } finally {
        console.log = original
        if (oldControl === undefined) delete process.env.REWARDS_CONTROL_EVENTS
        else process.env.REWARDS_CONTROL_EVENTS = oldControl
        if (oldRun === undefined) delete process.env.REWARDS_RUN_ID
        else process.env.REWARDS_RUN_ID = oldRun
    }
    const [record, repeated] = fs
        .readFileSync(path.join(cwd, 'diagnostics/search/events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse)
    assert.equal(record.stage, 'signin')
    assert.equal(record.status, 'unverified')
    assert.equal(record.level, 'warn')
    assert.equal(record.email, 'diagnostic@example.test')
    assert.equal(repeated.level, 'debug')
    assert.equal(repeated.attempt, 2)
    assert.equal(repeated.remaining, null)
    assert.equal(manager.getLogs().logs.at(-1).consoleAllowed, false)
})

function diagnosticBot() {
    const events = []
    const bot = {
        isMobile: true,
        signal: new AbortController().signal,
        config: { globalTimeout: 10, searchSettings: { runOnZeroPoints: false } },
        userData: { currentPoints: 100 },
        logger: Object.fromEntries(['debug', 'info', 'warn', 'error', 'success'].map(level => [level, () => {}])),
        browser: { userAgentManager: { isRealEdge: () => false }, utils: { dismissMessages: async () => {} } },
        utils: { wait: async () => {} },
        rewards: {
            getDashboardData: async () => ({ dashboard: { userStatus: { availablePoints: 100, counters: {} } } }),
            getEarnSearchQuota: async () => null
        },
        recordActivity: () => {}
    }
    bot.logger.event = (_mobile, _title, _message, data) => events.push(data)
    return { bot, events }
}

test('unsuccessful Bing verification is visible without exposing cookies', async () => {
    const { bot, events } = diagnosticBot()
    const page = {
        goto: async () => {},
        url: () => 'https://www.bing.com/',
        isClosed: () => false,
        waitForFunction: async () => {
            throw new Error('No profile')
        },
        context: () => ({ cookies: async () => [] })
    }
    assert.equal(await new LoginSession(bot, async () => {}).verifyBingSession(page, {}), false)
    assert.equal(events[0].status, 'started')
    assert.equal(events.filter(event => event.status === 'unverified').length, 5)
    assert.ok(events.every(isDomainEvent))
})

test('explicit signed-out evidence cannot be overridden by a leftover Bing auth cookie', async () => {
    const { bot, events } = diagnosticBot()
    let cookieReads = 0
    const page = {
        goto: async () => {},
        url: () => 'https://www.bing.com/',
        isClosed: () => false,
        waitForFunction: async () => ({ jsonValue: async () => 'page-model-signed-out', dispose: async () => {} }),
        context: () => ({
            cookies: async () => {
                cookieReads++
                return [{ name: '_U', value: 'synthetic-auth-cookie' }]
            }
        })
    }
    assert.equal(await new LoginSession(bot, async () => {}).verifyBingSession(page, {}), false)
    assert.equal(cookieReads, 0)
    assert.equal(events.filter(event => event.reason === 'page-model-signed-out').length, 5)
    assert.ok(events.every(event => event.status !== 'verified'))
    assert.ok(events.every(isDomainEvent))
})

test('a trailing Earn placeholder does not hide a usable PC quota in the same payload', () => {
    const { default: RewardsPageParser } = require('../dist/rewards/shared/parsers/RewardsPageParser.js')
    const { bot } = diagnosticBot()
    const payload = JSON.stringify([
        { pointsCounters: { pc: { progress: 3, max: 90 }, mobile: { progress: 0, max: 60 } } },
        { pointsCounters: { pc: { progress: 0, max: 0 } } }
    ])
    const quota = new RewardsPageParser(bot).searchQuotaFromPayload(payload)
    assert.equal(quota.pc.max, 90)
    assert.equal(quota.pc.progress, 3)
    assert.equal(quota.mobile.max, 60)

    const split = JSON.stringify([
        { pointsCounters: { pc: { progress: 3, max: 90 } } },
        { pointsCounters: { pc: { progress: 0, max: 0 }, mobile: { progress: 6, max: 60 } } }
    ])
    const combined = new RewardsPageParser(bot).searchQuotaFromPayload(split)
    assert.equal(combined.pc.max, 90)
    assert.equal(combined.mobile?.progress, 6)
})

test('invalid Earn progress cannot replace a valid quota or prevent the flyout fallback', async () => {
    const { default: RewardsPageParser } = require('../dist/rewards/shared/parsers/RewardsPageParser.js')
    const { bot, events } = diagnosticBot()
    const parser = new RewardsPageParser(bot)
    const invalid = { pointsCounters: { pc: { progress: 93, max: 90 } } }
    const valid = { pointsCounters: { pc: { progress: 6, max: 90 } } }
    assert.equal(parser.searchQuotaFromPayload(JSON.stringify([valid, invalid])).pc.progress, 6)
    bot.isMobile = false
    bot.config.workers = { doDesktopSearch: true }
    bot.rewards.getDashboardData = async () => ({
        profile: { ruid: 'fixture' },
        sourceInfo: { source: 'rewards-api' },
        dashboard: { userStatus: { availablePoints: 100, counters: {} } }
    })
    invalid.pointsCounters.mobile = { progress: 3, max: 60 }
    bot.rewards.getEarnSearchQuota = async () => parser.searchQuotaFromPayload(JSON.stringify(invalid))
    bot.mode = {
        accountData: {
            getFlyoutSearchCounters: async () => ({ pcSearch: [{ pointProgress: 9, pointProgressMax: 90 }] })
        }
    }
    const missing = await new SearchProgress(bot).getMissing(false)
    assert.equal(missing.desktopPoints, 81)
    assert.equal(missing.mobilePoints, 57)
    assert.equal(events.at(-1).source, 'bing-flyout')
})

test('desktop quota recovers from attribute counters and alternate keys without accepting partial data', async () => {
    const { mapApiDashboard } = require('../dist/rewards/shared/data/DashboardMapper.js')
    const { bot, events } = diagnosticBot()
    bot.isMobile = false
    const valid = { attributes: { pointprogress: '0', pointmax: '90' } }
    let counters = { pcSearch: [valid] }
    bot.rewards.getDashboardData = async () =>
        mapApiDashboard({ dashboard: { userStatus: { availablePoints: 100, counters } } })
    bot.rewards.getEarnSearchQuota = async () => ({ pc: { progress: 0, max: 0 }, mobile: null })
    const progress = new SearchProgress(bot)
    const start = await progress.getMissing(false)
    assert.equal(start.desktopPoints, 90)
    for (const pcSearch of [[], [{ pointProgress: 0, pointProgressMax: 0 }], [{}]]) {
        counters = { pcSearch, PCSearch: [{ pointProgress: 3, pointProgressMax: 90 }] }
        assert.equal(progress.gained(start, await progress.getMissing(false)), 3)
        assert.equal(events.at(-1).source, 'dashboard')
    }
    for (const invalid of [{}, { ...valid, pointProgressKnown: false }, { ...valid, pointProgress: 93 }]) {
        counters = { pcSearch: [valid, invalid] }
        assert.equal((await progress.getMissing(false)).available, false)
        assert.equal(events.at(-1).remaining, null)
    }
})

test('repeated PC placeholders stay observable and warn again after quota recovery', async () => {
    const { eventLogLevel } = require('../dist/logging/LogLevel.js')
    const { bot, events } = diagnosticBot()
    bot.isMobile = false
    let max = 0
    bot.rewards.getEarnSearchQuota = async () => ({ pc: { progress: 0, max }, mobile: null })
    const progress = new SearchProgress(bot)
    for (const limit of [0, 0, 90, 0]) {
        max = limit
        await progress.getMissing(false)
    }
    assert.equal(events[0].reason, 'pc-search-placeholder')
    assert.equal(events[0].errorCode, 'flyout-missing-account-id')
    assert.equal(events[1].remaining, null)
    assert.equal(events[2].remaining, 90)
    assert.deepEqual(events.map(eventLogLevel), ['warn', 'debug', 'info', 'warn'])
    assert.ok(events.every(isDomainEvent))
})

test('an Earn PC placeholder allows desktop probes even after an old same-day completion', async t => {
    const { SearchManager } = require('../dist/rewards/shared/search/SearchManager.js')
    const { closeSessionStore, isSearchCompleted, markSearchCompleted } = require('../dist/session/SessionStore.js')
    const { ApiSearch } = require('../dist/rewards/api/search/ApiSearch.js')
    const { SearchQueryQueue } = require('../dist/rewards/shared/query/SearchQueryQueue.js')
    const { bot, events } = diagnosticBot()
    t.after(closeSessionStore)
    const sessionPath = directory(t)
    const email = 'desktop@example.test'
    const date = '12/18/2026'
    bot.currentAccountEmail = email
    bot.isMobile = false
    bot.config.sessionPath = sessionPath
    bot.config.workers = { doDesktopSearch: true, doMobileSearch: true }
    bot.config.searchSettings.searchDelay = { min: 0, max: 0 }
    bot.utils.formatDate = () => date
    bot.utils.randomDelay = () => 0
    bot.rewards.getEarnSearchQuota = async () => ({
        pc: { progress: 0, max: 0, originalMax: 0 },
        mobile: { progress: 3, max: 60, originalMax: 60 }
    })
    const manager = new SearchManager(bot)
    const plan = await manager.planSearches(await bot.rewards.getDashboardData())
    assert.equal(plan.doDesktop, true)
    assert.equal(plan.desktopQuotaKnown, false)
    assert.equal(plan.mobileMissing, 57)
    assert.equal(isSearchCompleted(sessionPath, email, false, date), false)

    markSearchCompleted(sessionPath, email, false, date)
    const getQuota = bot.rewards.getEarnSearchQuota
    bot.rewards.getEarnSearchQuota = async fresh =>
        fresh ? getQuota() : { pc: { progress: 90, max: 90, originalMax: 90 }, mobile: null }
    assert.equal((await manager.planSearches()).doDesktop, true)
    assert.equal(events.at(-1).remaining, null)
    assert.equal(events.at(-1).source, 'earn-page')

    t.mock.method(SearchQueryQueue.prototype, 'prepare', async () => 5)
    t.mock.method(SearchQueryQueue.prototype, 'next', async () => ({ text: 'fixture', source: 'local' }))
    const search = new ApiSearch(bot)
    const requests = t.mock.method(search.searchApi, 'report', async () => ({ ig: 'fixture' }))
    assert.equal(await search.search(false), null)
    assert.equal(requests.mock.callCount(), 3)

    const counters = { pcSearch: [{ pointProgress: 3, pointProgressMax: 90 }] }
    bot.rewards.getDashboardData = async () => ({ dashboard: { userStatus: { availablePoints: 103, counters } } })
    assert.equal((await manager.planSearches()).desktopMissing, 87)
    counters.pcSearch[0].pointProgress = 90
    assert.equal((await manager.planSearches()).doDesktop, false)
    counters.pcSearch = [{ pointProgress: 0, pointProgressMax: 0 }]
    assert.equal((await manager.planSearches()).doDesktop, true)
})

test('missing PC quota falls back to the same account flyout without replacing the dashboard balance', async () => {
    const { AccountData } = require('../dist/rewards/shared/data/AccountData.js')
    const { mapApiDashboard } = require('../dist/rewards/shared/data/DashboardMapper.js')
    const { SearchManager } = require('../dist/rewards/shared/search/SearchManager.js')
    const { bot, events } = diagnosticBot()
    bot.isMobile = false
    bot.config.workers = { doDesktopSearch: true, doMobileSearch: true }
    bot.utils.formatDate = () => '12/18/2026'
    bot.accountLocale = { acceptLanguage: 'en-US' }
    bot.browser.userAgentManager.getRequestHeaders = () => ({})
    bot.mode = { accountData: new AccountData(bot, {}) }
    const dashboard = () =>
        mapApiDashboard({
            profile: { ruid: 'fixture' },
            dashboard: {
                userStatus: {
                    availablePoints: 100,
                    counters: {
                        mobileSearch: [{ pointProgress: 12, pointProgressMax: 60 }]
                    }
                }
            }
        })
    bot.rewards.getDashboardData = async () => dashboard()
    bot.rewards.getEarnSearchQuota = async () => ({ pc: { progress: 0, max: 0 }, mobile: null })
    let ruid = 'fixture'
    let progress = 3
    let calls = 0
    bot.sessionState = {
        getCachedCookies: () => [],
        browserRequest: async () => {
            calls++
            return {
                status: 200,
                headers: {},
                data: {
                    userInfo: { isRewardsUser: true, profile: { ruid } },
                    flyoutResult: {
                        userStatus: {
                            isRewardsUser: true,
                            availablePoints: 99,
                            counters: {
                                PCSearch: [{ pointProgress: progress, pointProgressMax: 90 }],
                                MobileSearch: [{ pointProgress: 60, pointProgressMax: 60 }]
                            }
                        }
                    }
                }
            }
        }
    }
    const manager = new SearchManager(bot)
    const plan = await manager.planSearches(dashboard())
    assert.equal(plan.desktopMissing, 87)
    assert.equal(plan.mobileMissing, 48)
    const search = new SearchProgress(bot)
    const start = await search.getMissing(false)
    assert.equal(events.at(-1).source, 'bing-flyout')
    assert.equal(bot.userData.currentPoints, 100)
    progress = 90
    assert.equal(search.gained(start, await search.getMissing(false)), 87)
    assert.equal((await manager.planSearches()).doDesktop, false)
    ruid = 'different'
    assert.equal((await search.getMissing(false)).available, false)
    assert.equal(events.at(-1).errorCode, 'flyout-unavailable')
    bot.sessionState.browserRequest = async () => {
        throw new Error('temporarily unavailable')
    }
    assert.equal((await search.getMissing(false)).available, false)
    assert.equal(calls, 5)
    bot.rewards.getEarnSearchQuota = async () => ({ pc: { progress: 6, max: 90 }, mobile: null })
    assert.equal((await search.getMissing(false)).desktopPoints, 84)
    assert.equal(events.at(-1).source, 'earn-page')
})

test('API desktop probes continue while the balance rises without claiming PC credit', async t => {
    const { ApiSearch } = require('../dist/rewards/api/search/ApiSearch.js')
    const { SearchQueryQueue } = require('../dist/rewards/shared/query/SearchQueryQueue.js')
    const { bot } = diagnosticBot()
    bot.isMobile = false
    bot.config.searchSettings.searchDelay = { min: 0, max: 0 }
    bot.utils.randomDelay = () => 0
    const results = []
    bot.recordActivity = (_name, result) => results.push(result)
    let balance = 100
    bot.rewards.getDashboardData = async () => ({
        dashboard: { userStatus: { availablePoints: balance, counters: {} } }
    })
    bot.rewards.getEarnSearchQuota = async () => ({ pc: { progress: 0, max: 0 }, mobile: null })
    t.mock.method(SearchQueryQueue.prototype, 'prepare', async () => 10)
    t.mock.method(SearchQueryQueue.prototype, 'next', async () => ({ text: 'fixture', source: 'local' }))
    const search = new ApiSearch(bot)
    const balances = [100, 103, 106, 109, 109, 106, 109]
    const reports = t.mock.method(search.searchApi, 'report', async () => {
        balance = balances.shift() ?? 109
        return { ig: 'fixture', balance }
    })
    assert.equal(await search.search(false), null)
    assert.equal(reports.mock.callCount(), 7)
    assert.equal(results.at(-1).status, 'unconfirmed')
    assert.equal(results.at(-1).pointsKnown, false)
})

test('API keeps mobile work out of an unknown PC probe and still allows parallel searches with known quotas', async () => {
    const { ApiWorkflow } = require('../dist/rewards/api/ApiWorkflow.js')
    for (const known of [false, true]) {
        const { bot } = diagnosticBot()
        bot.isMobile = false
        bot.accountLocale = { locale: 'en-US' }
        bot.config.workers = { doDesktopSearch: true, doMobileSearch: true }
        bot.config.experimental = {}
        bot.config.searchSettings.parallelSearching = true
        bot.sessions = { signIn: async () => {}, closePlatform: async () => {} }
        bot.accessTokens = {}
        bot.rewards.logStreaks = async () => {}
        bot.rewards.getCurrentPoints = async () => 100
        const order = []
        bot.searchManager = {
            planSearches: async () => ({
                doMobile: true,
                doDesktop: true,
                mobileQuotaKnown: true,
                desktopQuotaKnown: known,
                mobileMissing: 60,
                desktopMissing: known ? 87 : 0
            }),
            searchDesktop: async () => {
                await new Promise(resolve => setImmediate(resolve))
                order.push('desktop finished')
                return null
            },
            searchMobile: async () => {
                order.push('mobile started')
                return 0
            },
            logSummary() {}
        }
        await new ApiWorkflow(bot).run({ email: 'fixture@example.test' }, await bot.rewards.getDashboardData())
        assert.deepEqual(order, known ? ['mobile started', 'desktop finished'] : ['desktop finished', 'mobile started'])
    }
})

test('browser search leaves device credit and completion unknown when only account balance increases', async () => {
    const { bot, events } = diagnosticBot()
    const activities = []
    bot.recordActivity = (name, result) => activities.push({ name, ...result })
    const missing = await new SearchProgress(bot).getMissing(true)
    assert.equal(missing.available, false)
    const quota = events.find(event => event.stage === 'quota')
    assert.equal(quota.status, 'unavailable')
    assert.equal(quota.remaining, null)
    const search = new BrowserSearch(bot)
    search.runSearchSession = async (_page, _mobile, tracker) => {
        await tracker.prepare()
        bot.rewards.getDashboardData = async () => ({
            dashboard: { userStatus: { availablePoints: 105, counters: {} } }
        })
        assert.equal(await tracker.measure(), null)
        assert.equal(tracker.probeBalanceIncreased, true)
        assert.equal(await tracker.measure(), null)
        assert.equal(tracker.probeBalanceIncreased, false)
        return {
            performed: tracker.stagnantLimit * 4,
            stagnant: tracker.stagnantLimit,
            totalGained: tracker.pointsGained
        }
    }
    assert.equal(await search.search({}, true), null)
    assert.equal(bot.userData.currentPoints, 105)
    assert.equal(activities.at(-1).status, 'unconfirmed')
    assert.equal(activities.at(-1).pointsKnown, false)
    const outcome = events.find(event => event.stage === 'outcome' && event.status !== 'started')
    assert.equal(outcome.status, 'stopped')
    assert.equal(outcome.reason, 'quota-probe-unverified')
    assert.equal(outcome.pointsGained, null)
    assert.equal(outcome.quotaAvailable, false)
    assert.ok(events.every(isDomainEvent))
})

test('browser search recognizes progress when a device counter appears mid-run', async () => {
    const { bot } = diagnosticBot()
    const search = new BrowserSearch(bot)
    let counters = {}
    bot.rewards.getDashboardData = async () => ({
        dashboard: { userStatus: { availablePoints: 100, counters } }
    })
    search.runSearchSession = async (_page, _mobile, tracker) => {
        await tracker.prepare()
        counters = { mobileSearch: [{ offerId: 'fixture', pointProgress: 3, pointProgressMax: 60 }] }
        assert.equal(await tracker.measure(), null)
        counters.mobileSearch[0].pointProgress = 6
        assert.equal(await tracker.measure(), 3)
        return { performed: 8, stagnant: 0, totalGained: tracker.pointsGained }
    }
    assert.equal(await search.search({}, true), null)
})

test('failed quota reads are recorded and keep the original exception', async () => {
    const { bot, events } = diagnosticBot()
    const failure = new Error('backend unavailable')
    bot.rewards.getDashboardData = async () => {
        throw failure
    }
    await assert.rejects(new SearchProgress(bot).getMissing(true), error => error === failure)
    assert.equal(events.at(-1).reason, 'quota-read-error')
    assert.equal(events.at(-1).quotaAvailable, false)
    assert.ok(isDomainEvent(events.at(-1)))
})
