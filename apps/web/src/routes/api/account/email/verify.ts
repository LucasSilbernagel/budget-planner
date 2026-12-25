// Token consumed only on POST (link scanners auto-GET). Both methods run the IP limit before
// session/token work and require the requesting session, so a mistyped link is unusable to a stranger.

import crypto from 'node:crypto'
import { createFileRoute } from '@tanstack/react-router'
import { captureError } from '@/lib/error-tracking'
import { logger } from '@/lib/logger'
import { peekEmailChange, verifyEmailChange } from '@/server/api/auth/email-change'
import { getCurrentUserSession } from '@/server/api/auth/paddle'
import { clientIpForRateLimit } from '@/server/rate-limit/client-ip'
import { checkDbRateLimit } from '@/server/rate-limit/db-window'

const CSRF_MAX_AGE = 15 * 60
const CSRF_COOKIE = 'ec_csrf'
const CSRF_COOKIE_PATH = '/api/account/email/verify'
const THROTTLED_TEXT = 'Too many requests. Please try again later.'

// One classified line per request; userIds and branch names only, never tokens or addresses.
const OUTCOME_MESSAGE = 'Email-change verify outcome'

// Token guessing is infeasible at 256-bit; this bounds DB-read churn on both methods.
const VERIFY_LIMIT = { windowMs: 60 * 1000, maxAttempts: 10 } as const

function isProduction(): boolean {
	return process.env['NODE_ENV'] === 'production'
}

function secureFlag(): string {
	return isProduction() ? '; Secure' : ''
}

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(char) =>
			({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string
	)
}

function readCookie(request: Request, name: string): string | null {
	const header = request.headers.get('cookie')
	if (!header) {
		return null
	}
	for (const part of header.split(';')) {
		const [key, ...rest] = part.trim().split('=')
		if (key === name) {
			return rest.join('=')
		}
	}
	return null
}

function safeEqual(a: string, b: string): boolean {
	const ab = Buffer.from(a)
	const bb = Buffer.from(b)
	return ab.length === bb.length && crypto.timingSafeEqual(ab, bb)
}

function htmlPage(title: string, inner: string): string {
	return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(
		title
	)}</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#111"><h1 style="font-size:1.5rem">Longhand Budget</h1>${inner}</body></html>`
}

function confirmPage(token: string, previousEmail: string, newEmail: string, csrf: string): string {
	const inner = `<p>You're about to change your account email from <strong>${escapeHtml(
		previousEmail
	)}</strong> to <strong>${escapeHtml(newEmail)}</strong>.</p><form method="POST" action="${CSRF_COOKIE_PATH}"><input type="hidden" name="token" value="${escapeHtml(
		token
	)}"><input type="hidden" name="csrf" value="${escapeHtml(
		csrf
	)}"><button type="submit" style="background:#2563eb;color:#fff;border:none;border-radius:.5rem;padding:.6rem 1.2rem;font-size:1rem;cursor:pointer">Confirm email change</button></form><p style="margin-top:1rem;font-size:.85rem;color:#666">Your other sessions stay signed in. If this isn't you, just close this page — nothing changes until you click the button.</p>`
	return htmlPage('Confirm email change', inner)
}

// Generic: never names an address, so it is safe for unknown tokens and session mismatches alike.
function invalidPage(): string {
	const inner = `<p>This confirmation link is invalid or has expired.</p><p><a href="/settings">Back to Settings</a></p>`
	return htmlPage('Link invalid or expired', inner)
}

function sessionRequiredPage(): string {
	const inner = `<p>Sign in to the account that requested this change to continue.</p><p><a href="/login">Sign in</a></p>`
	return htmlPage('Sign-in required', inner)
}

function refusedPage(): string {
	const inner = `<p>This email change could not be completed. No change was made.</p><p><a href="/settings">Back to Settings</a></p>`
	return htmlPage('Email change not completed', inner)
}

function retryPage(): string {
	const inner = `<p>We could not reach our billing provider, so no change was made. Please try again.</p><p><a href="/settings">Back to Settings</a></p>`
	return htmlPage('Please try again', inner)
}

function htmlResponse(body: string, init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers)
	headers.set('Content-Type', 'text/html; charset=utf-8')
	// These pages embed the token and both addresses: never cache, never leak via Referer.
	headers.set('Cache-Control', 'no-store')
	headers.set('Referrer-Policy', 'no-referrer')
	return new Response(body, { ...init, status: init.status ?? 200, headers })
}

async function checkVerifyIpLimit(request: Request): Promise<Response | null> {
	const ip = clientIpForRateLimit(request)
	if (!ip) {
		return null
	}
	const limit = await checkDbRateLimit({
		scope: 'email-change-verify-ip',
		subject: ip,
		...VERIFY_LIMIT,
	})
	if (!limit.allowed) {
		logger.info(OUTCOME_MESSAGE, { branch: 'throttled' })
		return new Response(THROTTLED_TEXT, { status: 429 })
	}
	return null
}

async function requireSession(
	request: Request
): Promise<{ session: { userId: string } } | { response: Response }> {
	const sessionResult = await getCurrentUserSession(request)
	const session = sessionResult.success ? sessionResult.data : null
	if (!session) {
		logger.info(OUTCOME_MESSAGE, { branch: 'unauthenticated' })
		return { response: htmlResponse(sessionRequiredPage(), { status: 401 }) }
	}
	return { session: { userId: session.userId } }
}

export const GET = async ({ request }: { request: Request }): Promise<Response> => {
	const throttled = await checkVerifyIpLimit(request)
	if (throttled) {
		return throttled
	}

	const session = await requireSession(request)
	if ('response' in session) {
		return session.response
	}

	const token = new URL(request.url).searchParams.get('token') ?? ''

	let peeked: Awaited<ReturnType<typeof peekEmailChange>>
	try {
		peeked = await peekEmailChange({ rawToken: token, sessionUserId: session.session.userId })
	} catch (error) {
		logger.error('Email-change peek failed', { error })
		captureError(error, { scope: 'email-change-peek' })
		logger.info(OUTCOME_MESSAGE, { branch: 'error', userId: session.session.userId })
		return htmlResponse(invalidPage())
	}

	if (peeked.outcome === 'session-mismatch') {
		logger.info(OUTCOME_MESSAGE, { branch: 'session-mismatch', userId: session.session.userId })
		return htmlResponse(sessionRequiredPage(), { status: 401 })
	}
	if (peeked.outcome !== 'confirm') {
		logger.info(OUTCOME_MESSAGE, { branch: 'invalid', userId: session.session.userId })
		return htmlResponse(invalidPage())
	}

	logger.info(OUTCOME_MESSAGE, { branch: 'confirm', userId: session.session.userId })
	const csrf = crypto.randomBytes(32).toString('hex')
	return htmlResponse(confirmPage(token, peeked.previousEmail, peeked.newEmail, csrf), {
		headers: {
			'Set-Cookie': `${CSRF_COOKIE}=${csrf}; Path=${CSRF_COOKIE_PATH}; HttpOnly; SameSite=Lax${secureFlag()}; Max-Age=${CSRF_MAX_AGE}`,
		},
	})
}

export const POST = async ({ request }: { request: Request }): Promise<Response> => {
	const throttled = await checkVerifyIpLimit(request)
	if (throttled) {
		return throttled
	}

	const session = await requireSession(request)
	if ('response' in session) {
		return session.response
	}

	let form: FormData
	try {
		form = await request.formData()
	} catch {
		logger.info(OUTCOME_MESSAGE, { branch: 'bad-form', userId: session.session.userId })
		return htmlResponse(invalidPage(), { status: 400 })
	}

	const token = String(form.get('token') ?? '')
	const csrfField = String(form.get('csrf') ?? '')
	const csrfCookie = readCookie(request, CSRF_COOKIE)

	// A cross-site POST cannot carry the SameSite=Lax cookie, so a mismatch is rejected.
	if (!csrfCookie || !csrfField || !safeEqual(csrfCookie, csrfField)) {
		logger.info(OUTCOME_MESSAGE, { branch: 'csrf-failed', userId: session.session.userId })
		return htmlResponse(invalidPage(), { status: 403 })
	}

	let verified: Awaited<ReturnType<typeof verifyEmailChange>>
	try {
		verified = await verifyEmailChange({
			rawToken: token,
			sessionUserId: session.session.userId,
		})
	} catch (error) {
		logger.error('Email-change verify failed', { error })
		captureError(error, { scope: 'email-change-verify' })
		logger.info(OUTCOME_MESSAGE, { branch: 'error', userId: session.session.userId })
		return htmlResponse(invalidPage())
	}

	switch (verified.outcome) {
		case 'success': {
			logger.info(OUTCOME_MESSAGE, {
				branch: 'success',
				userId: session.session.userId,
				replay: verified.replay,
			})
			const headers = new Headers({ Location: '/settings?email-changed=1' })
			headers.append(
				'Set-Cookie',
				`${CSRF_COOKIE}=; Path=${CSRF_COOKIE_PATH}; HttpOnly; SameSite=Lax${secureFlag()}; Max-Age=0`
			)
			return new Response(null, { status: 302, headers })
		}
		case 'paddle-failure':
			logger.info(OUTCOME_MESSAGE, { branch: 'paddle-failure', userId: session.session.userId })
			return htmlResponse(retryPage(), { status: 503 })
		case 'refused':
			logger.info(OUTCOME_MESSAGE, {
				branch: 'refused',
				userId: session.session.userId,
				reason: verified.reason,
			})
			return htmlResponse(refusedPage(), { status: 409 })
		case 'session-mismatch':
			logger.info(OUTCOME_MESSAGE, { branch: 'session-mismatch', userId: session.session.userId })
			return htmlResponse(sessionRequiredPage(), { status: 401 })
		case 'invalid':
			logger.info(OUTCOME_MESSAGE, { branch: 'invalid', userId: session.session.userId })
			return htmlResponse(invalidPage())
	}
}

export const Route = createFileRoute('/api/account/email/verify')({
	server: {
		handlers: {
			GET,
			POST,
		},
	},
})
