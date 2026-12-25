import { beforeEach, describe, expect, it, vi } from 'vitest'

// Structural chain proof: real service module, mocked DB/mailer seams. The transaction
// mock captures its callback without invoking it, proving no account work ran pre-response.

const {
	dbTransaction,
	dbSelect,
	sendEmailChangeConfirmation,
	getCurrentUserSession,
	checkDbRateLimit,
} = vi.hoisted(() => ({
	dbTransaction: vi.fn(),
	dbSelect: vi.fn(),
	sendEmailChangeConfirmation: vi.fn(),
	getCurrentUserSession: vi.fn(),
	checkDbRateLimit: vi.fn(),
}))

vi.mock('@budget-planner/db/client', () => ({
	db: {
		transaction: dbTransaction,
		select: dbSelect,
	},
}))
vi.mock('@/server/email/mailer', () => ({
	sendEmailChangeConfirmation,
	sendEmailChangeNotice: vi.fn(),
	sendMagicLinkEmail: vi.fn(),
	sendRetentionNoticeEmail: vi.fn(),
}))
vi.mock('@/server/api/auth/paddle', () => ({ getCurrentUserSession }))
vi.mock('@/server/rate-limit/db-window', () => ({ checkDbRateLimit }))
vi.mock('@/server/rate-limit/client-ip', () => ({
	clientIpForRateLimit: () => '203.0.113.5',
}))
vi.mock('@budget-planner/config/schema', () => ({
	getSiteUrl: () => 'https://app.test',
	getPaddleConfig: vi.fn(() => ({ apiKey: 'k', apiBaseUrl: 'https://sandbox-api.paddle.com' })),
}))
vi.mock('@/lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('@/lib/error-tracking', () => ({ captureError: vi.fn() }))

import { POST } from '../request'

const post = (body: unknown) =>
	POST({
		request: new Request('https://app.test/api/account/email/request', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}),
	})

beforeEach(() => {
	vi.clearAllMocks()
	getCurrentUserSession.mockResolvedValue({
		success: true,
		data: { userId: 'user-1', email: 'old@example.com', paddleId: 'ctm_1' },
	})
	checkDbRateLimit.mockResolvedValue({ allowed: true, remaining: 4 })
})

describe('POST /api/account/email/request — structural chain proof (real service, mocked seams)', () => {
	it('returns the generic 200 with ZERO collision/token/send work executed before the response', async () => {
		// The transaction callback — which contains every collision check, token write and
		// send — is captured but never invoked, so any such work would show up on the spies.
		let capturedCallback: (() => Promise<unknown>) | null = null
		dbTransaction.mockImplementation((cb: () => Promise<unknown>) => {
			capturedCallback = cb
			return new Promise(() => {}) // never settles: the route must not await it
		})

		const res = await post({ email: 'new@example.com' })

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true })
		// The chain was dispatched…
		expect(dbTransaction).toHaveBeenCalledTimes(1)
		expect(capturedCallback).not.toBeNull()
		// …but no account-dependent work executed before the response:
		// no collision/token SELECT, no mailer send.
		expect(dbSelect).not.toHaveBeenCalled()
		expect(sendEmailChangeConfirmation).not.toHaveBeenCalled()
	})
})
