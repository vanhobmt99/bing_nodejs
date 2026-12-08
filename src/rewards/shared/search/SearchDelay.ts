import type { BotContext } from '../../../core/BotContext'

type SearchDelayContext = Pick<BotContext, 'config' | 'logger' | 'signal' | 'utils'>

const COOLDOWN_PAUSE_MIN_MS = 65000
const COOLDOWN_PAUSE_MAX_MS = 95000

export async function waitBeforeSearch(bot: SearchDelayContext, isMobile: boolean, activity = 'search'): Promise<void> {
    bot.signal.throwIfAborted()
    const { min, max } = bot.config.searchSettings.searchDelay
    const waitMs = bot.utils.randomDelay(min, max)
    bot.logger.debug(isMobile, 'SEARCH-DELAY', `Search delay checked | activity=${activity} | waitMs=${waitMs}`)
    if (waitMs <= 0) return
    bot.logger.info(isMobile, 'SEARCH-DELAY', `Waiting before next search | activity=${activity} | waitMs=${waitMs}`)
    await bot.utils.wait(waitMs)
    bot.signal.throwIfAborted()
}

export async function waitForSearchCooldownRecovery(
    bot: SearchDelayContext,
    isMobile: boolean,
    context: string,
    reason: string
): Promise<boolean> {
    bot.signal.throwIfAborted()
    const maxDelay = bot.config.searchSettings.searchDelay.max
    if (bot.utils.randomDelay(maxDelay, maxDelay) <= 0) return false
    const cooldownPauseMs = bot.utils.randomNumber(COOLDOWN_PAUSE_MIN_MS, COOLDOWN_PAUSE_MAX_MS)
    bot.logger.info(
        isMobile,
        context,
        `${reason}; pausing ${Math.round(cooldownPauseMs / 1000)}s for rate-limit recovery`
    )
    await bot.utils.wait(cooldownPauseMs)
    bot.signal.throwIfAborted()
    return true
}
