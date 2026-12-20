import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeDashboard } from '../dist/rewards/shared/parsers/NormalizeRewards.js'

test('empty search counter lists remain unavailable instead of becoming completed zero quotas', () => {
    const dashboard = normalizeDashboard({
        userStatus: {
            availablePoints: 100,
            isRewardsUser: true,
            counters: { pcSearch: [], mobileSearch: [] }
        }
    })

    assert.equal(dashboard.userStatus.counters.pcSearch, undefined)
    assert.equal(dashboard.userStatus.counters.mobileSearch, undefined)
})

test('an incomplete quest with an unknown advertised point maximum remains eligible', async () => {
    const { isEligiblePunchCard } = await import('../dist/rewards/shared/PromotionEligibility.js')
    const quest = {
        offerId: 'weekly-quest',
        destination: 'https://rewards.bing.com/earn/quest/weekly-quest',
        pointProgressMax: 0,
        pointProgressMaxKnown: false,
        complete: false
    }

    assert.equal(isEligiblePunchCard(quest, true), true)
})

test('an incomplete quest with a known zero point maximum is skipped when configured', async () => {
    const { isEligiblePunchCard } = await import('../dist/rewards/shared/PromotionEligibility.js')
    const quest = {
        offerId: 'zero-point-quest',
        destination: 'https://rewards.bing.com/earn/quest/zero-point-quest',
        pointProgressMax: 0,
        pointProgressMaxKnown: true,
        complete: false
    }

    assert.equal(isEligiblePunchCard(quest, true), false)
})

test('isTransientNetworkError separates transient transport failures from terminal responses', async () => {
    const { HttpError, isTransientBrowserNetworkError, isTransientNetworkError } =
        await import('../dist/network/HttpError.js')

    assert.equal(isTransientBrowserNetworkError('net::ERR_CONNECTION_RESET'), true)
    assert.equal(isTransientBrowserNetworkError('net::ERR_NETWORK_ACCESS_DENIED'), true)
    assert.equal(isTransientBrowserNetworkError('net::ERR_BLOCKED_BY_CLIENT'), false)

    assert.equal(isTransientNetworkError(new Error('net::ERR_NETWORK_ACCESS_DENIED')), true)
    assert.equal(isTransientNetworkError(new Error('tcp connect error (code 10013)')), true)
    assert.equal(isTransientNetworkError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), true)
    assert.equal(isTransientNetworkError(new HttpError(503, { status: 503, headers: {} })), true)
    assert.equal(isTransientNetworkError(new HttpError(403, { status: 403, headers: {} })), false)
    assert.equal(isTransientNetworkError(new HttpError(429, { status: 429, headers: {} })), false)
    assert.equal(
        isTransientNetworkError(
            Object.assign(new Error('CSP blocked'), {
                blockedDirective: 'connect-src',
                networkError: 'net::ERR_FAILED'
            })
        ),
        false
    )
    assert.equal(isTransientNetworkError(new AggregateError([new Error('net::ERR_CONNECTION_RESET')], 'failed')), true)
})

test('BrowserRequestClient retries transient GET in-page fetch failures but never retries POST', async () => {
    const { BrowserRequestClient } = await import('../dist/browser/BrowserRequestClient.js')

    const makeMockPage = handler => {
        const listeners = new Map()
        return {
            isClosed: () => false,
            url: () => 'https://rewards.bing.com/dashboard',
            context: () => ({}),
            on: (event, fn) => {
                const set = listeners.get(event) ?? new Set()
                set.add(fn)
                listeners.set(event, set)
            },
            off: (event, fn) => listeners.get(event)?.delete(fn),
            emit: (event, payload) => {
                for (const fn of listeners.get(event) ?? []) fn(payload)
            },
            evaluateHandle: async () => ({
                evaluate: async () => undefined,
                dispose: async () => undefined
            }),
            evaluate: handler
        }
    }

    const createBot = waits => ({
        signal: new AbortController().signal,
        isMobile: false,
        config: { globalTimeout: 30000 },
        logger: { warn() {}, debug() {} },
        utils: { wait: async ms => waits.push(ms) },
        browser: { utils: { dismissMessages: async () => undefined } },
        accountState: { defer() {} }
    })

    const getWaits = []
    let getAttempts = 0
    const getPage = makeMockPage(async () => {
        getAttempts++
        if (getAttempts === 1) {
            getPage.emit('requestfailed', {
                url: () => 'https://rewards.bing.com/dashboard',
                method: () => 'GET',
                redirectedFrom: () => null,
                failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' })
            })
            return {
                ok: false,
                error: 'Failed to fetch',
                errorName: 'TypeError',
                pageOrigin: 'https://rewards.bing.com',
                online: true
            }
        }
        return { ok: true, status: 200, headers: {}, body: '{"claimed":true}' }
    })

    const getClient = new BrowserRequestClient(createBot(getWaits), () => getPage)
    const getResult = await getClient.request(
        { url: 'https://rewards.bing.com/dashboard', method: 'GET', headers: {} },
        getPage
    )
    assert.equal(getAttempts, 2)
    assert.deepEqual(getWaits, [1000])
    assert.deepEqual(getResult.data, { claimed: true })

    const postWaits = []
    let postAttempts = 0
    const postPage = makeMockPage(async () => {
        postAttempts++
        postPage.emit('requestfailed', {
            url: () => 'https://rewards.bing.com/api/reportactivity',
            method: () => 'POST',
            redirectedFrom: () => null,
            failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' })
        })
        return {
            ok: false,
            error: 'Failed to fetch',
            errorName: 'TypeError',
            pageOrigin: 'https://rewards.bing.com',
            online: true
        }
    })

    const postClient = new BrowserRequestClient(createBot(postWaits), () => postPage)
    await assert.rejects(
        () =>
            postClient.request(
                { url: 'https://rewards.bing.com/api/reportactivity', method: 'POST', headers: {}, body: '{}' },
                postPage
            ),
        error => error instanceof Error && error.message.includes('(net::ERR_CONNECTION_RESET)')
    )
    assert.equal(postAttempts, 1)
    assert.deepEqual(postWaits, [])
})

test('AccountData.getDashboardData performs backoff retry round only for transient failures', async () => {
    const { AccountData } = await import('../dist/rewards/shared/data/AccountData.js')
    const { HttpError } = await import('../dist/network/HttpError.js')

    const makeBot = (waits, responder) => ({
        signal: new AbortController().signal,
        isMobile: false,
        activePage: null,
        config: { globalTimeout: 30000 },
        accountLocale: { acceptLanguage: 'en-US,en;q=0.9' },
        reactSnapshot: undefined,
        userData: { currentPoints: 0, initialPoints: 0, timezone: 'UTC' },
        browser: { userAgentManager: { getRequestHeaders: () => ({ 'user-agent': 'UA' }) } },
        sessionState: {
            getCachedCookies: () => [],
            synchronize: async () => undefined,
            browserRequest: responder
        },
        requestClient: {
            request: async () => {
                throw new Error('Unexpected in-page call')
            }
        },
        accountState: { observe() {}, initialBalance: 100, defer() {} },
        logger: { warn() {}, error() {}, debug() {}, event() {} },
        utils: { wait: async ms => waits.push(ms) }
    })

    const transientWaits = []
    let transientCalls = 0
    const transientAccountData = new AccountData(
        makeBot(transientWaits, async () => {
            transientCalls++
            if (transientCalls <= 2) throw new Error('tcp connect error (code 10013)')
            return {
                status: 200,
                data: { dashboard: { userStatus: { availablePoints: 120, isRewardsUser: true, counters: {} } } },
                headers: {}
            }
        }),
        {}
    )
    const recovered = await transientAccountData.getDashboardData()
    assert.equal(transientCalls, 3)
    assert.deepEqual(transientWaits, [1500])
    assert.equal(recovered.dashboard.userStatus.availablePoints, 120)

    const terminalWaits = []
    let terminalCalls = 0
    const terminalAccountData = new AccountData(
        makeBot(terminalWaits, async () => {
            terminalCalls++
            throw new HttpError(403, { status: 403, headers: {} })
        }),
        {}
    )
    await assert.rejects(() => terminalAccountData.getDashboardData(), AggregateError)
    assert.equal(terminalCalls, 2)
    assert.deepEqual(terminalWaits, [])
})

test('selectUniquePunchCardStepCandidate resolves shared control labels without false ambiguity', async () => {
    const { selectUniquePunchCardStepCandidate } =
        await import('../dist/rewards/browser/parsers/PunchCardPageParser.js')

    const disabledSibling = [
        {
            disabled: false,
            offerId: null,
            href: 'https://www.bing.com/search?q=1',
            headingIndex: 1,
            headingTitle: 'Search to complete'
        },
        {
            disabled: true,
            offerId: null,
            href: 'https://www.bing.com/search?q=2',
            headingIndex: 2,
            headingTitle: 'Follow-up search'
        }
    ]
    assert.deepEqual(
        selectUniquePunchCardStepCandidate(disabledSibling, {
            offerId: null,
            destination: 'https://www.bing.com/search?q=1',
            headingIndex: 1,
            title: 'Search to complete'
        }),
        { status: 'matched', index: 0 }
    )

    const twoEnabledSameButton = [
        {
            disabled: false,
            offerId: null,
            href: 'https://www.bing.com/search?q=sea-1',
            headingIndex: 0,
            headingTitle: 'Search to complete'
        },
        {
            disabled: false,
            offerId: null,
            href: 'https://www.bing.com/search?q=sea-2',
            headingIndex: 1,
            headingTitle: 'Search to complete'
        }
    ]
    assert.deepEqual(
        selectUniquePunchCardStepCandidate(twoEnabledSameButton, {
            offerId: null,
            destination: 'https://www.bing.com/search?q=sea-2',
            headingIndex: 1,
            title: 'Search to complete'
        }),
        { status: 'matched', index: 1 }
    )

    const genuinelyAmbiguous = [
        {
            disabled: false,
            offerId: null,
            href: 'https://www.bing.com/search?q=same',
            headingIndex: 0,
            headingTitle: 'Search to complete'
        },
        {
            disabled: false,
            offerId: null,
            href: 'https://www.bing.com/search?q=same',
            headingIndex: 0,
            headingTitle: 'Search to complete'
        }
    ]
    assert.deepEqual(
        selectUniquePunchCardStepCandidate(genuinelyAmbiguous, {
            offerId: null,
            destination: 'https://www.bing.com/search?q=same',
            headingIndex: 0,
            title: 'Search to complete'
        }),
        { status: 'ambiguous' }
    )
})

test('selectEarnSweepCandidates retries failed, unconfirmed, and newly discovered earn tasks while skipping deliberate skips', async () => {
    const { selectEarnSweepCandidates } = await import('../dist/rewards/browser/EarnSweep.js')

    const makeOffer = offerId => ({
        offerId,
        name: offerId,
        title: `Task ${offerId}`,
        description: '',
        destinationUrl: `https://www.bing.com/search?q=${offerId}`,
        promotionType: 'urlreward',
        promotionSubtype: '',
        attributes: {},
        complete: false,
        priority: 0,
        isHidden: false,
        pointProgress: 0,
        pointProgressKnown: true,
        pointProgressMax: 10,
        activityProgress: 0,
        activityProgressMax: 1,
        exclusiveLockedFeatureStatus: ''
    })

    const statuses = new Map([
        ['failed-offer', 'failed'],
        ['unconfirmed-offer', 'unconfirmed'],
        ['skipped-offer', 'skipped'],
        ['confirmed-offer', 'confirmed']
    ])

    const candidates = selectEarnSweepCandidates(
        [
            makeOffer('failed-offer'),
            makeOffer('unconfirmed-offer'),
            makeOffer('skipped-offer'),
            makeOffer('confirmed-offer'),
            makeOffer('new-offer'),
            makeOffer('new-offer')
        ],
        offerId => statuses.get(offerId)
    )

    assert.deepEqual(
        candidates.map(item => item.offerId),
        ['failed-offer', 'unconfirmed-offer', 'new-offer']
    )
})

test('search_completion records verified quota completion, skips zero-point unverified probes, and clears with sessions', async t => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { spawn } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const { closeSessionStore, isSearchCompleted, loadResolvedRegion, markSearchCompleted } =
        await import('../dist/session/SessionStore.js')
    const { SearchManager } = await import('../dist/rewards/shared/search/SearchManager.js')
    const { ApiSearch } = await import('../dist/rewards/api/search/ApiSearch.js')
    const { AccountRunner } = await import('../dist/core/AccountRunner.js')
    const { openSessionDb, clearSessionRows, closeSessionDb } = await import('../scripts/lib/sessionDatabase.cjs')

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-session-tracking-'))
    const sessionDir = path.join(tempRoot, 'sessions')
    t.after(() => {
        closeSessionStore()
        fs.rmSync(tempRoot, { recursive: true, force: true })
    })

    const email = 'tracking@example.test'
    const localDate = '11/24/2026'
    let accountBalance = 100

    const makeSearchBot = () => ({
        currentAccountEmail: email,
        isMobile: true,
        signal: new AbortController().signal,
        config: {
            sessionPath: sessionDir,
            globalTimeout: 100,
            workers: { doMobileSearch: true, doDesktopSearch: true },
            searchSettings: { runOnZeroPoints: false, searchDelay: { min: 0, max: 0 } }
        },
        userData: { currentPoints: 100, timezone: 'Asia/Ho_Chi_Minh' },
        utils: {
            formatDate: () => localDate,
            randomDelay: () => 0,
            wait: async () => undefined
        },
        rewards: {
            getEarnSearchQuota: async () => null,
            getDashboardData: async () => ({
                dashboard: { userStatus: { availablePoints: accountBalance, counters: {} } }
            })
        },
        logger: { debug() {}, info() {}, warn() {}, error() {}, success() {}, event() {} },
        recordActivity() {}
    })

    const manager = new SearchManager(makeSearchBot())
    const completedQuotaState = {
        dashboard: {
            userStatus: {
                availablePoints: 250,
                counters: {
                    pcSearch: [{ pointProgress: 90, pointProgressMax: 90 }],
                    mobileSearch: [{ pointProgress: 60, pointProgressMax: 60 }]
                }
            }
        }
    }

    const planWhenComplete = await manager.planSearches(completedQuotaState)
    assert.equal(planWhenComplete.doMobile, false)
    assert.equal(planWhenComplete.doDesktop, false)
    assert.equal(isSearchCompleted(sessionDir, email, true, localDate), true)
    assert.equal(isSearchCompleted(sessionDir, email, false, localDate), true)

    // When dashboard counters later become unavailable on the same day, cached completion avoids redundant probes.
    const unavailableState = {
        dashboard: { userStatus: { availablePoints: 250, counters: {} } }
    }
    const planWhenUnavailable = await manager.planSearches(unavailableState)
    assert.equal(planWhenUnavailable.doMobile, false)
    assert.equal(planWhenUnavailable.doDesktop, false)

    // ApiSearch cannot verify device points or completion from account balance alone.
    const probeEmail = 'probe-zero@example.test'
    const searchResults = []
    const apiBot = {
        ...makeSearchBot(),
        currentAccountEmail: probeEmail,
        recordActivity: (name, result) => searchResults.push({ name, ...result })
    }
    const apiSearch = new ApiSearch(apiBot)
    apiSearch.searchProgress.getMissing = async () => ({
        available: false,
        edgePoints: 0,
        desktopPoints: 0,
        mobilePoints: 0,
        totalPoints: 0
    })
    apiSearch.searchApi.report = async () => ({
        ig: 'test-ig',
        acknowledged: true,
        balance: accountBalance,
        searchPointsEarned: null,
        searchPointsLimit: null
    })
    const originalPrepare = (await import('../dist/rewards/shared/query/SearchQueryQueue.js')).SearchQueryQueue
        .prototype.prepare
    const originalNext = (await import('../dist/rewards/shared/query/SearchQueryQueue.js')).SearchQueryQueue.prototype
        .next
    const { SearchQueryQueue } = await import('../dist/rewards/shared/query/SearchQueryQueue.js')
    SearchQueryQueue.prototype.prepare = async () => 5
    let qIdx = 0
    SearchQueryQueue.prototype.next = async () => ({ text: `probe query ${++qIdx}`, source: 'local' })
    try {
        const gained = await apiSearch.search(true)
        assert.equal(gained, null)
        assert.equal(isSearchCompleted(sessionDir, probeEmail, true, localDate), false)

        // The account earns points elsewhere while the device quota stays unavailable.
        const report = apiSearch.searchApi.report
        apiSearch.searchApi.report = async () => {
            accountBalance = 105
            return report()
        }
        assert.equal(await apiSearch.search(true), null)
        assert.equal(apiBot.userData.currentPoints, 105)
        assert.equal(searchResults.at(-1).status, 'unconfirmed')
        assert.equal(searchResults.at(-1).pointsKnown, false)
        assert.equal(isSearchCompleted(sessionDir, probeEmail, true, localDate), false)

        // Matching device counters can still verify earned points and quota completion.
        let mobilePoints = 0
        apiSearch.searchProgress.getMissing = async () => ({
            available: true,
            earnedPoints: mobilePoints,
            counterKey: 'mobile-fixture',
            edgePoints: 0,
            desktopPoints: 0,
            mobilePoints: 5 - mobilePoints,
            totalPoints: 5 - mobilePoints
        })
        apiSearch.searchApi.report = async () => {
            mobilePoints = 5
            return report()
        }
        assert.equal(await apiSearch.search(true), 5)
        assert.equal(searchResults.at(-1).status, 'confirmed')
        assert.equal(isSearchCompleted(sessionDir, probeEmail, true, localDate), true)
    } finally {
        SearchQueryQueue.prototype.prepare = originalPrepare
        SearchQueryQueue.prototype.next = originalNext
    }

    // AccountRunner stores resolved_region in account_metadata even when geoLocale is explicit, while keeping VN locale.
    const runnerBot = {
        cancellation: new AbortController(),
        signal: new AbortController().signal,
        accountState: { reset() {}, signal: new AbortController().signal },
        userData: { initialPoints: 0, currentPoints: 0, langCode: 'vi', geoLocale: 'VN' },
        accessTokens: { mobile: '', desktop: '' },
        appIdentity: null,
        browser: { userAgentManager: { reset() {} } },
        cookies: { mobile: [], desktop: [] },
        resetRewardsPageStates() {},
        searchTopicsCache: null,
        attemptedPunchcardChildren: new Set(),
        rewards: {
            reset() {},
            getDashboardData: async () => ({
                sourceInfo: { source: 'api', missingSections: [] },
                dashboard: {
                    userStatus: { availablePoints: 500 },
                    userWarnings: [],
                    userProfile: { attributes: { country: 'US' } }
                }
            })
        },
        sessions: {
            signIn: async () => undefined,
            closeAll: async () => undefined
        },
        config: {
            sessionPath: sessionDir,
            rewardsMode: 'browser',
            ensureStreakProtection: false,
            experimental: { edgeBrowsing: false }
        },
        accountLocale: {
            language: 'vi',
            country: 'VN',
            locale: 'vi-VN',
            acceptedLocales: ['vi-VN', 'vi'],
            acceptLanguage: 'vi-VN,vi;q=0.9'
        },
        http: { setDefaultHeaders() {} },
        activities: { ensureStreakProtection: async () => undefined },
        observeStreaks() {},
        reactSnapshot: undefined,
        logger: { debug() {}, warn() {} }
    }
    const runner = new AccountRunner(runnerBot, () => ({
        run: async () => ({ initialPoints: 500, collectedPoints: 25 })
    }))
    await runner.run({ email, password: 'synthetic-password', geoLocale: 'VN', langCode: 'vi-VN' })
    assert.equal(loadResolvedRegion(sessionDir, email), 'US')
    assert.equal(runnerBot.accountLocale.country, 'VN')

    // Clearing session rows also clears search_completion and account_metadata.
    markSearchCompleted(sessionDir, probeEmail, false, localDate)
    closeSessionStore()
    const db = openSessionDb(path.join(sessionDir, 'sessions.db'))
    try {
        clearSessionRows(db, email)
    } finally {
        closeSessionDb(db, { checkpoint: true })
    }
    assert.equal(loadResolvedRegion(sessionDir, email), undefined)
    assert.equal(isSearchCompleted(sessionDir, email, true, localDate), false)
    assert.equal(isSearchCompleted(sessionDir, probeEmail, false, localDate), true)
    closeSessionStore()

    // Tracked CLI runner writes run-history.json, search events.jsonl, and diagnostics/runs/run-*.log.
    const managedCwd = path.join(tempRoot, 'managed-project')
    fs.mkdirSync(managedCwd, { recursive: true })
    const fakeBotPath = path.join(managedCwd, 'fake-bot.cjs')
    fs.writeFileSync(
        fakeBotPath,
        `
        const emit = event => console.log('__REWARDS_EVENT__ ' + JSON.stringify({
            version: 2,
            runId: process.env.REWARDS_RUN_ID,
            ts: new Date().toISOString(),
            ...event
        }))
        emit({ user: 'MAIN', platform: 'MAIN', level: 'info', title: 'RUN-START', message: 'Starting Microsoft Rewards Script | v5.0.0 | Accounts: 1 | Clusters: 1', consoleAllowed: true })
        emit({ user: 'tracked@example.test', platform: 'DESKTOP', level: 'info', title: 'SEARCH-DIAGNOSTIC', message: 'stage=signin | status=verified | reason=bing-signin-evidence', consoleAllowed: false, data: { kind: 'search-diagnostic', stage: 'signin', status: 'verified', reason: 'bing-signin-evidence', attempt: 1 } })
        emit({ user: 'MAIN', platform: 'MAIN', level: 'info', title: 'ACCOUNT-END', message: 'Finished account: tracked@example.test', consoleAllowed: true, data: { kind: 'account', email: 'tracked@example.test', status: 'completed', initialPoints: 100, currentBalance: 150, pointsGained: 50, pointsKnown: true, durationSeconds: 1.2 } })
        emit({ user: 'MAIN', platform: 'MAIN', level: 'info', title: 'RUN-END', message: 'Completed all accounts', consoleAllowed: true, data: { kind: 'run', status: 'completed', accountsProcessed: 1, pointsGained: 50, pointsKnown: true, initialPoints: 100, currentBalance: 150, runtimeMinutes: 0.1 } })
        `,
        'utf8'
    )
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const runnerScript = path.join(repoRoot, 'scripts', 'main', 'runManaged.js')
    const exitCode = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [runnerScript], {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                REWARDS_PROJECT_ROOT: managedCwd,
                REWARDS_MANAGED_ENTRY: fakeBotPath
            }
        })
        child.once('error', reject)
        child.once('close', code => resolve(code))
    })
    assert.equal(exitCode, 0)
    const savedHistory = JSON.parse(fs.readFileSync(path.join(managedCwd, 'config', 'run-history.json'), 'utf8'))
    assert.equal(savedHistory.length, 1)
    assert.equal(savedHistory[0].exit.status, 'completed')
    assert.equal(savedHistory[0].run.collected, 50)
    const savedDiag = JSON.parse(
        fs.readFileSync(path.join(managedCwd, 'diagnostics', 'search', 'events.jsonl'), 'utf8').trim()
    )
    assert.equal(savedDiag.email, 'tracked@example.test')
    assert.equal(savedDiag.status, 'verified')
    const runLogs = fs.readdirSync(path.join(managedCwd, 'diagnostics', 'runs')).filter(f => f.startsWith('run-'))
    assert.equal(runLogs.length, 1)
    const runLogContent = fs.readFileSync(path.join(managedCwd, 'diagnostics', 'runs', runLogs[0]), 'utf8')
    assert.match(runLogContent, /Completed all accounts/)
})

test('closeBrowserWithTimeout bounds hung browser.close calls and releases child stdio handles (#650)', async () => {
    const { closeBrowserWithTimeout } = await import('../dist/browser/BrowserManager.js')

    const makeStream = () => ({
        destroyed: false,
        unrefCalled: false,
        destroy() {
            this.destroyed = true
        },
        unref() {
            this.unrefCalled = true
        }
    })
    const stdin = makeStream()
    const stdout = makeStream()
    const stderr = makeStream()
    const pipe3 = makeStream()
    let childUnrefCalled = false
    const fakeChild = {
        pid: -1,
        exitCode: 0,
        killed: true,
        stdin,
        stdout,
        stderr,
        stdio: [stdin, stdout, stderr, pipe3],
        unref() {
            childUnrefCalled = true
        }
    }

    const normalClosed = await closeBrowserWithTimeout({ close: async () => undefined }, fakeChild, 50)
    assert.equal(normalClosed, true)
    assert.equal(stdout.destroyed, false)

    const hungClosed = await closeBrowserWithTimeout({ close: () => new Promise(() => {}) }, fakeChild, 30)
    assert.equal(hungClosed, false)
    assert.equal(stdin.destroyed, true)
    assert.equal(stdout.destroyed, true)
    assert.equal(stderr.destroyed, true)
    assert.equal(pipe3.destroyed, true)
    assert.equal(pipe3.unrefCalled, true)
    assert.equal(childUnrefCalled, true)
})

test('LoginStateDetector and Login prioritize email verification, password, and TOTP over OTP (#651, #644, #619)', async () => {
    const { LoginStateDetector } = await import('../dist/browser/auth/LoginStateDetector.js')
    const { Login } = await import('../dist/browser/auth/Login.js')

    const detector = new LoginStateDetector(
        { signal: new AbortController().signal, utils: { wait: async () => {} } },
        false
    )

    // Transition overlap: both #usernameEntry and #proof-confirmation-email-input visible -> EMAIL_VERIFICATION_INPUT wins
    const overlappingPage = {
        url: () => 'https://login.live.com/login.srf',
        isClosed: () => false,
        evaluate: async () => ({
            visible: {
                emailEntry: true,
                emailVerificationInput: true
            },
            footerTexts: []
        })
    }
    const overlapSnap = await detector.detect(overlappingPage)
    assert.equal(overlapSnap.state, 'EMAIL_VERIFICATION_INPUT')

    // Multi-link footer where link 1 is masked OTP proof and link 2 is "Use your password" -> FOOTER_ACTION wins
    const multiFooterPage = {
        url: () => 'https://login.live.com/login.srf',
        isClosed: () => false,
        evaluate: async () => ({
            visible: {
                identityBanner: true,
                primaryButton: true,
                footerAction: true
            },
            footerTexts: ['Send a code to u***@example.com', 'Usar tu contraseña']
        })
    }
    const footerSnap = await detector.detect(multiFooterPage)
    assert.equal(footerSnap.state, 'FOOTER_ACTION')

    // Sign-in method classification: localized password, modern TOTP SVG, and email OTP precedence
    const login = new Login({
        isMobile: false,
        signal: new AbortController().signal,
        config: { globalTimeout: 5000, errorDiagnostics: false },
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        utils: { wait: async () => {}, stringToMs: () => 5000 },
        browser: { utils: { click: async () => true } }
    })

    assert.equal(
        login.classifySignInMethod({
            index: 0,
            selector: 'tile >> nth=0',
            label: 'Email a code to u***@example.com',
            signature: 'd=m5.25 4h13.5a3.25'
        }),
        'EMAIL'
    )
    assert.equal(
        login.classifySignInMethod({
            index: 1,
            selector: 'tile >> nth=1',
            label: 'Usar tu contraseña',
            signature: 'data-testid=tile'
        }),
        'PASSWORD'
    )
    assert.equal(
        login.classifySignInMethod({
            index: 2,
            selector: 'tile >> nth=2',
            label: '输入验证器代码',
            signature: 'd=m8.25 9c.97 0 1.75.78 1.75 1.75v9.5'
        }),
        'TOTP'
    )
})

test('isApiPunchCardClaimChild ignores RewardsApp urlreward tasks while matching claim steps (#636)', async () => {
    const { isApiPunchCardClaimChild } = await import('../dist/rewards/api/actions/ApiPunchCards.js')

    assert.equal(
        isApiPunchCardClaimChild(
            'WW_pcchild2_urlreward_Sunday_RewardsApp_weekly_Exclusive_Novw4_2026_punchcard',
            'https://www.bing.com/search?q=bing&rnoreward=1'
        ),
        false
    )
    assert.equal(isApiPunchCardClaimChild('ENUS_pcchild1_urlreward_explore', 'https://www.bing.com/'), false)
    assert.equal(isApiPunchCardClaimChild('ENUS_pcchild5_claim_monthly_bonus', 'https://rewards.bing.com/'), true)
    assert.equal(isApiPunchCardClaimChild('ENUS_pcchild5_reward_punchcard', 'https://rewards.bing.com/'), true)
    assert.equal(isApiPunchCardClaimChild('ENUS_pcchild5_step', 'https://rewards.bing.com/redeem/000800000000'), true)
})

test('unknown-quota partial search earnings promote stagnant limit and do not cache premature daily completion (#646)', async () => {
    const { hasReachedMinimumSearchCap, searchStagnantLimit } =
        await import('../dist/rewards/browser/search/BrowserSearch.js')

    assert.equal(searchStagnantLimit(false, 0), 3)
    assert.equal(searchStagnantLimit(false, 12), 10)
    assert.equal(searchStagnantLimit(true, 0), 10)

    assert.equal(hasReachedMinimumSearchCap(true, 15), false)
    assert.equal(hasReachedMinimumSearchCap(true, 60), true)
    assert.equal(hasReachedMinimumSearchCap(false, 45), false)
    assert.equal(hasReachedMinimumSearchCap(false, 90), true)
})

test('a rendered card hash accepts the Bing offer id reported for that click', async () => {
    const { createRequire } = await import('node:module')
    const { reportBelongsToOffer } = createRequire(import.meta.url)('../dist/rewards/shared/OfferVerifier.js')

    assert.equal(reportBelongsToOffer('card:abc123', 'ENUS_quote_of_the_day'), true)
    assert.equal(reportBelongsToOffer('QuoteOffer', 'QuoteOffer_activation'), true)
    assert.equal(reportBelongsToOffer('QuoteOffer', 'OtherOffer'), false)
})

test('a known offer keeps the activity report received during the post-click wait', async t => {
    const { EventEmitter } = await import('node:events')
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const { BrowserRewardNavigator } = require('../dist/rewards/browser/actions/BrowserRewardNavigator.js')
    t.mock.method(require('../dist/browser/GhostClick.js'), 'ghostClick', async () => {})
    const context = new EventEmitter()
    const page = Object.assign(new EventEmitter(), {
        context: () => context,
        bringToFront: async () => {},
        url: () => 'about:blank',
        waitForLoadState: async () => {},
        isClosed: () => false
    })
    const navigator = new BrowserRewardNavigator({
        signal: new AbortController().signal,
        logger: { debug() {} },
        browser: { utils: { dismissMessages: async () => {} } },
        utils: {
            wait: async () => {
                context.emit('request', {
                    method: () => 'POST',
                    url: () => 'https://www.bing.com/msrewards/api/v1/reportactivity',
                    frame: () => ({ page: () => page }),
                    postDataJSON: () => ({ OfferId: 'Example' }),
                    response: async () => ({
                        ok: () => true,
                        json: async () => ({ ErrorDetail: { ErrorCode: 0 }, OfferComplete: true, EarnedCredits: 5 })
                    })
                })
            }
        }
    })
    const clicked = await navigator.click(page, { getAttribute: async () => null }, 'Example', {
        activationOnly: true,
        timeout: 1000
    })
    t.after(clicked.close)
    assert.equal(clicked.activityReport?.earnedCredits, 5)
    assert.equal(context.listenerCount('request'), 0)
})

test('a synthetic card:<hash> click settles after a non-crediting report without leaking abort listeners', async t => {
    const { EventEmitter, getEventListeners } = await import('node:events')
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const { BrowserRewardNavigator } = require('../dist/rewards/browser/actions/BrowserRewardNavigator.js')
    const controller = new AbortController()
    const context = new EventEmitter()
    const page = Object.assign(new EventEmitter(), {
        context: () => context,
        bringToFront: async () => {},
        url: () => 'https://www.bing.com/search?q=quote',
        waitForLoadState: async () => {},
        isClosed: () => false
    })
    t.mock.method(require('../dist/browser/GhostClick.js'), 'ghostClick', async () => {
        context.emit('request', {
            method: () => 'POST',
            url: () => 'https://www.bing.com/msrewards/api/v1/reportactivity',
            frame: () => ({ page: () => page }),
            postDataJSON: () => ({ OfferId: 'ENUS_non_crediting_probe' }),
            response: async () => ({
                ok: () => true,
                json: async () => ({ ErrorDetail: { ErrorCode: 0 }, OfferComplete: false, EarnedCredits: 0 })
            })
        })
    })
    let waitedMs = 0
    const navigator = new BrowserRewardNavigator({
        signal: controller.signal,
        logger: { debug() {} },
        browser: { utils: { dismissMessages: async () => {} } },
        utils: {
            wait: async ms => {
                waitedMs += ms
                await new Promise(resolve => setTimeout(resolve, ms))
            }
        }
    })
    const startedAt = Date.now()
    const clicked = await navigator.click(page, { getAttribute: async () => null }, 'card:synthetic123', {
        activationOnly: true,
        timeout: 15000
    })
    t.after(clicked.close)
    assert.equal(clicked.activityReport?.offerId, 'ENUS_non_crediting_probe')
    assert.equal(clicked.activityReport?.earnedCredits, 0)
    assert.ok(Date.now() - startedAt < 5000, 'Synthetic wait should settle after ~1.5s rather than full 15s timeout')
    assert.ok(waitedMs < 5000)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.equal(context.listenerCount('request'), 0)
})

test('level-up status distinguishes evidence for today from negations and multi-day counts', async () => {
    const { streaksFromLevelUpHtml } = await import('../dist/rewards/shared/parsers/LevelUpStreaks.js')
    const { isStreakCompleteToday } = await import('../dist/rewards/shared/Streaks.js')
    const read = status =>
        streaksFromLevelUpHtml(
            `<section id="levelup"><button>Check in to Bing app for 7 days ${status}</button></section>`
        )[0]
    for (const status of [
        'Not completed',
        'Not yet checked in',
        'In progress, 2 of 7 days completed',
        '2/7 days completed',
        'Completed 2 of 7 days'
    ]) {
        const streak = read(status)
        assert.ok(streak)
        assert.equal(isStreakCompleteToday(streak), false, status)
    }
    assert.equal(read('In progress, 2 of 7 days completed').completedDays, 2)
    assert.equal(read('2/7 days completed').activitiesTotal, 0)
    assert.equal(isStreakCompleteToday(read('2/7 days, completed today')), true)
    assert.equal(isStreakCompleteToday(read('7/7 days completed')), true)
    assert.equal(isStreakCompleteToday(read('7 of 7 Completed')), true)
    assert.equal(isStreakCompleteToday(read('Checked in')), true)
})

test('level-up buttons fill missing streak readings and leave flight streaks unchanged', async () => {
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const { mergeLevelUpStreaks, streaksFromLevelUpHtml } = require('../dist/rewards/shared/parsers/LevelUpStreaks.js')
    const RewardsPageParser = require('../dist/rewards/shared/parsers/RewardsPageParser.js').default
    const html = `<section id="levelup">
        <button type="button">Level up activities</button>
        <button type="button" aria-label="About Level up activities"></button>
        <button type="button">Complete the Daily Set for 7 days in a row</button>
        <button type="button" aria-valuenow="4" aria-valuemax="7">Search with Bing for 7 days in a row</button>
        <button type="button">Check in to Bing app for 7 days in a row <span>2/7</span></button>
        <button type="button">Search with Bing for 7 days in a row Completed</button>
        <button type="button">Set Bing as your default search engine for 14 days In progress</button>
        <button type="button">Get XBOX Game Pass Ultimate</button>
    </section>`

    const streaks = streaksFromLevelUpHtml(html)
    assert.deepEqual(streaks.map(streak => streak.partner).sort(), ['bing', 'bingapp', 'dailyset'])
    const daily = streaks.find(streak => streak.partner === 'dailyset')
    assert.equal(daily.isCurrentDayCompleted, false)
    assert.equal(daily.totalDays, 0)
    const app = streaks.find(streak => streak.partner === 'bingapp')
    assert.equal(app.completedDays, 2)
    assert.equal(app.totalDays, 7)
    const search = streaks.find(streak => streak.partner === 'bing')
    assert.equal(search.completedDays, 4)
    assert.equal(search.totalDays, 7)
    assert.equal(search.isCurrentDayCompleted, false)
    const completedSearch = streaksFromLevelUpHtml(
        '<section id="levelup"><button>Search with Bing for 7 days in a row Completed</button></section>'
    )
    assert.equal(completedSearch[0].isCurrentDayCompleted, true)
    assert.equal(completedSearch[0].partner, 'bing')

    const flightSearch = { ...search, completedDays: 6, totalDays: 7, isCurrentDayCompleted: true }
    const merged = mergeLevelUpStreaks([flightSearch], html)
    assert.equal(merged.find(streak => streak.partner === 'bing').completedDays, 6)
    assert.equal(merged.find(streak => streak.partner === 'bing').isCurrentDayCompleted, true)
    assert.equal(merged.find(streak => streak.partner === 'dailyset').partner, 'dailyset')

    const parser = new RewardsPageParser({
        logger: { event() {}, warn() {}, debug() {}, error() {} },
        isMobile: false,
        currentAccountEmail: null
    })
    const snapshot = parser.snapshotPage(html)
    assert.deepEqual(snapshot.streaks.map(streak => streak.partner).sort(), ['bing', 'bingapp', 'dailyset'])
})

test('AccountData.getDashboardData bounds cookie sync waits and resets round timeout budget (#652)', async () => {
    const { AccountData } = await import('../dist/rewards/shared/data/AccountData.js')

    let neverResolvedCleared = false
    let syncPromise
    const waits = []
    let calls = 0
    const bot = {
        signal: new AbortController().signal,
        isMobile: false,
        activePage: { isClosed: () => false },
        config: { globalTimeout: 300 },
        accountLocale: { acceptLanguage: 'en-US,en;q=0.9' },
        reactSnapshot: undefined,
        userData: { currentPoints: 0, initialPoints: 0, timezone: 'UTC' },
        browser: { userAgentManager: { getRequestHeaders: () => ({ 'user-agent': 'UA' }) } },
        sessionState: {
            getCachedCookies: () => [{ name: '_U', value: 'cached', domain: '.bing.com', path: '/' }],
            synchronize: () => {
                syncPromise = new Promise(resolve => {
                    const timer = setTimeout(() => {
                        neverResolvedCleared = true
                        resolve()
                    }, 5000)
                    timer.unref()
                })
                return syncPromise
            },
            browserRequest: async () => {
                calls++
                if (calls <= 2) throw new Error('tcp connect error (code 10013)')
                return {
                    status: 200,
                    data: { dashboard: { userStatus: { availablePoints: 250, isRewardsUser: true, counters: {} } } },
                    headers: {}
                }
            }
        },
        requestClient: {
            request: async () => {
                throw new Error('Failed to fetch (net::ERR_CONNECTION_RESET)')
            }
        },
        accountState: { observe() {}, initialBalance: 100, defer() {} },
        logger: { warn() {}, error() {}, debug() {}, event() {} },
        utils: { wait: async ms => waits.push(ms) }
    }

    const started = Date.now()
    const state = await new AccountData(bot, {}).getDashboardData()
    const elapsed = Date.now() - started

    assert.equal(state.dashboard.userStatus.availablePoints, 250)
    assert.equal(neverResolvedCleared, false, 'getDashboardData must not wait for stalled 5s synchronize()')
    assert.ok(elapsed < 2500, `bounded sync and fresh round deadline should finish promptly (elapsed=${elapsed}ms)`)
    assert.deepEqual(waits, [1500])
})

test('EdgeBrowsing falls back to regular browser identity when app-profile /earn omits Edge streak (#653)', async () => {
    const { EdgeBrowsing } = await import('../dist/rewards/shared/edge/EdgeBrowsing.js')

    const emptySnapshot = {
        offers: [],
        reportable: [],
        streaks: [{ partner: 'dailyset', isEnabled: true }],
        streakProtection: null,
        account: { availablePoints: 500, level: 2, pointsProgress: 0, pointsRemaining: 0, lifetimeEarn: 500 }
    }
    const browserVariantSnapshot = {
        offers: [],
        reportable: [],
        streaks: [
            {
                partner: 'edge',
                isEnabled: false,
                activationOfferId: 'edge_flight_1_ww_treatment_eligible',
                activationHash: 'hash_edge_714',
                activationActivityType: 714,
                activitiesCompleted: 0,
                activitiesTotal: 1,
                completedDays: 0,
                currentDay: 1,
                totalDays: 7,
                isCurrentDayCompleted: false,
                dailyPoints: [],
                destinationUrl: null,
                resetAt: null
            }
        ],
        streakProtection: null,
        account: { availablePoints: 500, level: 2, pointsProgress: 0, pointsRemaining: 0, lifetimeEarn: 500 }
    }
    const confirmedVariantSnapshot = {
        ...browserVariantSnapshot,
        streaks: [{ ...browserVariantSnapshot.streaks[0], isEnabled: true }]
    }

    let browserVariantCalls = 0
    const capturedHeaders = []
    let serverActionReported = false
    const bot = {
        signal: new AbortController().signal,
        isMobile: false,
        config: { rewardsMode: 'api' },
        accountLocale: { acceptLanguage: 'en-US,en;q=0.9' },
        userData: { geoLocale: 'US', timezoneOffset: '0' },
        reactSnapshot: emptySnapshot,
        reactSnapshots: { desktop: emptySnapshot, mobile: null },
        nextActions: { reportActivity: 'action_report_714' },
        browser: {
            userAgentManager: {
                getRequestHeaders: () => ({ 'User-Agent': 'Mozilla/5.0 RegularBrowser' })
            }
        },
        sessionState: {
            browserRequest: async req => {
                browserVariantCalls++
                capturedHeaders.push(req.headers)
                return { status: 200, data: browserVariantCalls === 1 ? 'variant-1' : 'variant-2', headers: {} }
            }
        },
        pageParser: {
            snapshotPage: html => (html === 'variant-1' ? browserVariantSnapshot : confirmedVariantSnapshot)
        },
        rewards: {
            refreshEarnSnapshot: async () => emptySnapshot,
            getDashboardData: async () => ({ dashboard: {} }),
            reportServerAction: async () => {
                serverActionReported = true
                return { status: 200, acknowledged: false, availablePoints: 500 }
            }
        },
        utils: {
            randomDelay: () => 0,
            wait: async () => undefined
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} }
    }

    const edge = new EdgeBrowsing(bot)
    const outcome = await edge.activate({ dashboard: {} })
    assert.equal(serverActionReported, true)
    assert.equal(browserVariantCalls, 2, 'Should use browser-variant fallback for both discovery and confirmation')
    assert.equal(capturedHeaders[0]['User-Agent'] ?? capturedHeaders[0]['user-agent'], 'Mozilla/5.0 RegularBrowser')
    assert.equal(outcome.status, 'activated')
    assert.equal(outcome.reason, 'activation-confirmed')

    const alreadyActiveOutcome = await edge.activate({ dashboard: {} })
    assert.equal(alreadyActiveOutcome.status, 'already-active')
    assert.equal(alreadyActiveOutcome.reason, 'already-active')
})

test('ApiSearch unknown-quota probe runs cooldown recovery before stopping when searchDelay is enabled', async t => {
    const { ApiSearch } = await import('../dist/rewards/api/search/ApiSearch.js')
    const { SearchQueryQueue } = await import('../dist/rewards/shared/query/SearchQueryQueue.js')

    const makeProbeBot = () => {
        const waits = []
        const activities = []
        const bot = {
            isMobile: true,
            signal: new AbortController().signal,
            config: {
                sessionPath: '',
                globalTimeout: 5000,
                searchSettings: { runOnZeroPoints: false, searchDelay: { min: 10, max: 20 } }
            },
            userData: { currentPoints: 100, timezone: 'Asia/Ho_Chi_Minh' },
            utils: {
                formatDate: () => '12/19/2026',
                randomDelay: () => 10,
                randomNumber: () => 70000,
                wait: async ms => waits.push(ms)
            },
            browser: { userAgentManager: { isRealEdge: () => false } },
            rewards: {
                getEarnSearchQuota: async () => null,
                getDashboardData: async () => ({
                    dashboard: { userStatus: { availablePoints: bot.userData.currentPoints, counters: {} } }
                })
            },
            logger: { debug() {}, info() {}, warn() {}, error() {}, success() {}, event() {} },
            recordActivity: (name, result) => activities.push({ name, result })
        }
        return { bot, waits, activities }
    }

    t.mock.method(SearchQueryQueue.prototype, 'prepare', async () => 20)
    t.mock.method(SearchQueryQueue.prototype, 'next', async () => ({ text: 'probe query', source: 'local' }))

    // Case 1: Initial cooldown (0 pts on searches 1..3), then earns after 1 cooldown pause.
    const initialCooldown = makeProbeBot()
    const search1 = new ApiSearch(initialCooldown.bot)
    let call1 = 0
    t.mock.method(search1.searchApi, 'report', async () => {
        call1++
        // Calls 1..3 stagnant (cooldown), then calls 4..5 credit +3 each, then exhausts probe after cooldowns.
        if (call1 === 4 || call1 === 5) initialCooldown.bot.userData.currentPoints += 3
        return { ig: 'fixture', balance: initialCooldown.bot.userData.currentPoints }
    })
    assert.equal(await search1.search(true), null)
    assert.ok(call1 > 5, `Expected search to resume past initial 3-search cooldown (calls=${call1})`)
    assert.ok(
        initialCooldown.waits.some(ms => ms === 70000),
        'Expected cooldown recovery wait to run'
    )
    assert.equal(initialCooldown.bot.userData.currentPoints, 106)
    assert.equal(initialCooldown.activities.at(-1).result.pointsKnown, false)

    // Case 2: Zero points genuinely available -> runs 1 initial cooldown check, then stops cleanly at 6 searches.
    const emptyProbe = makeProbeBot()
    const search2 = new ApiSearch(emptyProbe.bot)
    const report2 = t.mock.method(search2.searchApi, 'report', async () => ({ ig: 'fixture', balance: 100 }))
    assert.equal(await search2.search(true), null)
    assert.equal(report2.mock.callCount(), 6)
    assert.equal(emptyProbe.waits.filter(ms => ms === 70000).length, 1)
})

test('DailyCheckIn retries Level 3 stub verification and falls back to SAAndroid when SAIOS is unconfirmed', async () => {
    const { DailyCheckIn } = await import('../dist/rewards/app/actions/DailyCheckIn.js')

    const submittedChannels = []
    const verifyCalls = []
    const promotion = {
        name: 'gamification_sapphire_dailycheckin',
        attributes: {
            offerid: 'gamification_sapphire_dailycheckin',
            type: 'checkin',
            max: '0',
            last_updated: '0001-01-01T00:00:00Z'
        }
    }

    let balance = 500
    const bot = {
        isMobile: true,
        signal: new AbortController().signal,
        accessTokens: { mobile: 'token' },
        appIdentity: { channel: 'SAAndroid', userAgent: 'BingApp/34.5' },
        userData: { geoLocale: 'VN', timezone: 'Asia/Ho_Chi_Minh', currentPoints: 500 },
        utils: {
            formatDate: ts => new Date(ts).toISOString().slice(0, 10),
            wait: async () => undefined
        },
        rewards: {
            refreshEarnSnapshot: async () => ({ streaks: [] }),
            getCurrentPoints: async () => balance
        },
        appPlatform: {
            getDashboard: async () => ({
                code: 0,
                response: { balance, promotions: [promotion] }
            }),
            submitActivity: async payload => {
                submittedChannels.push(payload.channel)
                if (payload.channel === 'SAAndroid') balance = 510
                return { status: 200, data: { code: 0, response: { balance } }, previousBalance: 500 }
            },
            verifyActivity: async (_promo, _headers, channel, options) => {
                verifyCalls.push({ channel, maxAttempts: options.maxAttempts })
                if (channel === 'SAAndroid') {
                    return {
                        status: 'confirmed',
                        reason: 'offer-progress-verified',
                        pointsGained: 10,
                        pointsKnown: true
                    }
                }
                return {
                    status: 'unconfirmed',
                    reason: 'offer-progress-unchanged',
                    pointsGained: 0,
                    pointsKnown: false
                }
            }
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} }
    }

    const result = await new DailyCheckIn(bot).run(promotion)
    assert.deepEqual(submittedChannels, ['SAIOS', 'SAAndroid'])
    assert.equal(verifyCalls[0].channel, 'SAIOS')
    assert.equal(verifyCalls[0].maxAttempts, 3)
    assert.equal(result.status, 'confirmed')
    assert.equal(result.pointsGained, 10)
})

test('SearchQueryQueue deduplicates topics and queries across Desktop and Mobile within an account run', async () => {
    const { SearchQueryQueue } = await import('../dist/rewards/shared/query/SearchQueryQueue.js')

    const bot = {
        isMobile: false,
        usedSearchTopics: new Set(),
        usedSearchQueries: new Set(),
        accountLocale: { language: 'vi', country: 'VN', locale: 'vi-VN' },
        userData: { langCode: 'vi', geoLocale: 'VN' },
        config: {
            searchSettings: {
                useAccountLocale: true,
                clusterSearch: true,
                queryEngines: ['google', 'wikipedia']
            }
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} }
    }

    const staticTopics = [
        { text: 'ket qua bong da hom nay', source: 'rss.googleTrends.local' },
        { text: 'cau lac bo bong da al-nassr', source: 'rss.googleTrends.local' },
        { text: 'dau diesel', source: 'rss.googleTrends.local' }
    ]
    const makeCore = () => ({
        getTopics: async forceRefresh =>
            forceRefresh ? [{ text: 'Wikipedia bai moi', source: 'wikirandom' }] : staticTopics,
        getCluster: async main => [
            { ...main, topic: main, locale: { mode: 'account', language: 'vi', country: 'VN' } },
            {
                text: `${main.text} moi nhat`,
                source: 'bing.suggestions',
                topic: main,
                locale: { mode: 'account', language: 'vi', country: 'VN' }
            }
        ]
    })

    // Desktop consumes the first 2 topics (3 emitted queries; 4th query in cluster 2 is left un-emitted).
    const desktopQueue = new SearchQueryQueue(bot, makeCore())
    await desktopQueue.prepare()
    const desktopEmitted = [
        (await desktopQueue.next()).text,
        (await desktopQueue.next()).text,
        (await desktopQueue.next()).text
    ]
    assert.deepEqual(desktopEmitted, [
        'ket qua bong da hom nay',
        'ket qua bong da hom nay moi nhat',
        'cau lac bo bong da al-nassr'
    ])

    // Mobile starts a brand-new SearchQueryQueue sharing BotContext: zero overlap with Desktop!
    bot.isMobile = true
    const mobileQueue = new SearchQueryQueue(bot, makeCore())
    await mobileQueue.prepare()
    const mobileEmitted = [
        (await mobileQueue.next()).text,
        (await mobileQueue.next()).text,
        (await mobileQueue.next()).text,
        (await mobileQueue.next()).text
    ]
    assert.equal(
        mobileEmitted.some(q => desktopEmitted.includes(q)),
        false,
        `Mobile emitted duplicate Desktop query: ${JSON.stringify(mobileEmitted)}`
    )
    assert.deepEqual(mobileEmitted, [
        'dau diesel',
        'dau diesel moi nhat',
        'Wikipedia bai moi',
        'Wikipedia bai moi moi nhat'
    ])
})
