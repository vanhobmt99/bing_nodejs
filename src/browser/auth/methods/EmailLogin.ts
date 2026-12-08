import type { Page } from 'patchright'
import type { LoginContext } from '../LoginContext'
import { browserTimeout } from '../../BrowserTiming'

const EMAIL_FIELD_SELECTOR = 'input#usernameEntry:visible, input[name="loginfmt"]:visible'
const PASSWORD_FIELD_SELECTOR = 'input[type="password"]:visible, [data-testid="passwordEntry"]:visible'
const DUPLICATE_EMAIL_GUARD_MS = 15000

export class EmailLogin {
    private lastSubmittedEmail = ''
    private lastSubmittedEmailAt = 0

    constructor(private readonly bot: LoginContext) {}

    reset(): void {
        this.lastSubmittedEmail = ''
        this.lastSubmittedEmailAt = 0
    }

    enterEmail(page: Page, email: string): Promise<'ok' | 'error'> {
        return this.submitField(page, 'email', email)
    }

    enterPassword(page: Page, password: string): Promise<'ok' | 'error'> {
        return this.submitField(page, 'password', password)
    }

    private async submitField(page: Page, field: 'email' | 'password', value: string): Promise<'ok' | 'error'> {
        const label = `LOGIN-ENTER-${field.toUpperCase()}`
        try {
            this.bot.signal.throwIfAborted()
            const timeout = browserTimeout(this.bot)
            if (
                field === 'email' &&
                this.lastSubmittedEmail === value &&
                Date.now() - this.lastSubmittedEmailAt < DUPLICATE_EMAIL_GUARD_MS
            ) {
                const transitioned = await page
                    .locator(EMAIL_FIELD_SELECTOR)
                    .first()
                    .waitFor({ state: 'hidden', timeout: Math.min(timeout, 8000) })
                    .then(() => true)
                    .catch(() => false)
                if (transitioned) {
                    this.bot.logger.debug(
                        this.bot.isMobile,
                        label,
                        'Email already submitted; page transitioned away from username entry'
                    )
                    return 'ok'
                }
            }
            const selector = field === 'email' ? EMAIL_FIELD_SELECTOR : PASSWORD_FIELD_SELECTOR
            const input = page.locator(selector).first()
            await input.waitFor({ state: 'visible', timeout })
            await input.fill(value, { timeout })
            const submit = 'button[type="submit"]:visible, input[type="submit"]:visible'
            await page.locator(submit).first().waitFor({ state: 'visible', timeout })
            if (!(await this.bot.browser.utils.click(page, submit))) throw new Error(`Could not submit ${field}`)
            if (field === 'email') {
                this.lastSubmittedEmail = value
                this.lastSubmittedEmailAt = Date.now()
            }
            this.bot.logger.debug(this.bot.isMobile, label, `${field === 'email' ? 'Email' : 'Password'} submitted`)
            return 'ok'
        } catch (error) {
            this.bot.signal.throwIfAborted()
            this.bot.logger.error(this.bot.isMobile, label, error instanceof Error ? error : String(error))
            return 'error'
        }
    }
}
