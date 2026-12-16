const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

function getSessionDbPath(projectRoot, sessionPath) {
    const cwdHasConfig = fs.existsSync(path.resolve(process.cwd(), 'config.json'))
    const candidates = [
        path.resolve(process.cwd(), sessionPath, 'sessions.db'),
        ...[projectRoot, path.join(projectRoot, 'dist'), path.join(projectRoot, 'src')].map(root =>
            path.resolve(root, sessionPath, 'sessions.db')
        )
    ]
    const found = candidates.find(candidate => fs.existsSync(candidate))
    const fallback =
        !cwdHasConfig && projectRoot && fs.existsSync(path.join(projectRoot, 'config.json'))
            ? path.resolve(projectRoot, sessionPath, 'sessions.db')
            : candidates[0]
    return { dbPath: found ?? fallback, exists: Boolean(found), candidates }
}

function resolveSessionDirectory(sessionPath, projectRoot) {
    if (path.isAbsolute(sessionPath)) return path.normalize(sessionPath)
    if (fs.existsSync(path.resolve(process.cwd(), 'config.json')) || !projectRoot) {
        return path.resolve(process.cwd(), sessionPath)
    }
    return path.dirname(getSessionDbPath(projectRoot, sessionPath).dbPath)
}

// Reserve a separate SQLite file so the job's own workers can still share sessions.db.
function acquireSessionLock(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
    const lock = new DatabaseSync(`${dbPath}.lock`)
    try {
        lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE')
        return () => lock.close()
    } catch (error) {
        lock.close()
        if (error.errcode === 5 || error.errcode === 6) {
            throw Object.assign(new Error('Another job is using this session directory.'), { code: 'RUN_ACTIVE' })
        }
        throw error
    }
}

function openSessionDb(dbPath, { readonly = false } = {}) {
    const db = new DatabaseSync(dbPath, { readOnly: readonly })
    db.exec('PRAGMA busy_timeout = 5000')
    return db
}

function ensureSessionSchema(db) {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
            email TEXT NOT NULL,
            platform TEXT NOT NULL,
            storage_state TEXT,
            fingerprint TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (email, platform)
        );
        CREATE TABLE IF NOT EXISTS account_metadata (
            email TEXT PRIMARY KEY COLLATE NOCASE,
            resolved_region TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS search_completion (
            email TEXT NOT NULL COLLATE NOCASE,
            platform TEXT NOT NULL,
            local_date TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (email, platform, local_date)
        );
    `)
}

function closeSessionDb(db, { checkpoint = false } = {}) {
    if (checkpoint) {
        try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        } catch {
            /* Other readers may still hold the WAL. */
        }
    }
    try {
        db.close()
    } catch {
        /* A cleanup path may already have closed the connection. */
    }
}

function clearSessionRows(db, email) {
    const info = email
        ? db.prepare('DELETE FROM sessions WHERE LOWER(email) = LOWER(?)').run(email)
        : db.prepare('DELETE FROM sessions').run()
    try {
        if (email) db.prepare('DELETE FROM account_metadata WHERE LOWER(email) = LOWER(?)').run(email)
        else db.prepare('DELETE FROM account_metadata').run()
    } catch {
        /* Older databases may not have account metadata yet. */
    }
    try {
        if (email) db.prepare('DELETE FROM search_completion WHERE LOWER(email) = LOWER(?)').run(email)
        else db.prepare('DELETE FROM search_completion').run()
    } catch {
        /* Older databases may not have search completion yet. */
    }
    return Number(info.changes)
}

module.exports = {
    getSessionDbPath,
    resolveSessionDirectory,
    acquireSessionLock,
    openSessionDb,
    ensureSessionSchema,
    closeSessionDb,
    clearSessionRows
}
