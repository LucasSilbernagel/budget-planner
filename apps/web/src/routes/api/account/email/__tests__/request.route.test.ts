import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
	checkDbRateLimit,
	buckets,
	logger,
	captureError,
	getCurrentUserSession,
	requestEmailChange,
	maybeReapExpiredEmailChangeTokens,
	EmailChangeStageError,
} = vi.hoisted(() => {
	class EmailChangeStageError extends Error {
		readonly stage: string
		constructor(stage: string, cause: unknown) {
			super(`Email-change failed at stage '${stage}'`, { cause })
			this.stage = stage
		}
	}
	const buckets = new Map<string, number>()
	const checkDbRateLimit = vi.fn(
		async ({
			scope,
			subject,
			maxAttempts,
		}: {
			scope: string
			subject: string
			maxAttempts: number
		}) => {
			const key = `${scope}:${subject}`
			const count = (buckets.get(key) ?? 0) + 1
			buckets.set(key, count)
			return { allowed: count <= maxAttempts, remaining: Math.max(0, maxAttempts - count) }
		}
	)
	return {
		checkDbRateLimit,
		buckets,
		logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
		captureError: vi.fn(),
		getCurrentUserSession: vi.fn(),
		requestEmailChange: vi.fn(),
		maybeReapExpiredEmailChangeTokens: vi.fn(),
		EmailChangeStageError,
	}
})

vi.mock('@/server/rate-limit/db-window', () => ({ checkDbRateLimit }))
vi.mock('@/server/api/auth/paddle', () => ({ getCurrentUserSession }))
vi.mock('@/server/api/auth/email-change', () => ({
	requestEmailChange,
	EmailChangeStageError,
}))
vi.mock('@/server/api/auth/email-change-token', () => ({
	maybeReapExpiredEmailChangeTokens,
}))
vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/lib/error-tracking', () => ({ captureError }))
vi.mock('@budget-planner/config/schema', () => ({ getSiteUrl: () => 'https://app.test' }))

import { POST } from '../request'

const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>

const CLIENT_IP = { 'x-forwarded-for': '203.0.113.5' }

const authedSession = (overrides: Record<string, unknown> = {}) => ({
	success: true,
	data: {
		userId: 'user-1',
		email: 'old@example.com',
		paddleId: 'ctm_1',
		subscriptionStatus: 'active',
		currency: 'EUR',
		...overrides,
	},
})

const post = (body: unknown, headers: Record<string, string> = {}) =>
	POST({
		request: new Request('https://app.test/api/account/email/request', {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers },
			body: typeof body === 'string' ? body : JSON.stringify(body),
		}),
	})

beforeEach(() => {
	vi.clearAllMocks()
	buckets.clear()
	asMock(getCurrentUserSession).mockResolvedValue(authedSession())
	asMock(requestEmailChange).mockResolvedValue({ branch: 'sent', userId: 'user-1' })
})

describe('POST /api/account/email/request', () => {
	it('returns 401 without a session and starts no account work', async () => {
		asMock(getCurrentUserSession).mockResolvedValue({ success: true, data: null })
		const res = await post({ email: 'new@example.com' })
		expect(res.status).toBe(401)
		expect(requestEmailChange).not.toHaveBeenCalled()
	})

	it('fails closed when the session cannot be resolved', async () => {
		asMock(getCurrentUserSession).mockResolvedValue({ success: false, error: 'db down' })
		const res = await post({ email: 'new@example.com' })
		expect(res.status).toBe(401)
		expect(requestEmailChange).not.toHaveBeenCalled()
	})

	it('400s on an unparseable body, a missing email and an invalid address', async () => {
		expect((await post('not json{')).status).toBe(400)
		expect((await post({})).status).toBe(400)
		expect((await post({ email: 123 })).status).toBe(400)
		expect((await post({ email: 'not-an-email' })).status).toBe(400)
		expect(requestEmailChange).not.toHaveBeenCalled()
	})

	it("400s the same-address no-op with the exact 'New email must be different' body", async () => {
		const res = await post({ email: '  OLD@example.com ' })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({
			success: false,
			error: 'New email must be different',
		})
		expect(requestEmailChange).not.toHaveBeenCalled()
	})

	it('normalizes the address before starting the chain', async () => {
		const res = await post({ email: '  NEW@Example.COM ' })
		expect(res.status).toBe(200)
		expect(requestEmailChange).toHaveBeenCalledWith({
			userId: 'user-1',
			newEmail: 'new@example.com',
			baseUrl: 'https://app.test',
		})
	})

	it('returns the exact 429 body when the IP limit is exceeded', async () => {
		let last: Response | undefined
		for (let i = 0; i < 6; i++) {
			last = await post({ email: `u${i}@example.com` }, CLIENT_IP)
		}
		expect(last?.status).toBe(429)
		expect(await last?.json()).toEqual({
			success: false,
			error: 'Too many requests. Please try again later.',
		})
		expect(checkDbRateLimit).toHaveBeenCalledWith(
			expect.objectContaining({
				scope: 'email-change-request-ip',
				subject: '203.0.113.5',
				windowMs: 60_000,
				maxAttempts: 5,
			})
		)
	})

	it('returns the exact 429 body when the per-user limit is exceeded, with userId on the row', async () => {
		let last: Response | undefined
		for (let i = 0; i < 6; i++) {
			last = await post({ email: `u${i}@example.com` })
		}
		expect(last?.status).toBe(429)
		expect(await last?.json()).toEqual({
			success: false,
			error: 'Too many requests. Please try again later.',
		})
		expect(checkDbRateLimit).toHaveBeenCalledWith(
			expect.objectContaining({
				scope: 'email-change-request-user',
				subject: 'user-1',
				userId: 'user-1',
				windowMs: 15 * 60_000,
				maxAttempts: 5,
			})
		)
	})

	it('runs the IP limit before the session: a 401 consumes IP budget only', async () => {
		asMock(getCurrentUserSession).mockResolvedValue({ success: true, data: null })
		await post({ email: 'new@example.com' }, CLIENT_IP)
		const scopes = asMock(checkDbRateLimit).mock.calls.map((c) => (c[0] as { scope: string }).scope)
		expect(scopes).toEqual(['email-change-request-ip'])
	})

	it('an authenticated 400 consumes both IP and per-user budget', async () => {
		await post({ email: 'not-an-email' }, CLIENT_IP)
		const scopes = asMock(checkDbRateLimit).mock.calls.map((c) => (c[0] as { scope: string }).scope)
		expect(scopes).toEqual(['email-change-request-ip', 'email-change-request-user'])
	})

	it('returns byte-identical 200s for accepted and collision outcomes', async () => {
		asMock(requestEmailChange).mockResolvedValueOnce({ branch: 'sent', userId: 'user-1' })
		const accepted = await post({ email: 'new@example.com' })
		asMock(requestEmailChange).mockResolvedValueOnce({ branch: 'collision', userId: 'user-1' })
		const collision = await post({ email: 'taken@example.com' })

		expect(accepted.status).toBe(200)
		expect(collision.status).toBe(200)
		const acceptedBody = await accepted.text()
		expect(acceptedBody).toBe(await collision.text())
		expect(JSON.parse(acceptedBody)).toEqual({ success: true })
	})

	it('does NOT await the chain: the response returns while account work is pending', async () => {
		let release!: (value: unknown) => void
		asMock(requestEmailChange).mockReturnValueOnce(
			new Promise((resolve) => {
				release = resolve
			})
		)
		const res = await post({ email: 'new@example.com' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true })
		// The chain has started but not settled; nothing outcome-shaped is logged yet.
		expect(logger.info).not.toHaveBeenCalledWith(
			'Email-change request outcome',
			expect.objectContaining({ branch: 'sent' })
		)
		release({ branch: 'sent', userId: 'user-1' })
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(logger.info).toHaveBeenCalledWith('Email-change request outcome', {
			branch: 'sent',
			userId: 'user-1',
		})
	})

	it('captures a chain rejection with its stage and never lets it escape', async () => {
		const unhandled = vi.fn()
		process.on('unhandledRejection', unhandled)
		try {
			const cause = new Error('mailer down')
			asMock(requestEmailChange).mockRejectedValueOnce(new EmailChangeStageError('send', cause))
			const res = await post({ email: 'new@example.com' })
			expect(res.status).toBe(200)
			await new Promise((resolve) => setTimeout(resolve, 0))
			await new Promise((resolve) => setTimeout(resolve, 0))
			expect(captureError).toHaveBeenCalledWith(cause, {
				scope: 'email-change-request',
				stage: 'send',
			})
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
		}
	})

	it('captures a plain (non-stage) chain rejection with stage undefined', async () => {
		const plain = new Error('unexpected')
		asMock(requestEmailChange).mockRejectedValueOnce(plain)
		const res = await post({ email: 'new@example.com' })
		expect(res.status).toBe(200)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(captureError).toHaveBeenCalledWith(plain, {
			scope: 'email-change-request',
			stage: undefined,
		})
	})

	it('triggers the expired-token reaper on the accepted path only', async () => {
		await post({ email: 'not-an-email' })
		expect(maybeReapExpiredEmailChangeTokens).not.toHaveBeenCalled()
		await post({ email: 'new@example.com' })
		expect(maybeReapExpiredEmailChangeTokens).toHaveBeenCalledTimes(1)
	})
})
