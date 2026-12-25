// @vitest-environment node
// Real PostgreSQL (PGlite) round trips; Paddle/Brevo mocked at the network boundary.
// PGlite's single connection cannot prove two-connection races — in-statement guards + classifier tests cover those.

import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const holder = vi.hoisted(() => ({ db: null as unknown }))
const {
	getPaddleConfig,
	assertPaddleProductionConfig,
	patchPaddleCustomerEmail,
	fetchPaddleCustomerEmail,
	captureError,
	sendEmailChangeConfirmation,
	sendEmailChangeNotice,
	sendMagicLinkEmail,
	cancelActiveSubscriptionsForCustomer,
} = vi.hoisted(() => ({
	getPaddleConfig: vi.fn(),
	assertPaddleProductionConfig: vi.fn(),
	patchPaddleCustomerEmail: vi.fn(),
	fetchPaddleCustomerEmail: vi.fn(),
	captureError: vi.fn(),
	sendEmailChangeConfirmation: vi.fn(),
	sendEmailChangeNotice: vi.fn(),
	sendMagicLinkEmail: vi.fn(),
	cancelActiveSubscriptionsForCustomer: vi.fn(),
}))

vi.mock('@budget-planner/db/client', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>()
	return {
		...actual,
		get db() {
			return holder.db
		},
	}
})
vi.mock('@budget-planner/config/schema', () => ({
	getPaddleConfig,
	assertPaddleProductionConfig,
	getSessionSecret: () => 'email-change-test-secret-at-least-32-chars',
	getSiteUrl: () => 'https://app.test',
}))
vi.mock('@/server/paddle/customer-api', () => ({
	patchPaddleCustomerEmail,
	fetchPaddleCustomerEmail,
}))
vi.mock('@/lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('@/lib/error-tracking', () => ({ captureError }))
vi.mock('@/server/email/mailer', () => ({
	sendEmailChangeConfirmation,
	sendEmailChangeNotice,
	sendMagicLinkEmail,
	sendRetentionNoticeEmail: vi.fn(),
}))
vi.mock('@/server/paddle/subscription-api', () => ({ cancelActiveSubscriptionsForCustomer }))
vi.mock('@/server/retention/backstop', () => ({ maybeRunRetentionBackstop: vi.fn() }))

import { emailChangeTokens, loginTokens, rateLimits, users } from '@budget-planner/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { POST as webhookPOST } from '@/routes/api/webhooks/paddle'
import { deleteUserAccount } from '@/server/api/account'
import {
	peekEmailChange,
	requestEmailChange,
	verifyEmailChange,
} from '@/server/api/auth/email-change'
import {
	__resetEmailChangeReapGateForTests,
	maybeReapExpiredEmailChangeTokens,
} from '@/server/api/auth/email-change-token'
import { consumeLoginToken, createLoginToken } from '@/server/api/auth/login-token'
import { requestMagicLink } from '@/server/api/auth/magic-link'
import { getCurrentUserSession } from '@/server/api/auth/paddle'
import { signSession } from '@/server/api/auth/session'

const MIGRATIONS = new URL('../../../../../../../../packages/db/migrations/', import.meta.url)
const SECRET = 'pdl_ntfset_test_secret'
const PADDLE_V = Date.parse('2026-12-25T12:00:00.000Z')

let pg: PGlite
let db: ReturnType<typeof drizzle>
let eventCounter = 0
let capturedConfirmationLink: string | null = null

function nextEventId(): string {
	eventCounter++
	return `evt_ec_${eventCounter}`
}

function signedWebhookRequest(payloadObj: unknown): Request {
	const body = JSON.stringify(payloadObj)
	const ts = Math.floor(Date.now() / 1000)
	const h1 = crypto.createHmac('sha256', SECRET).update(`${ts}:${body}`).digest('hex')
	return new Request('https://app.test/api/webhooks/paddle', {
		method: 'POST',
		headers: { 'paddle-signature': `ts=${ts};h1=${h1}`, 'content-type': 'application/json' },
		body,
	})
}

function customerUpdatedEvent(email: string, occurredAt: string, customerId = 'ctm_1') {
	return webhookPOST({
		request: signedWebhookRequest({
			event_id: nextEventId(),
			event_type: 'customer.updated',
			occurred_at: occurredAt,
			data: { id: customerId, email },
		}),
	})
}

async function seedUser(overrides: Record<string, unknown> = {}) {
	const [row] = await db
		.insert(users)
		.values({
			email: 'old@example.test',
			paddleId: 'ctm_1',
			subscriptionStatus: 'active',
			...overrides,
		} as never)
		.returning()
	return row
}

async function readUserById(userId: string) {
	const rows = await db.select().from(users).where(eq(users.id, userId))
	return rows[0]
}

async function pendingTokens(userId: string) {
	return db
		.select()
		.from(emailChangeTokens)
		.where(and(eq(emailChangeTokens.userId, userId), isNull(emailChangeTokens.consumedAt)))
}

async function runRequestChain(userId: string, newEmail: string) {
	return requestEmailChange({ userId, newEmail, baseUrl: 'https://app.test' })
}

function rawTokenFromCapturedLink(): string {
	expect(capturedConfirmationLink).not.toBeNull()
	const token = new URL(capturedConfirmationLink as unknown as string).searchParams.get('token')
	expect(token).toBeTruthy()
	return token as string
}

beforeAll(async () => {
	pg = new PGlite()
	const journal = JSON.parse(
		readFileSync(fileURLToPath(new URL('meta/_journal.json', MIGRATIONS)), 'utf8')
	) as { entries: { idx: number; tag: string }[] }
	for (const entry of [...journal.entries].sort((a, b) => a.idx - b.idx)) {
		const sql = readFileSync(fileURLToPath(new URL(`${entry.tag}.sql`, MIGRATIONS)), 'utf8')
		for (const statement of sql.split('--> statement-breakpoint')) {
			if (statement.trim()) await pg.exec(statement)
		}
	}
	db = drizzle(pg)
	holder.db = db
}, 120_000)

afterAll(async () => {
	await pg?.close()
})

beforeEach(async () => {
	vi.clearAllMocks()
	capturedConfirmationLink = null
	__resetEmailChangeReapGateForTests()
	await db.delete(emailChangeTokens)
	await db.delete(loginTokens)
	await db.delete(rateLimits)
	await db.delete(users)

	getPaddleConfig.mockReturnValue({
		apiKey: 'pdl_sdbx_key',
		apiBaseUrl: 'https://sandbox-api.paddle.com',
		webhookSecret: SECRET,
		webhookMaxAgeSeconds: 300,
		isConfigured: true,
	})
	patchPaddleCustomerEmail.mockResolvedValue({
		ok: true,
		email: 'new@example.test',
		updatedAt: PADDLE_V,
	})
	sendEmailChangeConfirmation.mockImplementation(async (_to: string, link: string) => {
		capturedConfirmationLink = link
		return '<conf@smtp-relay.mailin.fr>'
	})
	sendEmailChangeNotice.mockResolvedValue('<notice@smtp-relay.mailin.fr>')
	sendMagicLinkEmail.mockResolvedValue('<magic@smtp-relay.mailin.fr>')
	cancelActiveSubscriptionsForCustomer.mockResolvedValue(undefined)
})

describe('full request → verify round trip', () => {
	it('changes the email atomically: Paddle first, guarded UPDATE, cleanup, one notice', async () => {
		const user = await seedUser()
		await db.insert(loginTokens).values({
			userId: user.id,
			tokenHash: 'a'.repeat(64),
			expiresAt: new Date(Date.now() + 60_000),
		})
		await db.insert(rateLimits).values({
			scope: 'email',
			subject: 'old@example.test',
			requestCount: 1,
			windowStart: new Date(),
		})

		const outcome = await runRequestChain(user.id, 'new@example.test')
		expect(outcome).toMatchObject({ branch: 'sent', userId: user.id })

		// Only the hash is at rest; the raw token exists solely in the emailed link.
		const pend = await pendingTokens(user.id)
		expect(pend).toHaveLength(1)
		expect(pend[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/)
		expect(pend[0]?.previousEmail).toBe('old@example.test')
		expect(pend[0]?.newEmail).toBe('new@example.test')
		expect(sendEmailChangeConfirmation).toHaveBeenCalledWith(
			'new@example.test',
			expect.stringContaining('/api/account/email/verify?token=')
		)

		const rawToken = rawTokenFromCapturedLink()
		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'success', replay: false })

		const after = await readUserById(user.id)
		expect(after?.email).toBe('new@example.test')
		expect(after?.emailUpdatedAt).toBe(PADDLE_V)
		// Entitlement watermark and subscription fields untouched.
		expect(after?.entitlementUpdatedAt).toBeNull()
		expect(after?.subscriptionStatus).toBe('active')

		const tokens = await db
			.select()
			.from(emailChangeTokens)
			.where(eq(emailChangeTokens.userId, user.id))
		expect(tokens[0]?.consumedAt).not.toBeNull()
		expect(tokens[0]?.noticeSentAt).not.toBeNull()

		// Old-address login tokens and the old-email throttle bucket are gone.
		expect(await db.select().from(loginTokens).where(eq(loginTokens.userId, user.id))).toHaveLength(
			0
		)
		expect(
			await db.select().from(rateLimits).where(eq(rateLimits.subject, 'old@example.test'))
		).toHaveLength(0)

		// Exactly one old-address notice, naming the new address.
		expect(sendEmailChangeNotice).toHaveBeenCalledTimes(1)
		expect(sendEmailChangeNotice).toHaveBeenCalledWith('old@example.test', {
			newEmail: 'new@example.test',
		})
		expect(patchPaddleCustomerEmail).toHaveBeenCalledTimes(1)
		expect(patchPaddleCustomerEmail).toHaveBeenCalledWith('ctm_1', 'new@example.test')
	})

	it('NEW address signs in and OLD fails through requestMagicLink', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await verifyEmailChange({ rawToken, sessionUserId: user.id })

		expect(await requestMagicLink('new@example.test', 'https://app.test')).toMatchObject({
			branch: 'sent',
		})
		expect(await requestMagicLink('old@example.test', 'https://app.test')).toEqual({
			branch: 'no-such-user',
		})
	})

	it('keeps existing sessions valid: the old session still validates and /me reads the new email', async () => {
		const user = await seedUser()
		const sessionToken = signSession({
			userId: user.id,
			paddleId: user.paddleId,
			email: user.email,
		})
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await verifyEmailChange({ rawToken, sessionUserId: user.id })

		const req = new Request('https://app.test/api/auth/me', {
			headers: { cookie: `session=${encodeURIComponent(sessionToken)}` },
		})
		const session = await getCurrentUserSession(req)
		expect(session.success).toBe(true)
		expect(session.data?.email).toBe('new@example.test')
		const after = await readUserById(user.id)
		expect(after?.sessionsRevokedAt).toBeNull()
	})

	it('replay is idempotent: no second PATCH, no second notice', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await verifyEmailChange({ rawToken, sessionUserId: user.id })

		const replay = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(replay).toEqual({ outcome: 'success', replay: true })
		expect(patchPaddleCustomerEmail).toHaveBeenCalledTimes(1)
		expect(sendEmailChangeNotice).toHaveBeenCalledTimes(1)
	})

	it('notice send failure never rolls back the committed change', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		sendEmailChangeNotice.mockRejectedValueOnce(new Error('provider down'))

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'success', replay: false })
		expect((await readUserById(user.id))?.email).toBe('new@example.test')
		expect(captureError).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ scope: 'email-change-notice' })
		)
	})

	it('refuses a session mismatch without consuming or calling Paddle', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()

		const stranger = await verifyEmailChange({ rawToken, sessionUserId: 'user-stranger' })
		expect(stranger).toEqual({ outcome: 'session-mismatch' })
		expect(patchPaddleCustomerEmail).not.toHaveBeenCalled()
		expect(await pendingTokens(user.id)).toHaveLength(1)
	})

	it('rejects the change token on the login verify path (cross-purpose)', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		// Login verify only consumes loginTokens rows; a change token is invisible there.
		expect(await consumeLoginToken(rawToken)).toBeNull()
	})

	it('rejects a login token on the email-change verify path (cross-purpose, reverse)', async () => {
		const user = await seedUser()
		const loginRawToken = await createLoginToken(user.id)
		// The change flow only reads emailChangeTokens rows; a login token is invisible there.
		expect(await peekEmailChange({ rawToken: loginRawToken, sessionUserId: user.id })).toEqual({
			outcome: 'invalid',
		})
		expect(await verifyEmailChange({ rawToken: loginRawToken, sessionUserId: user.id })).toEqual({
			outcome: 'invalid',
		})
	})
})

describe('collision handling', () => {
	it('request chain: collision creates no token and sends no email', async () => {
		const user = await seedUser()
		await seedUser({ email: 'taken@example.test', paddleId: 'ctm_2' })

		const outcome = await runRequestChain(user.id, 'taken@example.test')
		expect(outcome).toEqual({ branch: 'collision', userId: user.id })
		expect(await pendingTokens(user.id)).toHaveLength(0)
		expect(sendEmailChangeConfirmation).not.toHaveBeenCalled()
	})

	it('verify: a bystander who takes the address mid-flow refuses before PATCH', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await seedUser({ email: 'new@example.test', paddleId: 'ctm_2' })

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'refused', reason: 'collision' })
		expect(patchPaddleCustomerEmail).not.toHaveBeenCalled()
		const after = await readUserById(user.id)
		expect(after?.email).toBe('old@example.test')
		// The bystander row must not move.
		const bystander = await db.select().from(users).where(eq(users.paddleId, 'ctm_2'))
		expect(bystander[0]?.email).toBe('new@example.test')
	})

	it('collision check uses lower(email): a legacy mixed-case row still collides', async () => {
		const user = await seedUser()
		await seedUser({ email: 'New@Example.TEST', paddleId: 'ctm_2' })
		const outcome = await runRequestChain(user.id, 'new@example.test')
		expect(outcome).toEqual({ branch: 'collision', userId: user.id })
	})
})

describe('Paddle failure and divergence', () => {
	it('Paddle failure leaves the app unchanged, the token live and the outcome retryable', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		patchPaddleCustomerEmail.mockResolvedValue({ ok: false, reason: 'http-error' })

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'paddle-failure', reason: 'http-error' })
		const after = await readUserById(user.id)
		expect(after?.email).toBe('old@example.test')
		expect(await pendingTokens(user.id)).toHaveLength(1)
		expect(sendEmailChangeNotice).not.toHaveBeenCalled()
		expect(captureError).toHaveBeenCalled()
	})

	it('supersession: a competing change after the token was issued refuses without PATCH', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await db.update(users).set({ email: 'other@example.test' }).where(eq(users.id, user.id))

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'refused', reason: 'superseded' })
		expect(patchPaddleCustomerEmail).not.toHaveBeenCalled()
	})

	it('token deleted mid-flow (after PATCH) refuses loudly and captures reconciliation', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		// A competing Paddle-side move deletes the pending token while our PATCH is in flight.
		patchPaddleCustomerEmail.mockImplementation(async () => {
			await db.delete(emailChangeTokens).where(eq(emailChangeTokens.userId, user.id))
			return { ok: true, email: 'new@example.test', updatedAt: PADDLE_V }
		})

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified.outcome).toBe('refused')
		expect((await readUserById(user.id))?.email).toBe('old@example.test')
		expect(captureError).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ scope: 'email-change-reconciliation' })
		)
	})

	it('paddleId change between PATCH and the final transaction refuses and captures', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		// A competing Paddle-side re-key lands after our advisory read but before the
		// locked transaction: the patched customer is no longer the locked row's customer.
		patchPaddleCustomerEmail.mockImplementation(async () => {
			await db.update(users).set({ paddleId: 'ctm_9' }).where(eq(users.id, user.id))
			return { ok: true, email: 'new@example.test', updatedAt: PADDLE_V }
		})

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'refused', reason: 'paddle-id-changed' })
		const after = await readUserById(user.id)
		expect(after?.email).toBe('old@example.test')
		expect(await pendingTokens(user.id)).toHaveLength(1)
		expect(captureError).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ scope: 'email-change-reconciliation' })
		)
	})
})

describe('webhook echo ordering', () => {
	it('echo before verify: finalize as already-applied, skip the PATCH, claim the notice', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()

		// The Paddle-side echo lands first and applies the new address.
		await customerUpdatedEvent('new@example.test', '2026-12-25T11:59:00.000Z')
		expect((await readUserById(user.id))?.email).toBe('new@example.test')

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'success', replay: false })
		expect(patchPaddleCustomerEmail).not.toHaveBeenCalled()
		expect(sendEmailChangeNotice).toHaveBeenCalledTimes(1)
		const tokens = await db
			.select()
			.from(emailChangeTokens)
			.where(eq(emailChangeTokens.userId, user.id))
		expect(tokens[0]?.consumedAt).not.toBeNull()
		expect(tokens[0]?.noticeSentAt).not.toBeNull()
	})

	it('echo between PATCH and final tx: watermark advances to the PATCH updated_at', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		const echoAt = '2026-12-25T11:59:00.000Z'
		const patchV = Date.parse('2026-12-25T12:05:00.000Z')
		// The echo lands while our PATCH is in flight, before the final transaction.
		patchPaddleCustomerEmail.mockImplementation(async () => {
			await customerUpdatedEvent('new@example.test', echoAt)
			return { ok: true, email: 'new@example.test', updatedAt: patchV }
		})

		const verified = await verifyEmailChange({ rawToken, sessionUserId: user.id })
		expect(verified).toEqual({ outcome: 'success', replay: false })
		const after = await readUserById(user.id)
		expect(after?.email).toBe('new@example.test')
		// Non-regressing stamp: the watermark sits at the PATCH's updated_at, not the
		// older echo occurred_at, so a delayed older event cannot regress the email.
		expect(after?.emailUpdatedAt).toBe(patchV)
		expect(sendEmailChangeNotice).toHaveBeenCalledTimes(1)
	})

	it('echo after success no-ops and cannot regress the watermark', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await verifyEmailChange({ rawToken, sessionUserId: user.id })
		const watermarkAfterSuccess = (await readUserById(user.id))?.emailUpdatedAt

		// A stale echo carrying the OLD address must not resurrect it.
		await customerUpdatedEvent('old@example.test', '2026-12-25T11:00:00.000Z')
		const after = await readUserById(user.id)
		expect(after?.email).toBe('new@example.test')
		expect(after?.emailUpdatedAt).toBe(watermarkAfterSuccess)
	})

	it('a real Paddle-side move deletes pending change tokens beside loginTokens', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		expect(await pendingTokens(user.id)).toHaveLength(1)

		await customerUpdatedEvent('portal@example.test', '2026-12-25T12:30:00.000Z')
		expect((await readUserById(user.id))?.email).toBe('portal@example.test')
		expect(await pendingTokens(user.id)).toHaveLength(0)
	})
})

describe('erasure and reaper', () => {
	it('account deletion removes change tokens and old/current email buckets in FK-safe order', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		await db.insert(rateLimits).values({
			scope: 'email',
			subject: 'old@example.test',
			requestCount: 1,
			windowStart: new Date(),
		})
		await db.insert(rateLimits).values({
			scope: 'email-change-request-user',
			subject: user.id,
			userId: user.id,
			requestCount: 1,
			windowStart: new Date(),
		})

		const sessionToken = signSession({
			userId: user.id,
			paddleId: user.paddleId,
			email: user.email,
		})
		const req = new Request('https://app.test/api/account/delete', {
			method: 'POST',
			headers: { cookie: `session=${encodeURIComponent(sessionToken)}` },
		})
		const result = await deleteUserAccount(req)
		expect(result).toEqual({ success: true })

		expect(await db.select().from(users).where(eq(users.id, user.id))).toHaveLength(0)
		expect(
			await db.select().from(emailChangeTokens).where(eq(emailChangeTokens.userId, user.id))
		).toHaveLength(0)
		expect(await db.select().from(rateLimits)).toHaveLength(0)
	})

	it('erasure clears BOTH old and current email buckets when they differ', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		// Echo applies the change while the token stays live: current email is now the
		// new address, the token's previousEmail is still the old one.
		await customerUpdatedEvent('new@example.test', '2026-12-25T11:59:00.000Z')
		expect((await readUserById(user.id))?.email).toBe('new@example.test')
		for (const subject of ['old@example.test', 'new@example.test']) {
			await db.insert(rateLimits).values({
				scope: 'email',
				subject,
				requestCount: 1,
				windowStart: new Date(),
			})
		}

		const sessionToken = signSession({
			userId: user.id,
			paddleId: user.paddleId,
			email: 'new@example.test',
		})
		const req = new Request('https://app.test/api/account/delete', {
			method: 'POST',
			headers: { cookie: `session=${encodeURIComponent(sessionToken)}` },
		})
		expect(await deleteUserAccount(req)).toEqual({ success: true })
		expect(await db.select().from(rateLimits)).toHaveLength(0)
	})

	it('erasure never clears a bucket keyed by the pending newEmail (cross-user protection)', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		// Another account came to own the requested address in the meantime; its
		// magic-link throttle bucket must survive this user's erasure.
		await db.insert(rateLimits).values({
			scope: 'email',
			subject: 'new@example.test',
			requestCount: 3,
			windowStart: new Date(),
		})

		const sessionToken = signSession({
			userId: user.id,
			paddleId: user.paddleId,
			email: user.email,
		})
		const req = new Request('https://app.test/api/account/delete', {
			method: 'POST',
			headers: { cookie: `session=${encodeURIComponent(sessionToken)}` },
		})
		expect(await deleteUserAccount(req)).toEqual({ success: true })

		const remaining = await db.select().from(rateLimits)
		expect(remaining).toHaveLength(1)
		expect(remaining[0]?.subject).toBe('new@example.test')
	})

	it('the one-live-per-user backstop index rejects a second unconsumed token', async () => {
		const user = await seedUser()
		await runRequestChain(user.id, 'new@example.test')
		await expect(
			db.insert(emailChangeTokens).values({
				userId: user.id,
				tokenHash: 'e'.repeat(64),
				previousEmail: 'old@example.test',
				newEmail: 'other@example.test',
				expiresAt: new Date(Date.now() + 600_000),
			})
		).rejects.toMatchObject({ code: '23505' })
	})

	it('the reaper reclaims expired rows and keeps live ones', async () => {
		const user = await seedUser()
		await db.insert(emailChangeTokens).values({
			userId: user.id,
			tokenHash: 'b'.repeat(64),
			previousEmail: 'old@example.test',
			newEmail: 'new@example.test',
			expiresAt: new Date(Date.now() - 60_000),
			consumedAt: new Date(Date.now() - 120_000),
		})
		await db.insert(emailChangeTokens).values({
			userId: user.id,
			tokenHash: 'c'.repeat(64),
			previousEmail: 'old@example.test',
			newEmail: 'newer@example.test',
			expiresAt: new Date(Date.now() + 600_000),
		})

		maybeReapExpiredEmailChangeTokens(Date.now())
		await new Promise((resolve) => setTimeout(resolve, 50))

		const remaining = await db.select().from(emailChangeTokens)
		expect(remaining).toHaveLength(1)
		expect(remaining[0]?.tokenHash).toBe('c'.repeat(64))
	})
})

describe('bystander isolation', () => {
	it("a successful change never touches another user's row, tokens or buckets", async () => {
		const user = await seedUser()
		const bystander = await seedUser({ email: 'by@example.test', paddleId: 'ctm_2' })
		await db.insert(loginTokens).values({
			userId: bystander.id,
			tokenHash: 'd'.repeat(64),
			expiresAt: new Date(Date.now() + 60_000),
		})

		await runRequestChain(user.id, 'new@example.test')
		const rawToken = rawTokenFromCapturedLink()
		await verifyEmailChange({ rawToken, sessionUserId: user.id })

		const after = await readUserById(bystander.id)
		expect(after?.email).toBe('by@example.test')
		expect(after?.emailUpdatedAt).toBeNull()
		expect(
			await db.select().from(loginTokens).where(eq(loginTokens.userId, bystander.id))
		).toHaveLength(1)
	})
})
