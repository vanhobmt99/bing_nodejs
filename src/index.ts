import cluster from 'node:cluster'
import { createBot } from './core/createBot'
import { loadConfig } from './config/Load'
import { beginSessionJob } from './config/Preflight'
import { checkNodeVersion } from './config/Validator'
import { flushRunResources, installProcessLifecycle } from './core/ProcessLifecycle'
import { installClusterStdinRelay, teardownClusterStdinRelay } from './browser/auth/methods/LoginUtils'
import { logSystemMessage } from './logging/LogEvent'

async function main(): Promise<void> {
    checkNodeVersion()
    const bot = createBot(loadConfig())
    installProcessLifecycle(bot.context)
    if (cluster.isPrimary) installClusterStdinRelay(bot.context.cancellation.signal)
    let release: (() => void) | undefined
    try {
        await bot.initialize()
        if (cluster.isPrimary) release = beginSessionJob(bot.context.config)
        await bot.run()
    } finally {
        if (cluster.isPrimary) {
            teardownClusterStdinRelay()
            try {
                await bot.context.sessions.closeAll()
                await flushRunResources()
            } finally {
                release?.()
                if (process.connected) process.disconnect()
            }
        }
    }
}

if (require.main === module) {
    main().catch(async (error: unknown) => {
        logSystemMessage('error', 'MAIN-ERROR', error instanceof Error ? error.message : String(error))
        await flushRunResources()
        process.exitCode = 1
        if (process.connected) process.disconnect()
    })
}
