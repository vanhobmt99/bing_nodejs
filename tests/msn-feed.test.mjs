/* global document */
import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { createRequire } from 'node:module'
import { chromium } from 'patchright'

const require = createRequire(import.meta.url)
const { BrowserReadToEarn } = require('../dist/rewards/browser/actions/BrowserReadToEarn')
let browser
before(async () => {
    browser = await chromium.launch({ headless: true })
})
after(async () => {
    await browser?.close()
})

async function fixture(t, cards) {
    const page = await browser.newPage()
    t.after(() => page.close())
    await page.route('**/*', route => route.abort())
    await page.setContent('<body></body>')
    await page.evaluate(definitions => {
        for (const card of definitions) {
            const element = document.createElement(card.legacy ? 'cs-responsive-card' : 'csm-card')
            element.id = card.id
            element.style.display = 'block'
            if (card.legacy) element.setAttribute('role', 'article')
            const root = element.attachShadow({ mode: 'open' })
            const link = document.createElement('a')
            link.className = 'heading'
            if (card.legacy) link.id = 'heading'
            link.href = card.href
            link.textContent = card.title
            root.append(link)
            document.body.append(element)
        }
    }, cards)
    const action = new BrowserReadToEarn({ signal: new AbortController().signal })
    return { page, action }
}

test('MSN mobile cards expose article links without the legacy role or heading id', async t => {
    const { page, action } = await fixture(t, [
        { id: 'video', title: 'Video', href: 'https://www.msn.com/en-us/video/vi-video' },
        { id: 'gallery', title: 'Gallery', href: 'https://www.msn.com/en-us/photos/ss-gallery' },
        { id: 'article', title: 'Mobile article', href: 'https://www.msn.com/en-us/news/story/ar-mobile' }
    ])
    assert.equal(await page.locator('cs-responsive-card[role="article"]').count(), 0)
    assert.equal(await action.hasFeedArticle(page), true)
    const article = await action.findFeedArticle(page, new Set())
    assert.equal(article.title, 'Mobile article')
    assert.equal(await article.heading.getAttribute('href'), 'https://www.msn.com/en-us/news/story/ar-mobile')
})

test('legacy MSN desktop article cards remain readable', async t => {
    const { page, action } = await fixture(t, [
        { id: 'legacy', legacy: true, title: 'Desktop article', href: 'https://www.msn.com/en-us/news/story/ar-legacy' }
    ])
    assert.equal(await action.hasFeedArticle(page), true)
    assert.equal((await action.findFeedArticle(page, new Set())).title, 'Desktop article')
})

test('duplicate cards and tracking URLs do not cause the same article to be read twice', async t => {
    const { page, action } = await fixture(t, [
        { id: 'slot-1', title: 'First', href: 'https://www.msn.com/en-us/news/story/ar-first?source=one' },
        { id: 'slot-2', title: 'Duplicate', href: 'https://www.msn.com/en-us/news/story/ar-first?source=two' },
        { id: 'slot-3', title: 'Next', href: 'https://www.msn.com/en-us/news/story/ar-next' }
    ])
    const first = await action.findFeedArticle(page, new Set())
    const next = await action.findFeedArticle(page, new Set([first.key]))
    assert.equal(first.title, 'First')
    assert.equal(next.title, 'Next')
})

test('BrowserReadToEarn shares one render deadline across feed URLs and closes task page before API fallback (#655)', async t => {
    const context = await browser.newContext()
    t.after(() => context.close())
    const sourcePage = await context.newPage()

    const visitedUrls = []
    await context.route('https://www.msn.com/**', async route => {
        visitedUrls.push(route.request().url())
        await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: '<!doctype html><html><body><div id="empty-shell"></div></body></html>'
        })
    })

    const events = []
    let taskPageRef
    context.on('page', created => {
        if (created !== sourcePage) {
            taskPageRef = created
            created.on('close', () => events.push('task-closed'))
        }
    })

    const promotion = {
        name: 'ENUS_readarticle3_30points',
        attributes: {
            offerid: 'ENUS_readarticle3_30points',
            type: 'msnreadearn',
            pointprogress: '0',
            pointmax: '30'
        }
    }
    const bot = {
        isMobile: true,
        signal: new AbortController().signal,
        accessTokens: { mobile: 'synthetic-token' },
        appIdentity: { channel: 'bing' },
        accountLocale: { locale: 'vi-VN' },
        userData: { geoLocale: 'VN', currentPoints: 100 },
        config: {
            globalTimeout: '1200ms',
            searchSettings: { readDelay: { min: '1ms', max: '1ms' } }
        },
        utils: {
            stringToMs: value => (value === '1200ms' ? 1200 : 1),
            randomDelay: () => 1,
            wait: async () => undefined
        },
        browser: {
            utils: { dismissMessages: async () => undefined }
        },
        logger: { debug() {}, info() {}, warn() {}, error() {}, event() {} },
        requirePage: () => sourcePage,
        appPlatform: {
            getDashboard: async () => ({
                response: {
                    balance: 100,
                    promotions: [
                        {
                            ...promotion,
                            attributes: {
                                ...promotion.attributes,
                                pointprogress: events.includes('task-closed') ? '30' : '0'
                            }
                        }
                    ]
                }
            })
        }
    }

    const action = new BrowserReadToEarn(bot)
    const started = Date.now()
    const result = await action.run(promotion)
    const elapsed = Date.now() - started

    assert.ok(taskPageRef?.isClosed(), 'MSN task page must be closed')
    assert.equal(events[0], 'task-closed', 'Task page must close before API fallback observes dashboard')
    assert.equal(visitedUrls.length, 1, 'Render timeout on first 200 MSN URL must exhaust shared render budget')
    assert.ok(
        elapsed < 2500,
        `Shared optional render deadline should prevent 3x timeout multiplication (elapsed=${elapsed}ms)`
    )
    assert.equal(result.status, 'skipped')
    assert.equal(result.reason, 'browser-fallback-already-complete')
})

test('BrowserReadToEarn.openFeed detects visible headings across both csm-card and legacy cs-responsive-card', async t => {
    for (const tag of ['csm-card', 'cs-responsive-card']) {
        const context = await browser.newContext()
        t.after(() => context.close())
        const page = await context.newPage()
        await context.route('https://www.msn.com/**', async route => {
            await route.fulfill({
                status: 200,
                contentType: 'text/html',
                body: `<!doctype html><html><body>
                    <script>
                        const el = document.createElement(${JSON.stringify(tag)})
                        el.style.display = 'block'
                        if (${JSON.stringify(tag)} === 'cs-responsive-card') el.setAttribute('role', 'article')
                        const root = el.attachShadow({ mode: 'open' })
                        const a = document.createElement('a')
                        a.className = 'heading'
                        a.href = 'https://www.msn.com/en-us/news/story/ar-openfeed'
                        a.textContent = 'Visible story'
                        root.append(a)
                        document.body.append(el)
                    </script>
                </body></html>`
            })
        })
        const action = new BrowserReadToEarn({
            signal: new AbortController().signal,
            accountLocale: { locale: 'en-US' },
            userData: { geoLocale: 'US' },
            config: { globalTimeout: '2000ms' },
            utils: { stringToMs: () => 2000 },
            browser: { utils: { dismissMessages: async () => undefined } },
            logger: { debug() {} }
        })
        await action.openFeed(page)
        assert.equal(await action.hasFeedArticle(page), true)
    }
})
