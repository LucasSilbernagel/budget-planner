import { db } from '@budget-planner/db/client'
import { emailChangeTokens, loginTokens, rateLimits, users } from '@budget-planner/db/schema'
import { and, eq, isNull, ne, sql } from 'drizzle-orm'
import { captureError } from '@/lib/error-tracking'
import { logger } from '@/lib/logger'
import { sendEmailChangeConfirmation, sendEmailChangeNotice } from '@/server/email/mailer'
import { patchPaddleCustomerEmail } from '@/server/paddle/customer-api'
import { normalizeEmail } from './email'
import {
	claimEmailChangeNotice,
	consumeEmailChangeToken,
	type EmailChangeTokenRead,
	type EmailChangeTx,
	lockEmailChangeToken,
	readEmailChangeToken,
	replaceEmailChangeToken,
} from './email-change-token'
import { emailWatermarkGuard, stampEmailWatermark } from './email-watermark'
import { toMessageRef } from './magic-link'

// The target is the fixed verify route; only the opaque token is user-influenced.
function buildEmailChangeVerifyLink(baseUrl: string, rawToken: string): string {
	const url = new URL('/api/account/email/verify', baseUrl)
	url.searchParams.set('token', rawToken)
	return url.toString()
}

export type EmailChangeStage = 'token' | 'send' | 'paddle' | 'transaction' | 'notice'

export class EmailChangeStageError extends Error {
	readonly stage: EmailChangeStage

	constructor(stage: EmailChangeStage, cause: unknown) {
		super(`Email-change failed at stage '${stage}'`, { cause })
		this.name = 'EmailChangeStageError'
		this.stage = stage
	}
}

async function atStage<T>(stage: EmailChangeStage, run: () => Promise<T>): Promise<T> {
	try {
		return await run()
	} catch (error) {
		throw new EmailChangeStageError(stage, error)
	}
}

export type EmailChangeUserRow = {
	id: string
	email: string
	paddleId: string
	isDeleted: boolean
}

const userColumns = {
	id: users.id,
	email: users.email,
	paddleId: users.paddleId,
	isDeleted: users.isDeleted,
}

async function readUser(userId: string): Promise<EmailChangeUserRow | null> {
	const rows = await db.select(userColumns).from(users).where(eq(users.id, userId)).limit(1)
	return rows[0] ?? null
}

// `lower(email)` matches the login predicate: an exact match misses legacy mixed-case rows.
// Excludes only the same id; soft-deleted and any-status rows still collide.
async function findCollisionUserId(newEmail: string, userId: string): Promise<string | null> {
	const rows = await db
		.select({ id: users.id })
		.from(users)
		.where(and(sql`lower(${users.email}) = ${newEmail}`, ne(users.id, userId)))
		.limit(1)
	return rows[0]?.id ?? null
}

async function findCollisionUserIdTx(
	tx: EmailChangeTx,
	newEmail: string,
	userId: string
): Promise<string | null> {
	const rows = await tx
		.select({ id: users.id })
		.from(users)
		.where(and(sql`lower(${users.email}) = ${newEmail}`, ne(users.id, userId)))
		.limit(1)
	return rows[0]?.id ?? null
}

// Pure and table-driven: token row + user row + collision row -> outcome. Used both
// advisoryly (before any Paddle call) and inside the final transaction (locked rows).
export type EmailChangeClassification =
	| { outcome: 'invalid' }
	| {
			outcome: 'refused'
			reason: 'consumed-divergent' | 'superseded' | 'collision' | 'paddle-id-changed'
	  }
	| { outcome: 'idempotent-success' }
	| { outcome: 'already-applied' }
	| { outcome: 'proceed' }

export function classifyEmailChange({
	token,
	user,
	expectedPaddleId,
	collisionUserId,
}: {
	token: EmailChangeTokenRead
	user: EmailChangeUserRow | null
	/** The paddleId from the advisory read; a locked row must still match it. */
	expectedPaddleId: string
	collisionUserId: string | null
}): EmailChangeClassification {
	if (token.state === 'unknown' || token.state === 'expired') {
		return { outcome: 'invalid' }
	}
	if (!user || user.isDeleted) {
		return { outcome: 'invalid' }
	}
	const row = token.token
	const current = normalizeEmail(user.email)

	if (token.state === 'consumed') {
		return current === row.newEmail
			? { outcome: 'idempotent-success' }
			: { outcome: 'refused', reason: 'consumed-divergent' }
	}

	if (user.paddleId !== expectedPaddleId) {
		return { outcome: 'refused', reason: 'paddle-id-changed' }
	}
	if (current === row.newEmail) {
		return collisionUserId !== null
			? { outcome: 'refused', reason: 'collision' }
			: { outcome: 'already-applied' }
	}
	if (current === row.previousEmail) {
		return collisionUserId !== null
			? { outcome: 'refused', reason: 'collision' }
			: { outcome: 'proceed' }
	}
	return { outcome: 'refused', reason: 'superseded' }
}

export type EmailChangeRequestOutcome =
	| { branch: 'no-such-user' }
	| { branch: 'no-op' }
	| { branch: 'collision'; userId: string }
	| { branch: 'sent'; userId: string; messageRef?: string }

// Runs inside the route's fire-and-forget chain: the generic response has already returned,
// so nothing here may influence it. Commits the token before sending.
export async function requestEmailChange({
	userId,
	newEmail,
	baseUrl,
}: {
	userId: string
	newEmail: string
	baseUrl: string
}): Promise<EmailChangeRequestOutcome> {
	// Normalize at the service boundary too: the collision predicate and normalized
	// storage are only true if newEmail is lowercase here, whichever caller reaches us.
	const normalizedNewEmail = normalizeEmail(newEmail)
	const prepared = await atStage('token', () =>
		db.transaction(async (tx) => {
			const locked = await tx
				.select(userColumns)
				.from(users)
				.where(eq(users.id, userId))
				.limit(1)
				.for('update')
			const user = locked[0]
			if (!user || user.isDeleted) {
				return { kind: 'no-such-user' } as const
			}
			const current = normalizeEmail(user.email)
			if (current === normalizedNewEmail) {
				return { kind: 'no-op' } as const
			}
			const collision = await findCollisionUserIdTx(tx, normalizedNewEmail, userId)
			if (collision) {
				return { kind: 'collision' } as const
			}
			const rawToken = await replaceEmailChangeToken(tx, {
				userId,
				previousEmail: current,
				newEmail: normalizedNewEmail,
			})
			return { kind: 'token-created', rawToken } as const
		})
	)

	if (prepared.kind === 'no-such-user') {
		return { branch: 'no-such-user' }
	}
	if (prepared.kind === 'no-op') {
		return { branch: 'no-op' }
	}
	if (prepared.kind === 'collision') {
		// Server-side only: the response was already the generic 200.
		logger.warn('Email-change request refused: address belongs to another account', { userId })
		return { branch: 'collision', userId }
	}

	const messageId = await atStage('send', () =>
		sendEmailChangeConfirmation(
			normalizedNewEmail,
			buildEmailChangeVerifyLink(baseUrl, prepared.rawToken)
		)
	)
	const messageRef = toMessageRef(messageId)
	return { branch: 'sent', userId, ...(messageRef ? { messageRef } : {}) }
}

export type EmailChangePeekOutcome =
	| { outcome: 'invalid' }
	| { outcome: 'session-mismatch' }
	| { outcome: 'confirm'; previousEmail: string; newEmail: string }

// Read-only: the GET interstitial never consumes the token or writes anything.
export async function peekEmailChange({
	rawToken,
	sessionUserId,
}: {
	rawToken: string
	sessionUserId: string
}): Promise<EmailChangePeekOutcome> {
	const tokenRead = await readEmailChangeToken(rawToken)
	if (tokenRead.state !== 'live') {
		return { outcome: 'invalid' }
	}
	if (tokenRead.token.userId !== sessionUserId) {
		return { outcome: 'session-mismatch' }
	}
	return {
		outcome: 'confirm',
		previousEmail: tokenRead.token.previousEmail,
		newEmail: tokenRead.token.newEmail,
	}
}

export type EmailChangeVerifyOutcome =
	| { outcome: 'invalid' }
	| { outcome: 'session-mismatch' }
	| {
			outcome: 'refused'
			reason: 'consumed-divergent' | 'superseded' | 'collision' | 'paddle-id-changed' | 'error'
	  }
	| { outcome: 'paddle-failure'; reason: string }
	| { outcome: 'success'; replay: boolean }

// Thrown to roll the final transaction back when the locked rows disagree with the
// advisory classification. Post-PATCH this is a reconciliation event, not a retry.
class EmailChangeDivergence extends Error {
	constructor(readonly classification: EmailChangeClassification) {
		super(`Email-change divergence: ${classification.outcome}`)
		this.name = 'EmailChangeDivergence'
	}
}

function isUniqueViolation(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === '23505'
	)
}

async function sendNoticeBestEffort(previousEmail: string, newEmail: string): Promise<void> {
	try {
		await atStage('notice', () => sendEmailChangeNotice(previousEmail, { newEmail }))
	} catch (error) {
		const stage = error instanceof EmailChangeStageError ? error.stage : undefined
		const original = error instanceof EmailChangeStageError ? error.cause : error
		captureError(original, { scope: 'email-change-notice', stage })
	}
}

type FinalTxResult = { kind: 'success'; noticeClaimed: boolean; replay: boolean }

// Locks user then token (erasure's user-first order), re-checks every advisory decision,
// and applies the value + watermark guards in the UPDATE itself.
async function runFinalTransaction({
	rawToken,
	tokenUserId,
	sessionUserId,
	newEmail,
	previousEmail,
	advisoryPaddleId,
	patchedUpdatedAt,
}: {
	rawToken: string
	tokenUserId: string
	sessionUserId: string
	newEmail: string
	previousEmail: string
	advisoryPaddleId: string
	/** Null when no PATCH happened (echo-applied finalization): 'proceed' is then a divergence. */
	patchedUpdatedAt: number | null
}): Promise<FinalTxResult> {
	return db.transaction(async (tx) => {
		const now = new Date()
		const locked = await tx
			.select(userColumns)
			.from(users)
			.where(eq(users.id, tokenUserId))
			.limit(1)
			.for('update')
		const user = locked[0] ?? null
		const tokenRead = await lockEmailChangeToken(tx, rawToken, now)
		// Re-check inside the lock: the locked token must belong to the session
		// user and to the locked user row — the advisory check alone is not enough.
		if (
			tokenRead.state !== 'unknown' &&
			(tokenRead.token.userId !== sessionUserId ||
				(user !== null && user.id !== tokenRead.token.userId))
		) {
			throw new EmailChangeDivergence({ outcome: 'invalid' })
		}
		const collisionUserId =
			tokenRead.state === 'unknown' ? null : await findCollisionUserIdTx(tx, newEmail, tokenUserId)

		const classification = classifyEmailChange({
			token: tokenRead,
			user,
			expectedPaddleId: advisoryPaddleId,
			collisionUserId,
		})

		if (classification.outcome === 'invalid' || classification.outcome === 'refused') {
			throw new EmailChangeDivergence(classification)
		}
		if (classification.outcome === 'idempotent-success') {
			return { kind: 'success', noticeClaimed: false, replay: true }
		}
		if (classification.outcome === 'proceed' && patchedUpdatedAt === null) {
			throw new EmailChangeDivergence(classification)
		}
		if (tokenRead.state !== 'live') {
			throw new EmailChangeDivergence({ outcome: 'invalid' })
		}

		const tokenRow = tokenRead.token
		const consumed = await consumeEmailChangeToken(tx, rawToken, now)
		if (!consumed) {
			throw new EmailChangeDivergence({ outcome: 'refused', reason: 'consumed-divergent' })
		}

		if (classification.outcome === 'proceed' && patchedUpdatedAt !== null) {
			const updated = await tx
				.update(users)
				.set({ email: newEmail, emailUpdatedAt: patchedUpdatedAt })
				.where(
					and(
						emailWatermarkGuard(tokenUserId, patchedUpdatedAt),
						sql`lower(${users.email}) = ${previousEmail}`
					)
				)
				.returning({ id: users.id })
			if (updated.length === 0) {
				// Never retry blindly: the guard suppressed the write on purpose.
				throw new EmailChangeDivergence({ outcome: 'refused', reason: 'superseded' })
			}
			await tx.delete(loginTokens).where(eq(loginTokens.userId, tokenUserId))
			await tx
				.delete(emailChangeTokens)
				.where(
					and(
						eq(emailChangeTokens.userId, tokenUserId),
						isNull(emailChangeTokens.consumedAt),
						ne(emailChangeTokens.id, consumed.id)
					)
				)
			await tx
				.delete(rateLimits)
				.where(and(eq(rateLimits.scope, 'email'), eq(rateLimits.subject, previousEmail)))
		}

		if (classification.outcome === 'already-applied' && patchedUpdatedAt !== null) {
			// Our PATCH postdates the echo that applied the address: advance the watermark
			// to Paddle's record (non-regressing) so a delayed older event cannot regress it.
			await stampEmailWatermark(tx, tokenUserId, patchedUpdatedAt)
		}

		const noticeClaimed = await claimEmailChangeNotice(tx, tokenRow.id)
		return { kind: 'success', noticeClaimed, replay: false }
	})
}

export async function verifyEmailChange({
	rawToken,
	sessionUserId,
}: {
	rawToken: string
	sessionUserId: string
}): Promise<EmailChangeVerifyOutcome> {
	const tokenRead = await readEmailChangeToken(rawToken)
	if (tokenRead.state === 'unknown') {
		return { outcome: 'invalid' }
	}
	const token = tokenRead.token
	if (token.userId !== sessionUserId) {
		return { outcome: 'session-mismatch' }
	}

	const user = await readUser(token.userId)
	const collisionUserId = await findCollisionUserId(token.newEmail, token.userId)
	const advisoryPaddleId = user?.paddleId ?? ''
	const classification = classifyEmailChange({
		token: tokenRead,
		user,
		expectedPaddleId: advisoryPaddleId,
		collisionUserId,
	})

	if (classification.outcome === 'invalid') {
		return { outcome: 'invalid' }
	}
	if (classification.outcome === 'refused') {
		return { outcome: 'refused', reason: classification.reason }
	}
	if (classification.outcome === 'idempotent-success') {
		return { outcome: 'success', replay: true }
	}

	// 'proceed' patches Paddle first; 'already-applied' skips the PATCH so a replay can
	// never clobber a newer Paddle-side change.
	let patchedUpdatedAt: number | null = null
	if (classification.outcome === 'proceed') {
		const patch = await atStage('paddle', () =>
			patchPaddleCustomerEmail(advisoryPaddleId, token.newEmail)
		)
		if (!patch.ok) {
			captureError(new Error(`Paddle customer PATCH failed: ${patch.reason}`), {
				scope: 'email-change-paddle',
				reason: patch.reason,
			})
			return { outcome: 'paddle-failure', reason: patch.reason }
		}
		patchedUpdatedAt = patch.updatedAt
	}

	let result: FinalTxResult
	try {
		result = await atStage('transaction', () =>
			runFinalTransaction({
				rawToken,
				tokenUserId: token.userId,
				sessionUserId,
				newEmail: token.newEmail,
				previousEmail: token.previousEmail,
				advisoryPaddleId,
				patchedUpdatedAt,
			})
		)
	} catch (error) {
		const divergence =
			error instanceof EmailChangeStageError && error.cause instanceof EmailChangeDivergence
				? error.cause
				: error instanceof EmailChangeDivergence
					? error
					: null
		const original = error instanceof EmailChangeStageError ? error.cause : error
		if (divergence || isUniqueViolation(original)) {
			// Paddle may already hold the new address: loud, distinct, never compensated blindly.
			captureError(original, {
				scope: 'email-change-reconciliation',
				classification: divergence?.classification.outcome ?? 'unique-violation',
			})
			return {
				outcome: 'refused',
				reason: isUniqueViolation(original)
					? 'collision'
					: divergence?.classification.outcome === 'refused'
						? divergence.classification.reason
						: 'error',
			}
		}
		captureError(original, { scope: 'email-change-verify' })
		return { outcome: 'refused', reason: 'error' }
	}

	if (result.noticeClaimed) {
		await sendNoticeBestEffort(token.previousEmail, token.newEmail)
	}
	return { outcome: 'success', replay: result.replay }
}
