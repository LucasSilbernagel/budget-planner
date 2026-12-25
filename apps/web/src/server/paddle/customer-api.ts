/** Webhook payloads identify the buyer only by `customer_id`, so a first-seen buyer's email is fetched here. */

import { getPaddleConfig } from '@budget-planner/config/schema'
import { logger } from '@/lib/logger'
import { normalizeEmail } from '@/server/api/auth/email'

type PaddleCustomerResponse = {
	data?: {
		id?: string
		email?: string
		status?: string
		updated_at?: string
	}
}

/** Node's fetch has no default timeout; a hang would stack handlers as Paddle retries. */
const REQUEST_TIMEOUT_MS = 3000

/** Never throws: undefined makes the webhook return 500, so Paddle retries. */
export async function fetchPaddleCustomerEmail(customerId: string): Promise<string | undefined> {
	const config = getPaddleConfig()
	if (!config.apiKey) {
		logger.warn('Paddle customer lookup skipped — no API key configured', { customerId })
		return undefined
	}
	if (!customerId || typeof customerId !== 'string') {
		return undefined
	}

	try {
		const res = await fetch(`${config.apiBaseUrl}/customers/${encodeURIComponent(customerId)}`, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				'Content-Type': 'application/json',
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})

		if (!res.ok) {
			logger.warn('Paddle customer lookup failed', { customerId, status: res.status })
			return undefined
		}

		const body = (await res.json()) as PaddleCustomerResponse
		const email = body.data?.email
		return typeof email === 'string' && email.length > 0 ? email : undefined
	} catch (error) {
		logger.warn('Paddle customer lookup threw', { customerId, error })
		return undefined
	}
}

export type PaddleCustomerPatchResult =
	| { ok: true; email: string; updatedAt: number }
	| {
			ok: false
			reason: 'unconfigured' | 'http-error' | 'threw' | 'email-mismatch' | 'bad-updated-at'
	  }

// Never throws: every failure is retryable. Fails closed on an email mismatch or a
// missing/unparseable/far-future updated_at — an unreviewed clock value must never be written.
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

export async function patchPaddleCustomerEmail(
	customerId: string,
	newEmail: string
): Promise<PaddleCustomerPatchResult> {
	let config: ReturnType<typeof getPaddleConfig>
	try {
		config = getPaddleConfig()
	} catch (error) {
		logger.warn('Paddle customer PATCH skipped — config unreadable', { customerId, error })
		return { ok: false, reason: 'unconfigured' }
	}
	if (!config.apiKey) {
		logger.warn('Paddle customer PATCH skipped — no API key configured', { customerId })
		return { ok: false, reason: 'unconfigured' }
	}
	if (!customerId || typeof customerId !== 'string') {
		return { ok: false, reason: 'http-error' }
	}

	let res: Response
	try {
		res = await fetch(`${config.apiBaseUrl}/customers/${encodeURIComponent(customerId)}`, {
			method: 'PATCH',
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ email: newEmail }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})
	} catch (error) {
		logger.warn('Paddle customer PATCH threw', { customerId, error })
		return { ok: false, reason: 'threw' }
	}

	if (!res.ok) {
		logger.warn('Paddle customer PATCH failed', { customerId, status: res.status })
		return { ok: false, reason: 'http-error' }
	}

	let body: PaddleCustomerResponse
	try {
		body = (await res.json()) as PaddleCustomerResponse
	} catch (error) {
		logger.warn('Paddle customer PATCH returned unparseable JSON', { customerId, error })
		return { ok: false, reason: 'http-error' }
	}

	const returnedEmail = body.data?.email
	if (
		typeof returnedEmail !== 'string' ||
		normalizeEmail(returnedEmail) !== normalizeEmail(newEmail)
	) {
		logger.warn('Paddle customer PATCH response email mismatch', { customerId })
		return { ok: false, reason: 'email-mismatch' }
	}

	const updatedAt = Date.parse(body.data?.updated_at ?? '')
	// A far-future value would jump the watermark forward and suppress every later
	// legitimate webhook write until wall-clock catches up.
	if (Number.isNaN(updatedAt) || updatedAt > Date.now() + MAX_CLOCK_SKEW_MS) {
		logger.warn('Paddle customer PATCH response carries no trustworthy updated_at', {
			customerId,
		})
		return { ok: false, reason: 'bad-updated-at' }
	}

	return { ok: true, email: normalizeEmail(returnedEmail), updatedAt }
}
