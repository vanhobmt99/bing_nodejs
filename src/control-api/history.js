import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { writeJsonAtomic } from '../../scripts/lib/projectFiles.cjs'

export function historyVersion(file) {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
    const main = stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : 'missing'
    const pending = pendingFiles(file)
        .map(item => path.basename(item))
        .sort()
        .join(',')
    return pending ? `${main}|pending:${pending}` : main
}

export function hasPendingHistory(file) {
    return pendingFiles(file).length > 0
}

export function queueRunHistory(file, entry) {
    const dir = `${file}.pending`
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeJsonAtomic(path.join(dir, `${entry.runId}.json`), [entry], { backup: false })
}

function pendingFiles(file) {
    const dir = `${file}.pending`
    if (!fs.existsSync(dir)) return []
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(item => item.isFile() && /^[a-f0-9-]{36}\.json$/i.test(item.name))
        .map(item => path.join(dir, item.name))
}

export function loadRunHistory(file, limit, onWarning) {
    try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (!Array.isArray(saved)) throw new Error('Expected an array of run summaries')
        const valid = saved.filter(
            item =>
                item &&
                typeof item === 'object' &&
                Array.isArray(item.run?.accounts) &&
                item.run.accounts.every(account => account && typeof account.email === 'string')
        )
        if (valid.length !== saved.length)
            onWarning('Some saved run summaries were invalid; showing the remaining history.')
        return valid.slice(0, limit)
    } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
    }
}

export function appendRunHistory(file, entries, limit, onWarning) {
    if (!entries.length && !pendingFiles(file).length) return loadRunHistory(file, limit, onWarning)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    // Serialize the read/modify/write across CLI and API processes. SQLite releases
    // the lock even on process death. All summaries stay in the atomic JSON file.
    const lock = new DatabaseSync(`${file}.lock`)
    try {
        lock.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE')
        const saved = loadRunHistory(file, limit, onWarning)
        const recovered = []
        const imported = []
        for (const pending of pendingFiles(file)) {
            try {
                const [entry] = loadRunHistory(pending, 1, onWarning)
                if (!entry || path.basename(pending) !== `${entry.runId}.json`) throw new Error('Invalid summary')
                recovered.push(entry)
                imported.push(pending)
            } catch {
                onWarning('Could not recover a pending run summary. The file was preserved.')
            }
        }
        const seen = new Set()
        const history = [...entries, ...recovered, ...saved]
            .filter(entry => {
                if (!entry.runId) return true
                if (seen.has(entry.runId)) return false
                seen.add(entry.runId)
                return true
            })
            .sort((a, b) => String(b.endedAt ?? '').localeCompare(String(a.endedAt ?? '')))
        const retained = history.slice(0, limit)
        if (entries.length || imported.length) writeJsonAtomic(file, retained, { backup: false })
        for (const pending of imported) {
            try {
                fs.unlinkSync(pending)
            } catch {
                onWarning('Could not clean up a recovered run summary.')
            }
        }
        return retained
    } finally {
        lock.close()
    }
}

export function toHistoryRecord(entry) {
    return {
        runId: entry.runId ?? entry.run?.runId ?? entry.exit?.runId ?? null,
        operation: entry.run?.operation ?? entry.exit?.operation ?? 'rewards',
        sessionGeneration: entry.run?.sessionGeneration ?? null,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        exit: entry.exit,
        version: entry.run?.version ?? null,
        status: entry.exit?.status ?? entry.run?.status ?? null,
        executionComplete: entry.exit?.executionComplete ?? entry.run?.executionComplete ?? null,
        collected: entry.run?.collected ?? null,
        pointsKnown: entry.run?.pointsKnown ?? false,
        completion: entry.run?.completion ?? null,
        accounts: (entry.run?.accounts ?? []).map(account => ({
            email: account.email,
            level: account.level ?? null,
            pointsProgress: account.pointsProgress ?? null,
            pointsRemaining: account.pointsRemaining ?? null,
            lifetimeEarn: account.lifetimeEarn ?? null,
            accountUpdatedAt: account.accountUpdatedAt ?? null,
            resetAt: account.resetAt ?? null,
            resetAtSource: account.resetAtSource ?? null,
            status: account.status ?? null,
            durationSeconds: account.durationSeconds ?? null,
            initialPoints: account.initialPoints ?? null,
            currentBalance: account.finalPoints ?? account.live?.balance ?? null,
            collected: account.pointsKnown === false ? null : (account.collectedPoints ?? account.live?.gained ?? null),
            pointsKnown: account.pointsKnown !== false,
            success: account.success,
            error: account.error,
            completion: account.completion ?? null,
            bySource: account.live?.bySource ?? null,
            unattributed: account.live?.unattributed ?? null,
            earnable: account.earnable ?? null,
            appQuotaState: account.appQuotaState ?? null,
            searchSummary: account.searchSummary ?? null,
            activities: account.activities ?? [],
            streaks: account.streaks ?? [],
            punchCards: account.punchCards ?? [],
            streakProtection: account.streakProtection ?? null,
            edgeBrowsing: account.edgeBrowsing ?? null
        }))
    }
}
