import type { BotContext } from '../../../core/BotContext'
import type { Counters, BasePromotion, RewardsState } from '../../types/RewardsState'
import type { MissingSearchPoints } from '../../types/Points'
import type { EarnSearchQuota } from '../parsers/RewardsPageParser'
import { pointDelta, pointValue, promotionProgress } from '../PointAccounting'
import { logSearchDiagnostic } from '../../../logging/SearchDiagnostic'

export function toSearchCounter(offerId: string, counter: { max: number; progress: number }): BasePromotion {
    return {
        name: offerId,
        offerId,
        title: offerId,
        description: '',
        destinationUrl: '',
        promotionType: 'search',
        promotionSubtype: '',
        attributes: {},
        complete: counter.progress >= counter.max,
        priority: 0,
        isHidden: false,
        pointProgress: counter.progress,
        pointProgressKnown: true,
        pointProgressMax: counter.max,
        pointProgressMaxKnown: true,
        activityProgress: 0,
        activityProgressMax: 0,
        exclusiveLockedFeatureStatus: ''
    }
}

function withoutPcPlaceholder(counters: Counters): Counters {
    return counters.pcSearch?.every(counter => counter.pointProgressMax === 0)
        ? { ...counters, pcSearch: undefined, pcSearchPlaceholder: true }
        : counters
}

export function applyEarnSearchQuota(counters: Counters, quota: EarnSearchQuota | null | undefined): Counters {
    counters = withoutPcPlaceholder(counters)
    if (!quota) return counters
    if (counters.pcSearch !== undefined && counters.mobileSearch !== undefined) return counters
    // Earn can return 0/0 while the dashboard still has desktop points available.
    const pcSearch =
        counters.pcSearch ?? (quota.pc && quota.pc.max > 0 ? [toSearchCounter('pcSearch', quota.pc)] : undefined)
    return {
        ...counters,
        pcSearch,
        pcSearchPlaceholder: !pcSearch && (counters.pcSearchPlaceholder || quota.pc?.max === 0),
        mobileSearch:
            counters.mobileSearch ?? (quota.mobile ? [toSearchCounter('mobileSearch', quota.mobile)] : undefined)
    }
}

export async function resolveSearchCounters(bot: BotContext, data: RewardsState, fresh = false) {
    let counters = withoutPcPlaceholder(data.dashboard.userStatus.counters)
    const selected = bot.isMobile ? counters.mobileSearch : counters.pcSearch
    let source = selected || (!bot.isMobile && counters.pcSearchPlaceholder) ? 'dashboard' : 'unavailable'
    if (!counters.pcSearch || !counters.mobileSearch) {
        const earn = await bot.rewards?.getEarnSearchQuota?.(fresh)
        counters = applyEarnSearchQuota(counters, earn)
        if (!selected && (bot.isMobile ? earn?.mobile : earn?.pc)) source = 'earn-page'
    }

    const ruid = data.profile?.ruid
    const missing = bot.isMobile ? !counters.mobileSearch : !counters.pcSearch
    if (!missing) return { counters, source }
    if (!ruid) return { counters, source, errorCode: 'flyout-missing-account-id' }
    if (data.sourceInfo.source === 'bing-flyout') return { counters, source, errorCode: 'flyout-already-read' }
    const enabled = bot.isMobile ? bot.config.workers.doMobileSearch : bot.config.workers.doDesktopSearch
    if (!enabled) return { counters, source }

    const fallback = await bot.mode.accountData.getFlyoutSearchCounters(ruid)
    if (!fallback) return { counters, source, errorCode: 'flyout-unavailable' }
    const flyout = withoutPcPlaceholder(fallback)
    const pcSearch = counters.pcSearch ?? flyout.pcSearch
    const found = bot.isMobile ? flyout.mobileSearch : flyout.pcSearch
    return {
        counters: {
            ...counters,
            pcSearch,
            pcSearchPlaceholder: !pcSearch && (counters.pcSearchPlaceholder || flyout.pcSearchPlaceholder),
            mobileSearch: counters.mobileSearch ?? flyout.mobileSearch
        },
        source: found ? 'bing-flyout' : source,
        errorCode: found ? undefined : 'flyout-missing-counter'
    }
}

export interface SearchQuota {
    available: boolean
    earned: number
    max: number
    remaining: number
    counterKey?: string
}

export interface SearchQuotas {
    mobile: SearchQuota
    desktop: SearchQuota
    edge: SearchQuota
}

export class SearchProgress {
    private highestBalance?: number
    private unavailable?: { key: string; attempt: number }

    constructor(private readonly bot: BotContext) {}

    async getCounters(): Promise<Counters> {
        return (await this.getObservation()).counters
    }

    private async getObservation(): Promise<{ counters: Counters; balance: number }> {
        try {
            return await this.readCounters()
        } catch (error) {
            this.unavailable = undefined
            logSearchDiagnostic(this.bot, this.bot.isMobile, {
                stage: 'quota',
                status: 'unavailable',
                reason: 'quota-read-error',
                quotaAvailable: false,
                errorCode: error instanceof Error ? error.name : 'Error'
            })
            throw error
        }
    }

    private async readCounters(): Promise<{ counters: Counters; balance: number }> {
        const dashboard = await this.bot.rewards.getDashboardData()
        const balance = dashboard.dashboard.userStatus.availablePoints
        if (this.bot.userData && Number.isFinite(balance)) this.bot.userData.currentPoints = balance
        const { counters, source, errorCode } = await resolveSearchCounters(this.bot, dashboard, true)
        const quota = this.calculateQuotas(counters)[this.bot.isMobile ? 'mobile' : 'desktop']
        const reason = quota.available
            ? 'search-counter-read'
            : !this.bot.isMobile && counters.pcSearchPlaceholder
              ? 'pc-search-placeholder'
              : 'missing-or-invalid-search-counter'
        if (quota.available) {
            this.unavailable = undefined
        } else {
            const key = JSON.stringify([this.bot.currentAccountEmail, this.bot.isMobile, source, reason, errorCode])
            this.unavailable = { key, attempt: this.unavailable?.key === key ? this.unavailable.attempt + 1 : 1 }
        }
        logSearchDiagnostic(this.bot, this.bot.isMobile, {
            stage: 'quota',
            status: quota.available ? 'available' : 'unavailable',
            reason,
            source,
            ...(errorCode && { errorCode }),
            ...(this.unavailable && { attempt: this.unavailable.attempt }),
            quotaAvailable: quota.available,
            earned: quota.available ? quota.earned : null,
            remaining: quota.available ? quota.remaining : null,
            max: quota.available ? quota.max : null,
            balance: Number.isFinite(balance) ? balance : null
        })
        return { counters, balance }
    }

    async getMissing(isMobile: boolean): Promise<MissingSearchPoints> {
        const { counters, balance } = await this.getObservation()
        const missing = this.calculateMissing(counters, isMobile)
        // A new high can extend an unknown-quota probe, never establish device credit.
        if (Number.isFinite(balance)) {
            missing.balanceIncreased = this.highestBalance !== undefined && balance > this.highestBalance
            this.highestBalance = Math.max(this.highestBalance ?? balance, balance)
        }
        return missing
    }

    calculateMissing(counters: Counters, isMobile: boolean): MissingSearchPoints {
        const quotas = this.calculateQuotas(counters)
        const mobilePoints = quotas.mobile.remaining
        const desktopPoints = quotas.desktop.remaining
        const edgePoints = this.bot.browser.userAgentManager.isRealEdge() ? quotas.edge.remaining : 0
        const selected = isMobile
            ? [quotas.mobile]
            : this.bot.browser.userAgentManager.isRealEdge()
              ? [quotas.desktop, quotas.edge]
              : [quotas.desktop]

        return {
            available: selected.every(quota => quota.available),
            earnedPoints: selected.reduce((sum, quota) => sum + quota.earned, 0),
            counterKey: JSON.stringify(selected.map(quota => quota.counterKey)),
            mobilePoints,
            desktopPoints,
            edgePoints,
            totalPoints: isMobile ? mobilePoints : desktopPoints + edgePoints
        }
    }

    gained(before: MissingSearchPoints, after: MissingSearchPoints): number | null {
        if (
            before.available === false ||
            after.available === false ||
            !before.counterKey ||
            before.counterKey !== after.counterKey
        )
            return null
        return pointDelta(before.earnedPoints, after.earnedPoints)
    }

    calculateQuotas(counters: Counters): SearchQuotas {
        counters = withoutPcPlaceholder(counters)
        const pcCounters = counters.pcSearch ?? []
        const explicitEdgeCounters = pcCounters.filter(counter => this.isEdgeCounter(counter))
        const desktopCounters = explicitEdgeCounters.length
            ? pcCounters.filter(counter => !this.isEdgeCounter(counter))
            : pcCounters

        return {
            mobile: this.summarize(counters.mobileSearch),
            desktop: this.summarize(counters.pcSearch === undefined ? undefined : desktopCounters),
            edge: this.summarize(counters.pcSearch === undefined ? undefined : explicitEdgeCounters)
        }
    }

    private summarize(counters: BasePromotion[] | undefined): SearchQuota {
        if (counters === undefined) return { available: false, earned: 0, max: 0, remaining: 0 }
        const quota: SearchQuota = { available: true, earned: 0, max: 0, remaining: 0 }
        const identities: string[] = []
        for (const counter of counters) {
            const max = pointValue(counter.pointProgressMax)
            const earned = promotionProgress(counter)
            if (max === null || earned === null || earned > max)
                return { available: false, earned: 0, max: 0, remaining: 0 }
            quota.earned += earned
            quota.max += max
            quota.remaining += max - earned
            identities.push(JSON.stringify([counter.offerId, counter.name, max]))
        }
        quota.counterKey = JSON.stringify(identities.sort())
        return quota
    }

    private isEdgeCounter(counter: BasePromotion): boolean {
        return [counter.offerId, counter.name, counter.title, counter.promotionSubtype].some(
            value => typeof value === 'string' && /(^|[_\s-])edge([_\s-]|$)/i.test(value)
        )
    }
}
