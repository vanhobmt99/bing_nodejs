import { spawnSync, type ChildProcess } from 'node:child_process'
import rebrowser, { type Browser, type BrowserContext } from 'patchright'
import { BrowserFingerprintWithHeaders, FingerprintGenerator } from 'fingerprint-generator'

import type { BotContext } from '../core/BotContext'
import { clearStorageState, loadSession, saveFingerprint } from '../session/SessionStore'
import { hasDesktopBingCookieSignature, stripDesktopBingTrackingCookies } from '../session/SessionState'
import { fingerprintMatchesLocale } from '../util/Locale'
import { buildBrowserProxy } from '../../scripts/lib/proxy.cjs'
import { UserAgentManager } from './UserAgent'
import { resolveBrowserRuntime, fingerprintOperatingSystem, browserLocaleArgs } from './BrowserRuntime'
import { newRewardsBrowserContext } from './RewardsBrowserContext'
import { browserTimeout } from './BrowserTiming'
import { onBrowserPageCrash } from './BrowserPageHealth'

import type { Account } from '../core/Account'

interface BrowserCreationResult {
    context: BrowserContext
}

export const BROWSER_CLOSE_TIMEOUT_MS = 10000

interface PatchrightInternal {
    _connection?: {
        toImpl?: (client: unknown) => unknown
    }
}

interface InternalBrowserObject {
    options?: {
        browserProcess?: {
            process?: ChildProcess
        }
    }
}

function resolveBrowserChildProcess(browser: Browser): ChildProcess | null {
    try {
        const impl = (rebrowser as unknown as PatchrightInternal)._connection?.toImpl?.(browser) as
            InternalBrowserObject | undefined
        return impl?.options?.browserProcess?.process ?? null
    } catch {
        return null
    }
}

function forceTerminateBrowserProcess(child: ChildProcess | null, platform: NodeJS.Platform = process.platform): void {
    if (!child) return
    const pid = child.pid
    if (typeof pid === 'number' && pid > 0 && child.exitCode === null && !child.killed) {
        try {
            if (platform === 'win32') {
                spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
                    stdio: 'ignore',
                    windowsHide: true,
                    timeout: 5000
                })
            } else {
                try {
                    process.kill(-pid, 'SIGKILL')
                } catch {
                    process.kill(pid, 'SIGKILL')
                }
            }
        } catch {
            // Process may have exited between the status check and kill signal
        }
    }

    const streams = new Set<unknown>([child.stdin, child.stdout, child.stderr, ...(child.stdio ?? [])])
    for (const stream of streams) {
        if (!stream || typeof stream !== 'object') continue
        const handle = stream as { destroy?: () => void; unref?: () => void }
        try {
            handle.destroy?.()
        } catch {
            // Ignore already-closed stdio handles
        }
        try {
            handle.unref?.()
        } catch {
            // Ignore handles without unref support
        }
    }
    try {
        child.unref?.()
    } catch {
        // Ignore
    }
}

export async function closeBrowserWithTimeout(
    browser: Pick<Browser, 'close'>,
    child: ChildProcess | null,
    timeoutMs = BROWSER_CLOSE_TIMEOUT_MS,
    platform: NodeJS.Platform = process.platform
): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const closed = await Promise.race([
            browser.close().then(
                () => true,
                () => true
            ),
            new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs)
                timer.unref()
            })
        ])
        if (!closed) {
            forceTerminateBrowserProcess(child, platform)
        }
        return closed
    } finally {
        if (timer) clearTimeout(timer)
    }
}

class BrowserManager {
    private readonly bot: BotContext
    private readonly fingerprintGenerator = new FingerprintGenerator()
    private rootBrowser: Browser | null = null
    private rootBrowserProcess: ChildProcess | null = null
    private rootAccountEmail = ''
    get activeBrowserCount(): number {
        return this.rootBrowser?.isConnected() ? 1 : 0
    }
    readonly userAgentManager: UserAgentManager

    constructor(bot: BotContext) {
        this.bot = bot
        this.userAgentManager = new UserAgentManager(bot)
    }

    async createBrowser(account: Account, { fresh = false } = {}): Promise<BrowserCreationResult> {
        const hasProxy = Boolean(account.proxy.url)
        const ignoreCertificateErrors = hasProxy && this.bot.config.proxy.ignoreCertificateErrors
        const runtime = resolveBrowserRuntime({
            configuredHeadless: this.bot.config.headless,
            ignoreCertificateErrors
        })

        let browser = this.rootBrowser
        const reusable = browser?.isConnected() === true && this.rootAccountEmail === account.email

        if (!reusable) {
            await this.closeBrowserProcess()
            const proxyConfig = buildBrowserProxy(account.proxy)

            if (ignoreCertificateErrors) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'BROWSER-SECURITY',
                    'TLS certificate verification is disabled by proxy.ignoreCertificateErrors'
                )
            }

            this.bot.logger.debug(
                this.bot.isMobile,
                'BROWSER',
                `Launching bundled Chromium | headless=${runtime.headless} (${runtime.headlessReason}) | platform=${process.platform}/${process.arch} | clicks=GhostCursor | proxy=${hasProxy ? 'yes' : 'no'} | tls=${ignoreCertificateErrors ? 'verification-disabled' : 'verified'} | sandbox=${runtime.sandboxDisabled ? 'disabled-root' : 'enabled'}`
            )

            try {
                browser = await rebrowser.chromium.launch({
                    headless: runtime.headless,
                    ...(proxyConfig && { proxy: proxyConfig }),
                    args: [...runtime.args, ...browserLocaleArgs(this.bot.accountLocale)]
                })
                this.rootBrowser = browser
                this.rootBrowserProcess = resolveBrowserChildProcess(browser)
                this.rootAccountEmail = account.email
                this.bot.logger.info(this.bot.isMobile, 'BROWSER-RESOURCES', `pid=${process.pid} | browsers=1`)

                const version = browser.version()
                const isRealEdge = /^Edg(A)?\//i.test(version)
                this.userAgentManager.setEngineVersion(version, { isRealEdge })
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'BROWSER-ENGINE',
                    `Detected bundled engine "${version}" | isRealEdge=${isRealEdge} | browser and app Chrome versions follow this engine`
                )
            } catch (error) {
                if (browser) {
                    await closeBrowserWithTimeout(browser, resolveBrowserChildProcess(browser))
                }
                this.rootBrowser = null
                this.rootBrowserProcess = null
                this.rootAccountEmail = ''
                const errorMessage = error instanceof Error ? error.message : String(error)
                this.bot.logger.error(this.bot.isMobile, 'BROWSER', `Browser launch failed: ${errorMessage}`)
                throw error
            }
        } else {
            this.bot.logger.debug(
                this.bot.isMobile,
                'BROWSER',
                `Reusing Chromium process | platform=${process.platform}/${process.arch} | account=${account.email}`
            )
        }

        if (!browser) throw new Error('Chromium process is unavailable')

        try {
            const session = loadSession(this.bot.config.sessionPath, account.email, this.bot.isMobile)
            if (session && (session.unrelatedCookiesRemoved || session.originsRemoved)) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'SESSION',
                    `Cleaned saved session | unrelatedCookiesRemoved=${session.unrelatedCookiesRemoved} | originsRemoved=${session.originsRemoved} | keeping=Microsoft/Bing/MSN cookies`
                )
            }

            const shouldUseFingerprint = this.bot.isMobile
                ? account.saveFingerprint.mobile
                : account.saveFingerprint.desktop

            const savedFingerprint = shouldUseFingerprint ? session?.fingerprint : null
            const profileMatches =
                !savedFingerprint || this.userAgentManager.matchesFingerprint(savedFingerprint, this.bot.isMobile)
            const reuseFingerprint =
                savedFingerprint && profileMatches && fingerprintMatchesLocale(savedFingerprint, this.bot.accountLocale)

            const restoredStorageState =
                !fresh && session?.storageState && reuseFingerprint ? session.storageState : null
            // Desktop and mobile authentication must remain independent. Copying desktop
            // cookies over a verified mobile session can leave searches signed in but uncredited.

            if (!fresh && session?.expiredCookiesRemoved && !session.storageState?.cookies.length) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'SESSION',
                    'Saved session has no usable cookies after expiry cleanup. Sign-in may be required.'
                )
            } else if (restoredStorageState && session) {
                const ageMinutes = Math.max(0, Math.floor((Date.now() - session.updatedAt) / 60000))
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'SESSION',
                    `Restoring saved browser session | cookies=${restoredStorageState.cookies.length} | origins=${restoredStorageState.origins.length} | ageMinutes=${ageMinutes}` +
                        (session.expiredCookiesRemoved
                            ? ` | expiredCookiesRemoved=${session.expiredCookiesRemoved}`
                            : '')
                )
            } else if (fresh) {
                this.bot.logger.info(this.bot.isMobile, 'SESSION', 'Starting a fresh sign-in without saved cookies')
            } else if (session?.storageState) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'SESSION',
                    `Discarding saved cookies because the paired fingerprint is unavailable or incompatible | shouldUseFingerprint=${shouldUseFingerprint} | savedFingerprintPresent=${!!session.fingerprint} | profileMatch=${profileMatches} | localeMatch=${!!savedFingerprint && fingerprintMatchesLocale(savedFingerprint, this.bot.accountLocale)}`
                )
            } else {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'SESSION',
                    'No saved browser session found; login may be required'
                )
            }

            if (savedFingerprint && !reuseFingerprint) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'BROWSER-FINGERPRINT',
                    `Saved fingerprint locale or browser profile changed; generating a replacement for ${this.bot.accountLocale.locale}`
                )
            }

            let fingerprint: BrowserFingerprintWithHeaders
            if (reuseFingerprint && savedFingerprint) {
                fingerprint = await this.userAgentManager.updateFingerprintUserAgent(
                    savedFingerprint,
                    this.bot.isMobile
                )
            } else {
                fingerprint = await this.generateFingerprint(this.bot.isMobile)
            }

            const screen = fingerprint.fingerprint.screen
            let effectiveStorageState = restoredStorageState
            if (
                this.bot.isMobile &&
                effectiveStorageState &&
                hasDesktopBingCookieSignature(effectiveStorageState.cookies, screen.width, screen.devicePixelRatio)
            ) {
                const stripped = stripDesktopBingTrackingCookies(effectiveStorageState.cookies)
                if (stripped.removed > 0) {
                    effectiveStorageState = { ...effectiveStorageState, cookies: stripped.cookies }
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'SESSION',
                        `Stripped ${stripped.removed} desktop-flavored Bing tracking cookie(s) from restored mobile session`
                    )
                }
            }

            const context = await newRewardsBrowserContext(
                browser,
                fingerprint,
                {
                    permissions: [],
                    ignoreHTTPSErrors: ignoreCertificateErrors,
                    ...(effectiveStorageState ? { storageState: effectiveStorageState } : {}),
                    ...(this.bot.isMobile
                        ? {
                              isMobile: true,
                              hasTouch: true,
                              deviceScaleFactor: screen.devicePixelRatio,
                              viewport: { width: screen.width, height: screen.height },
                              screen: { width: screen.width, height: screen.height }
                          }
                        : {})
                },
                browserTimeout(this.bot)
            )

            const isMobile = this.bot.isMobile
            context.on('page', p => {
                onBrowserPageCrash(p, () =>
                    this.bot.logger.warn(isMobile, 'BROWSER', `Browser tab crashed | url=${p.url()}`)
                )
            })
            context.on('close', () => this.bot.logger.debug(this.bot.isMobile, 'BROWSER', 'Browser context closed'))

            if (shouldUseFingerprint) {
                if (session?.storageState && !profileMatches) {
                    clearStorageState(this.bot.config.sessionPath, account.email, this.bot.isMobile)
                }
                saveFingerprint(this.bot.config.sessionPath, account.email, this.bot.isMobile, fingerprint)
            }

            this.bot.logger.debug(
                this.bot.isMobile,
                'BROWSER',
                `Created context | profile=${this.bot.isMobile ? 'android-browser' : 'rewards-desktop-app'} | engine=${browser.version()} | locale=${this.bot.accountLocale.locale} | Accept-Language="${this.bot.accountLocale.acceptLanguage}" | User-Agent: "${fingerprint.fingerprint.navigator.userAgent}"`
            )
            this.bot.logger.debug(
                this.bot.isMobile,
                'BROWSER-FINGERPRINT',
                `platform=${fingerprint.fingerprint.navigator.platform} | screen=${screen.width}x${screen.height}` +
                    ` | pixelRatio=${screen.devicePixelRatio} | persisted=${shouldUseFingerprint}`
            )

            return { context }
        } catch (error) {
            await this.closeBrowserProcess()
            throw error
        }
    }

    async closeBrowserProcess(): Promise<void> {
        const browser = this.rootBrowser
        const child = this.rootBrowserProcess
        this.rootBrowser = null
        this.rootBrowserProcess = null
        this.rootAccountEmail = ''
        if (!browser) return

        const closed = await closeBrowserWithTimeout(browser, child)
        this.bot.logger.info(
            this.bot.isMobile,
            'BROWSER-RESOURCES',
            `pid=${process.pid} | browsers=${this.activeBrowserCount}`
        )
        if (closed) {
            this.bot.logger.debug(this.bot.isMobile, 'CLOSE-BROWSER', 'Chromium process closed')
        } else {
            this.bot.logger.warn(
                this.bot.isMobile,
                'CLOSE-BROWSER',
                `Chromium close timed out after ${Math.round(BROWSER_CLOSE_TIMEOUT_MS / 1000)}s; force-released browser handles`
            )
        }
    }

    private async generateFingerprint(isMobile: boolean): Promise<BrowserFingerprintWithHeaders> {
        const fingerPrintData = this.fingerprintGenerator.getFingerprint({
            devices: isMobile ? ['mobile'] : ['desktop'],
            operatingSystems: isMobile ? ['android'] : [fingerprintOperatingSystem()],
            browsers: [{ name: 'chrome' }],
            locales: this.bot.accountLocale.acceptedLocales
        })

        return this.userAgentManager.updateFingerprintUserAgent(fingerPrintData, isMobile)
    }
}

export default BrowserManager
