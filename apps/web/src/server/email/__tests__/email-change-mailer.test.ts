import { resetConfig } from '@budget-planner/config/schema'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/mocks/server'
import { sendEmailChangeConfirmation, sendEmailChangeNotice } from '../mailer'

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email'

afterEach(() => {
	vi.unstubAllEnvs()
	resetConfig()
})

type Captured = { headers: Headers; body: Record<string, unknown> } | null

function captureBrevo(): { get: () => Captured } {
	let captured: Captured = null
	server.use(
		http.post(BREVO_URL, async ({ request }) => {
			captured = {
				headers: request.headers,
				body: (await request.json()) as Record<string, unknown>,
			}
			return HttpResponse.json({ messageId: '<ok@smtp-relay.mailin.fr>' }, { status: 201 })
		})
	)
	return {
		get: () => captured,
	}
}

describe('sendEmailChangeConfirmation', () => {
	it('sends only to the new address with a subject distinct from sign-in', async () => {
		const brevo = captureBrevo()
		const link = 'https://app.test/api/account/email/verify?token=abc123'

		await sendEmailChangeConfirmation('new@example.com', link)

		const captured = brevo.get() as unknown as {
			headers: Headers
			body: Record<string, unknown>
		}
		expect(captured.headers.get('api-key')).toBe('test-email-api-key')
		expect(captured.body.to).toEqual([{ email: 'new@example.com' }])
		expect(captured.body.subject).toBe('Confirm your Longhand Budget email change')
		expect(captured.body.subject).not.toContain('sign-in')
	})

	it('states single-use, 15-minute expiry and the requesting-session requirement', async () => {
		const brevo = captureBrevo()
		await sendEmailChangeConfirmation('new@example.com', 'https://app.test/x?token=abc')

		const captured = brevo.get() as unknown as { body: Record<string, unknown> }
		const html = String(captured.body.htmlContent)
		const text = String(captured.body.textContent)
		for (const body of [html, text]) {
			expect(body).toContain('once')
			expect(body).toContain('15 minutes')
			expect(body).toContain('signed in')
		}
		expect(html).toContain('https://app.test/x?token=abc')
	})

	it('never names the previous address and escapes interpolated values', async () => {
		const brevo = captureBrevo()
		await sendEmailChangeConfirmation(
			'new@example.com',
			'https://app.test/verify?token=<script>alert(1)</script>'
		)

		const captured = brevo.get() as unknown as { body: Record<string, unknown> }
		const html = String(captured.body.htmlContent)
		expect(html).not.toContain('<script>')
		expect(html).toContain('&lt;script&gt;')
		expect(JSON.stringify(captured.body)).not.toContain('old@example.com')
	})
})

describe('unconfigured provider behavior', () => {
	it('resolves undefined in development without sending', async () => {
		vi.stubEnv('NODE_ENV', 'development')
		vi.stubEnv('EMAIL_API_KEY', '')
		resetConfig()
		await expect(
			sendEmailChangeConfirmation('new@example.com', 'https://app.test/x?token=abc')
		).resolves.toBeUndefined()
		await expect(
			sendEmailChangeNotice('old@example.com', { newEmail: 'new@example.com' })
		).resolves.toBeUndefined()
	})

	it('throws outside development so the caller never reports a silent failure', async () => {
		vi.stubEnv('NODE_ENV', 'production')
		vi.stubEnv('EMAIL_API_KEY', '')
		resetConfig()
		await expect(
			sendEmailChangeConfirmation('new@example.com', 'https://app.test/x?token=abc')
		).rejects.toThrow('EMAIL_API_KEY is not configured')
		await expect(
			sendEmailChangeNotice('old@example.com', { newEmail: 'new@example.com' })
		).rejects.toThrow('EMAIL_API_KEY is not configured')
	})
})

describe('sendEmailChangeNotice', () => {
	it('tells the old address the account email changed, naming the new one escaped', async () => {
		const brevo = captureBrevo()

		await sendEmailChangeNotice('old@example.com', { newEmail: 'new@example.com' })

		const captured = brevo.get() as unknown as { body: Record<string, unknown> }
		expect(captured.body.to).toEqual([{ email: 'old@example.com' }])
		expect(captured.body.subject).toBe('Your Longhand Budget account email was changed')
		const html = String(captured.body.htmlContent)
		expect(html).toContain('new@example.com')
		expect(html).not.toContain('<img')
		expect(html).not.toContain('http://')
		expect(html).not.toContain('https://')
	})

	it('escapes HTML in the new address', async () => {
		const brevo = captureBrevo()
		await sendEmailChangeNotice('old@example.com', {
			newEmail: 'a<b>@example.com',
		})

		const captured = brevo.get() as unknown as { body: Record<string, unknown> }
		const html = String(captured.body.htmlContent)
		expect(html).not.toContain('a<b>')
		expect(html).toContain('a&lt;b&gt;@example.com')
	})
})
