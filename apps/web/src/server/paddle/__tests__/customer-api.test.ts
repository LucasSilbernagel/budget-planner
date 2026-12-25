import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getPaddleConfig } = vi.hoisted(() => ({
	getPaddleConfig: vi.fn(),
}))
vi.mock('@budget-planner/config/schema', () => ({ getPaddleConfig }))
vi.mock('@/lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { patchPaddleCustomerEmail } from '../customer-api'

const API_BASE = 'https://sandbox-api.paddle.com'

// Relative to now: the PATCH fails closed on far-future updated_at values.
const UPDATED_AT = new Date(Date.now() - 60_000).toISOString()
const UPDATED_AT_MS = Date.parse(UPDATED_AT)

function config(overrides: Record<string, unknown> = {}) {
	return { apiKey: 'pdl_sdbx_key', apiBaseUrl: API_BASE, ...overrides }
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status })
}

const fetchMock = () => fetch as unknown as ReturnType<typeof vi.fn>

beforeEach(() => {
	getPaddleConfig.mockReturnValue(config())
	vi.stubGlobal('fetch', vi.fn())
})

describe('patchPaddleCustomerEmail', () => {
	it('PATCHes the customer with Bearer auth and a JSON email body', async () => {
		fetchMock().mockResolvedValueOnce(
			jsonResponse({ data: { email: 'new@example.com', updated_at: UPDATED_AT } })
		)

		const result = await patchPaddleCustomerEmail('ctm_1', 'new@example.com')

		expect(result).toEqual({
			ok: true,
			email: 'new@example.com',
			updatedAt: UPDATED_AT_MS,
		})
		const [url, init] = fetchMock().mock.calls[0] as [string, RequestInit]
		expect(url).toBe(`${API_BASE}/customers/ctm_1`)
		expect(init.method).toBe('PATCH')
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer pdl_sdbx_key')
		expect(JSON.parse(String(init.body))).toEqual({ email: 'new@example.com' })
		expect(init.signal).toBeInstanceOf(AbortSignal)
	})

	it('fails closed when no API key is configured, without calling fetch', async () => {
		getPaddleConfig.mockReturnValue(config({ apiKey: undefined }))
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'unconfigured',
		})
		expect(fetch).not.toHaveBeenCalled()
	})

	it('maps a non-2xx to a retryable http-error', async () => {
		fetchMock().mockResolvedValueOnce(jsonResponse({}, 500))
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'http-error',
		})
	})

	it('maps a thrown fetch (timeout, network) to a retryable threw', async () => {
		fetchMock().mockRejectedValueOnce(new Error('timeout'))
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'threw',
		})
	})

	it('fails closed when the response email does not match the requested one', async () => {
		fetchMock().mockResolvedValueOnce(
			jsonResponse({ data: { email: 'other@example.com', updated_at: UPDATED_AT } })
		)
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'email-mismatch',
		})
	})

	it('accepts a case-only email difference (normalized comparison)', async () => {
		fetchMock().mockResolvedValueOnce(
			jsonResponse({ data: { email: 'NEW@example.com', updated_at: UPDATED_AT } })
		)
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toMatchObject({
			ok: true,
			email: 'new@example.com',
		})
	})

	it.each([undefined, 'not-a-date', ''])(
		'fails closed on a missing or unparseable updated_at (%s)',
		async (updatedAt) => {
			fetchMock().mockResolvedValueOnce(
				jsonResponse({ data: { email: 'new@example.com', updated_at: updatedAt } })
			)
			expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
				ok: false,
				reason: 'bad-updated-at',
			})
		}
	)

	it('fails closed on a non-JSON 2xx body', async () => {
		fetchMock().mockResolvedValueOnce(new Response('not json', { status: 200 }))
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'http-error',
		})
	})

	it('fails closed on a far-future updated_at (clock-skew guard)', async () => {
		fetchMock().mockResolvedValueOnce(
			jsonResponse({
				data: {
					email: 'new@example.com',
					updated_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
				},
			})
		)
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'bad-updated-at',
		})
	})

	it('rejects an empty customerId without calling fetch', async () => {
		expect(await patchPaddleCustomerEmail('', 'new@example.com')).toEqual({
			ok: false,
			reason: 'http-error',
		})
		expect(fetch).not.toHaveBeenCalled()
	})

	it('returns unconfigured, not a throw, when the config read itself throws', async () => {
		getPaddleConfig.mockImplementation(() => {
			throw new Error('env parse failed')
		})
		expect(await patchPaddleCustomerEmail('ctm_1', 'new@example.com')).toEqual({
			ok: false,
			reason: 'unconfigured',
		})
		expect(fetch).not.toHaveBeenCalled()
	})
})
