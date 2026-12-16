import fs from 'node:fs'
import path from 'node:path'
import { getProjectRoot } from '../../scripts/lib/projectFiles.cjs'
import { acquireSessionLock, openSessionDb, resolveSessionDirectory } from '../../scripts/lib/sessionDatabase.cjs'
import { logSystemMessage } from '../logging/LogEvent'
import { loadAccounts, loadConfig } from './Load'
import { checkNodeVersion } from './Validator'
import type { Config } from './Config'

const minimumFreeBytes = 500 * 1024 * 1024

export function checkStorage(sessionPath: string, warn: (message: string) => void): void {
    const directory = resolveSessionDirectory(sessionPath, getProjectRoot(__dirname))
    const checked = new Set<number>()
    for (const location of [directory, process.cwd()]) {
        let target = location
        while (!fs.existsSync(target) && path.dirname(target) !== target) target = path.dirname(target)
        const stat = fs.statSync(target)
        if (!stat.isDirectory()) throw new Error('Expected a directory for runtime storage')
        if (location === directory) fs.accessSync(target, fs.constants.W_OK)
        if (checked.has(stat.dev)) continue
        checked.add(stat.dev)
        const disk = fs.statfsSync(target)
        const free = disk.bavail * disk.bsize
        if (free < minimumFreeBytes) warn(`Low disk space | freeMiB=${Math.floor(free / 1048576)} | thresholdMiB=500`)
    }
    const file = path.join(directory, 'sessions.db')
    if (!fs.existsSync(file)) return
    try {
        const db = openSessionDb(file, { readonly: true })
        try {
            const row = db.prepare('PRAGMA quick_check(1)').get()
            if (row?.quick_check !== 'ok') throw new Error('Integrity check failed')
        } finally {
            db.close()
        }
    } catch {
        throw new Error('Session SQLite check failed. Check database integrity, permissions and available space.')
    }
}

export function beginSessionJob(config: Config): () => void {
    const directory = resolveSessionDirectory(config.sessionPath, getProjectRoot(__dirname))
    const release = acquireSessionLock(path.join(directory, 'sessions.db'))
    try {
        checkStorage(config.sessionPath, message => logSystemMessage('warn', 'PREFLIGHT', message))
        return release
    } catch (error) {
        release()
        throw error
    }
}

if (require.main === module) {
    try {
        checkNodeVersion()
        let invalid = false
        const warn = (message: string) => logSystemMessage('warn', 'PREFLIGHT', message)
        const config = loadConfig({
            onWarning: message => {
                if (!message.startsWith('Missing config')) invalid = true
                warn(message.split(' | entered=')[0]!.split(' | fallback=')[0]!)
            }
        })
        const accounts = loadAccounts()
        checkStorage(config.sessionPath, warn)
        logSystemMessage(
            'info',
            'PREFLIGHT',
            `Accounts=${accounts.length} | mode=${config.rewardsMode} | clusters=${config.clusters} | accountTimeout=${config.accountTimeout}`
        )
        if (invalid) process.exitCode = 1
    } catch (error) {
        logSystemMessage(
            'error',
            'PREFLIGHT',
            error instanceof SyntaxError
                ? 'Invalid JSON configuration'
                : error instanceof Error
                  ? error.message
                  : 'Check failed'
        )
        process.exitCode = 1
    }
}
