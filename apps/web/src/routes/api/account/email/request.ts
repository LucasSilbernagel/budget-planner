// The response is identical whether the address is free, colliding or undeliverable, and
// returns before any account-dependent work, so it never reveals the registered-address bit.

import { getSiteUrl } from '@budget-planner/config/schema'
import { createFileRoute } from '@tanstack/react-router'
import { json } from '@tanstack/react-start'
import { captureError } from '@/lib/error-tracking'
import { logger } from '@/lib/logger'
import { isValidEmail, normalizeEmail } from '@/server/api/auth/email'
import { EmailChangeStageError, requestEmailChange } from '@/server/api/auth/email-change'
import { maybeReapExpiredEmailChangeTokens } from '@/server/api/auth/email-change-token'
import { getCurrentUserSession } from '@/server/api/auth/paddle'
import { clientIpForRateLimit } from '@/server/rate-limit/client-ip'
import { checkDbRateLimit } from '@/server/rate-limit/db-window'

const IP_LIMIT = { windowMs: 60 * 1000, maxAttempts: 5 } as const
const USER_LIMIT = { windowMs: 15 * 60 * 1000, maxAttempts: 5 } as const

const GENERIC_OK = { success: true } as const
const THROTTLED = {
	success: false,
	error: 'Too many requests. Please try again later.',
} as const

const OUTCOME_MESSAGE = 'Email-change request outcome'

export const POST = async ({ request }: { request: Request }): Promise<Response> => {
	const now = Date.now()

	const ip = clientIpForRateLimit(request)
	if (ip) {
		const ipLimit = await checkDbRateLimit({
			scope: 'email-change-request-ip',
			subject: ip,
			now,
			...IP_LIMIT,
		})
		if (!ipLimit.allowed) {
			logger.info(OUTCOME_MESSAGE, { branch: 'throttled', scope: 'ip' })
			return json(THROTTLED, { status: 429 })
		}
	}

	const sessionResult = await getCurrentUserSession(request)
	const session = sessionResult.success ? sessionResult.data : null
	if (!session) {
		logger.info(OUTCOME_MESSAGE, { branch: 'unauthenticated' })
		return json({ success: false, error: 'Authentication required' }, { status: 401 })
	}

	const userLimit = await checkDbRateLimit({
		scope: 'email-change-request-user',
		subject: session.userId,
		userId: session.userId,
		now,
		...USER_LIMIT,
	})
	if (!userLimit.allowed) {
		logger.info(OUTCOME_MESSAGE, { branch: 'throttled', scope: 'user' })
		return json(THROTTLED, { status: 429 })
	}

	let body: unknown
	try {
		body = await request.json()
	} catch {
		logger.info(OUTCOME_MESSAGE, { branch: 'bad-request' })
		return json({ success: false, error: 'Invalid request body' }, { status: 400 })
	}

	const email = (body as { email?: unknown } | null)?.email
	if (typeof email !== 'string') {
		logger.info(OUTCOME_MESSAGE, { branch: 'bad-request' })
		return json({ success: false, error: 'Email is required' }, { status: 400 })
	}

	const newEmail = normalizeEmail(email)
	if (!isValidEmail(newEmail)) {
		logger.info(OUTCOME_MESSAGE, { branch: 'invalid-shape' })
		return json({ success: false, error: 'Invalid email address' }, { status: 400 })
	}

	if (newEmail === normalizeEmail(session.email)) {
		logger.info(OUTCOME_MESSAGE, { branch: 'no-op' })
		return json({ success: false, error: 'New email must be different' }, { status: 400 })
	}

	maybeReapExpiredEmailChangeTokens(now)

	// Fire-and-forget: all collision/token/send work lives inside this chain, so the
	// response's status, body and timing stay identical either way.
	void requestEmailChange({ userId: session.userId, newEmail, baseUrl: getSiteUrl() })
		.then(
			(outcome) => {
				logger.info(OUTCOME_MESSAGE, outcome)
			},
			(error: unknown) => {
				const stage = error instanceof EmailChangeStageError ? error.stage : undefined
				const original = error instanceof EmailChangeStageError ? error.cause : error
				logger.error(OUTCOME_MESSAGE, { branch: 'failed', stage, error: original })
				captureError(original, { scope: 'email-change-request', stage })
			}
		)
		.catch(() => {
			// An unhandled rejection here would take the process down.
		})

	return json(GENERIC_OK)
}

export const Route = createFileRoute('/api/account/email/request')({
	server: {
		handlers: {
			POST,
		},
	},
})
