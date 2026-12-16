import type { StreakState } from './RewardsPageParser'

export interface LevelUpControl {
    text: string
    valueNow: number | null
    valueMax: number | null
    valueText: string
}

function visibleText(value: string): string {
    return value
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, code: string) => safeCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => safeCodePoint(Number.parseInt(code, 16)))
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
}

function safeCodePoint(code: number): string {
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
}

function numberOrNull(value: string | null): number | null {
    if (!value) return null
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function attribute(tag: string, name: string): string | null {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)
    return match ? (match[1] ?? match[2] ?? '') : null
}

function sectionInner(html: string, id: string): string | null {
    const open = new RegExp(`<section\\b[^>]*\\bid=["']${id}["'][^>]*>`, 'i').exec(html)
    if (!open) return null
    const start = open.index + open[0].length
    const lower = html.toLowerCase()
    let depth = 1
    let cursor = start
    while (cursor < html.length) {
        const nextOpen = lower.indexOf('<section', cursor)
        const nextClose = lower.indexOf('</section', cursor)
        if (nextClose === -1) return html.slice(start)
        if (nextOpen !== -1 && nextOpen < nextClose) {
            depth += 1
            cursor = nextOpen + '<section'.length
            continue
        }
        depth -= 1
        if (depth === 0) return html.slice(start, nextClose)
        cursor = nextClose + '</section'.length
    }
    return html.slice(start)
}

function isSectionChrome(text: string): boolean {
    return /^about\b/i.test(text) || /^level up activities$/i.test(text)
}

export function readLevelUpControls(html: string): LevelUpControl[] {
    const section = sectionInner(html, 'levelup')
    if (!section) return []
    const controls: LevelUpControl[] = []
    for (const match of section.matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
        const attrs = match[2] ?? ''
        const text = visibleText(`${attribute(attrs, 'aria-label') ?? ''} ${match[3] ?? ''}`)
        if (!text || isSectionChrome(text)) continue
        controls.push({
            text,
            valueNow: numberOrNull(attribute(attrs, 'aria-valuenow')),
            valueMax: numberOrNull(attribute(attrs, 'aria-valuemax')),
            valueText: attribute(attrs, 'aria-valuetext') ?? ''
        })
    }
    return controls
}

function ignoredLevelUp(text: string): boolean {
    return /game pass|\bxbox\b|default search|set bing as|\bnitro\b|refer and earn|\bredeem\b/i.test(text)
}

function partnerOf(text: string): string | null {
    if (ignoredLevelUp(text)) return null
    if (/daily set/i.test(text)) return 'dailyset'
    if (/bing app|check[\s-]?in to (?:the )?bing app/i.test(text)) return 'bingapp'
    if (/visual search/i.test(text)) return 'visualsearch'
    if (/\bedge\b/i.test(text)) return 'edge'
    if (/search with bing|bing search/i.test(text)) return 'bing'
    return null
}

function progress(control: LevelUpControl): {
    completed: number | null
    total: number | null
    today: boolean | null
} {
    const source = `${control.valueText} ${control.text}`.replace(/^\s*complete the\b/i, '')
    const fraction = /(\d+)\s*(?:\/|of)\s*(\d+)/i.exec(source)
    let completed = control.valueNow
    let total = control.valueMax
    if (fraction) {
        completed = Number(fraction[1])
        total = Number(fraction[2])
    }
    const forDays = /\bfor\s+(\d+)\s+days\b/i.exec(source)
    if (total === null && forDays) total = Number(forDays[1])
    let today: boolean | null = null
    const status = /\b(?:completed|done|claimed|checked in)\b/i
    if (/\bnot (?:yet )?(?:completed|done|claimed|checked in)\b/i.test(source)) today = false
    else if (/\b(?:completed|done|claimed|checked in) today\b/i.test(source)) today = true
    else if (/\bin progress\b/i.test(source)) today = false
    else if (completed !== null && total !== null && total > 0 && completed === total) today = true
    else if (!fraction && status.test(source)) today = true
    return { completed, total, today }
}

export function streakFromLevelUpControl(control: LevelUpControl): StreakState | null {
    const partner = partnerOf(control.text)
    if (!partner) return null
    const { completed, total, today } = progress(control)
    const counted =
        completed !== null && total !== null && total > 0 && completed <= total ? { completed, total } : null
    if (!counted && today === null && total === null) return null
    return {
        partner,
        resetAt: null,
        activitiesCompleted: today === true ? 1 : 0,
        activitiesTotal: today === null ? 0 : 1,
        completedDays: counted?.completed ?? 0,
        currentDay: counted ? Math.min(counted.total, counted.completed + (today === true ? 0 : 1)) : 0,
        totalDays: counted?.total ?? 0,
        isCurrentDayCompleted: today === true,
        isEnabled: true,
        dailyPoints: [],
        activationOfferId: null,
        activationHash: null,
        activationActivityType: null,
        destinationUrl: null
    }
}

export function streaksFromLevelUpHtml(html: string): StreakState[] {
    const byPartner = new Map<string, StreakState>()
    for (const control of readLevelUpControls(html)) {
        const streak = streakFromLevelUpControl(control)
        if (streak && !byPartner.has(streak.partner)) byPartner.set(streak.partner, streak)
    }
    return [...byPartner.values()]
}

export function mergeLevelUpStreaks(existing: readonly StreakState[], html: string | readonly string[]): StreakState[] {
    const byPartner = new Map(existing.map(streak => [streak.partner, streak]))
    const pages = typeof html === 'string' ? [html] : html
    for (const page of pages) {
        for (const streak of streaksFromLevelUpHtml(page)) {
            if (!byPartner.has(streak.partner)) byPartner.set(streak.partner, streak)
        }
    }
    return [...byPartner.values()]
}
