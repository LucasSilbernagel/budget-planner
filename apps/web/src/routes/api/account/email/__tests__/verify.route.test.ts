import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
	checkDbRateLimit,
	buckets,
	logger,
	captureError,
	getCurrentUserSession,
	peekEmailChange,
	verifyEmailChange,
} = vi.hoisted(() => {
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
		peekEmailChange: vi.fn(),
		verifyEmailChange: vi.fn(),
	}
})

vi.mock('@/server/rate-limit/db-window', () => ({ checkDbRateLimit }))
vi.mock('@/server/api/auth/paddle', () => ({ getCurrentUserSession }))
vi.mock('@/server/api/auth/email-change', () => ({ peekEmailChange, verifyEmailChange }))
vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/lib/error-tracking', () => ({ captureError }))

import { GET, POST } from '../verify'

const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>

const CLIENT_IP = { 'x-forwarded-for': '203.0.113.5' }

const authedSession = () => ({
	success: true,
	data: {
		userId: 'user-1',
		email: 'old@example.com',
		paddleId: 'ctm_1',
		subscriptionStatus: 'active',
		currency: 'EUR',
	},
})

const get = (token: string, headers: Record<string, string> = {}) =>
	GET({
		request: new Request(`https://app.test/api/account/email/verify?token=${token}`, {
			headers,
		}),
	})

const postForm = (fields: Record<string, string>, headers: Record<string, string> = {}) => {
	const body = new URLSearchParams(fields)
	return POST({
		request: new Request('https://app.test/api/account/email/verify', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
			body: body.toString(),
		}),
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	buckets.clear()
	asMock(getCurrentUserSession).mockResolvedValue(authedSession())
	asMock(peekEmailChange).mockResolvedValue({
		outcome: 'confirm',
		previousEmail: 'old@example.com',
		newEmail: 'new@example.com',
	})
	asMock(verifyEmailChange).mockResolvedValue({ outcome: 'success', replay: false })
})

describe('GET /api/account/email/verify', () => {
	it('returns the plain-text 429 before any session or token work', async () => {
		asMock(checkDbRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })
		asMock(getCurrentUserSession).mockResolvedValue({ success: true, data: null })
		const res = await get('tok', CLIENT_IP)
		expect(res.status).toBe(429)
		expect(await res.text()).toBe('Too many requests. Please try again later.')
		expect(getCurrentUserSession).not.toHaveBeenCalled()
		expect(peekEmailChange).not.toHaveBeenCalled()
	})

	it('returns 401 without a session and reveals nothing', async () => {
		asMock(getCurrentUserSession).mockResolvedValue({ success: true, data: null })
		const res = await get('tok')
		expect(res.status).toBe(401)
		expect(await res.text()).not.toContain('old@example.com')
		expect(peekEmailChange).not.toHaveBeenCalled()
	})

	it('returns a generic 401 on session mismatch, revealing no addresses', async () => {
		asMock(peekEmailChange).mockResolvedValue({ outcome: 'session-mismatch' })
		const res = await get('tok')
		expect(res.status).toBe(401)
		const body = await res.text()
		expect(body).not.toContain('old@example.com')
		expect(body).not.toContain('new@example.com')
	})

	it('renders the invalid page for an unknown or expired token', async () => {
		asMock(peekEmailChange).mockResolvedValue({ outcome: 'invalid' })
		const res = await get('tok')
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('invalid or has expired')
	})

	it('marks the CSRF cookie Secure in production', async () => {
		vi.stubEnv('NODE_ENV', 'production')
		try {
			const res = await get('tok')
			expect(res.headers.get('set-cookie')).toContain('Secure')
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it('renders the escaped old → new interstitial with a path-scoped CSRF cookie', async () => {
		asMock(peekEmailChange).mockResolvedValue({
			outcome: 'confirm',
			previousEmail: 'old<@example.com',
			newEmail: 'new@example.com',
		})
		const res = await get('tok')
		expect(res.status).toBe(200)
		const body = await res.text()
		expect(body).toContain('old&lt;@example.com')
		expect(body).not.toContain('old<@example.com')
		expect(body).toContain('new@example.com')
		const cookie = res.headers.get('set-cookie') ?? ''
		expect(cookie).toContain('ec_csrf=')
		expect(cookie).toContain('Path=/api/account/email/verify')
		expect(cookie).toContain('HttpOnly')
		expect(cookie).toContain('SameSite=Lax')
	})

	it('never consumes the token on GET', async () => {
		await get('tok')
		expect(verifyEmailChange).not.toHaveBeenCalled()
	})
})

describe('POST /api/account/email/verify', () => {
	it('returns the plain-text 429 before session or token work', async () => {
		asMock(checkDbRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })
		const res = await postForm({ token: 'tok', csrf: 'x' }, CLIENT_IP)
		expect(res.status).toBe(429)
		expect(await res.text()).toBe('Too many requests. Please try again later.')
		expect(getCurrentUserSession).not.toHaveBeenCalled()
		expect(verifyEmailChange).not.toHaveBeenCalled()
	})

	it('returns 401 without a session', async () => {
		asMock(getCurrentUserSession).mockResolvedValue({ success: true, data: null })
		const res = await postForm({ token: 'tok', csrf: 'x' })
		expect(res.status).toBe(401)
		expect(verifyEmailChange).not.toHaveBeenCalled()
	})

	it('returns 400 for an unparseable form body', async () => {
		const res = await POST({
			request: new Request('https://app.test/api/account/email/verify', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{"token":"x"}',
			}),
		})
		expect(res.status).toBe(400)
		expect(verifyEmailChange).not.toHaveBeenCalled()
	})

	it('rejects a missing or mismatched CSRF pair with 403', async () => {
		expect((await postForm({ token: 'tok' })).status).toBe(403)
		expect(
			(await postForm({ token: 'tok', csrf: 'field-value' }, { cookie: 'ec_csrf=cookie-value' }))
				.status
		).toBe(403)
		expect(verifyEmailChange).not.toHaveBeenCalled()
	})

	it('redirects to Settings on success and clears the CSRF cookie', async () => {
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(302)
		expect(res.headers.get('location')).toBe('/settings?email-changed=1')
		expect(res.headers.get('set-cookie')).toContain('ec_csrf=;')
		expect(verifyEmailChange).toHaveBeenCalledWith({
			rawToken: 'tok',
			sessionUserId: 'user-1',
		})
	})

	it('maps a Paddle failure to a retryable 503, not a false success', async () => {
		asMock(verifyEmailChange).mockResolvedValue({
			outcome: 'paddle-failure',
			reason: 'http-error',
		})
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(503)
		expect(await res.text()).toContain('no change was made')
	})

	it('maps a refusal to a generic 409', async () => {
		asMock(verifyEmailChange).mockResolvedValue({ outcome: 'refused', reason: 'collision' })
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(409)
		expect(await res.text()).toContain('No change was made')
	})

	it('maps an invalid token to the generic invalid page', async () => {
		asMock(verifyEmailChange).mockResolvedValue({ outcome: 'invalid' })
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('invalid or has expired')
	})

	it('maps a session mismatch to a generic 401 revealing nothing', async () => {
		asMock(verifyEmailChange).mockResolvedValue({ outcome: 'session-mismatch' })
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(401)
		expect(await res.text()).not.toContain('new@example.com')
	})

	it('captures a thrown verify and returns the generic page', async () => {
		asMock(verifyEmailChange).mockRejectedValue(new Error('db down'))
		const res = await postForm({ token: 'tok', csrf: 'cv' }, { cookie: 'ec_csrf=cv' })
		expect(res.status).toBe(200)
		expect(captureError).toHaveBeenCalledWith(expect.any(Error), {
			scope: 'email-change-verify',
		})
	})
})
