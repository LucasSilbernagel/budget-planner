import { db } from '@budget-planner/db/client'
import { emailChangeTokens } from '@budget-planner/db/schema'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { createIntervalGate, passIfDue } from '@/server/rate-limit/interval-gate'
import { generateRawToken, hashToken } from './login-token'

export { generateRawToken, hashToken }

export const EMAIL_CHANGE_TOKEN_TTL_MS = 15 * 60 * 1000

export type EmailChangeTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type EmailChangeTokenRow = {
	id: string
	userId: string
	previousEmail: string
	newEmail: string
	expiresAt: Date
	consumedAt: Date | null
	noticeSentAt: Date | null
}

// 'expired' covers consumed-and-expired too: both are refused, and the classifier never
// needs to tell them apart.
export type EmailChangeTokenRead =
	| { state: 'unknown' }
	| { state: 'live' | 'expired' | 'consumed'; token: EmailChangeTokenRow }

const tokenColumns = {
	id: emailChangeTokens.id,
	userId: emailChangeTokens.userId,
	previousEmail: emailChangeTokens.previousEmail,
	newEmail: emailChangeTokens.newEmail,
	expiresAt: emailChangeTokens.expiresAt,
	consumedAt: emailChangeTokens.consumedAt,
	noticeSentAt: emailChangeTokens.noticeSentAt,
}

function classify(row: EmailChangeTokenRow | undefined, now: Date): EmailChangeTokenRead {
	if (!row) {
		return { state: 'unknown' }
	}
	if (row.expiresAt.getTime() <= now.getTime()) {
		return { state: 'expired', token: row }
	}
	if (row.consumedAt !== null) {
		return { state: 'consumed', token: row }
	}
	return { state: 'live', token: row }
}

export async function readEmailChangeToken(
	rawToken: string,
	now: Date = new Date()
): Promise<EmailChangeTokenRead> {
	if (!rawToken) {
		return { state: 'unknown' }
	}
	const rows = await db
		.select(tokenColumns)
		.from(emailChangeTokens)
		.where(eq(emailChangeTokens.tokenHash, hashToken(rawToken)))
		.limit(1)
	return classify(rows[0], now)
}

// Inside the final transaction: the row lock serializes concurrent verifies of one token.
export async function lockEmailChangeToken(
	tx: EmailChangeTx,
	rawToken: string,
	now: Date = new Date()
): Promise<EmailChangeTokenRead> {
	if (!rawToken) {
		return { state: 'unknown' }
	}
	const rows = await tx
		.select(tokenColumns)
		.from(emailChangeTokens)
		.where(eq(emailChangeTokens.tokenHash, hashToken(rawToken)))
		.limit(1)
		.for('update')
	return classify(rows[0], now)
}

// The single conditional UPDATE is the concurrency control: of two racing consumes, one wins.
export async function consumeEmailChangeToken(
	tx: EmailChangeTx,
	rawToken: string,
	now: Date = new Date()
): Promise<EmailChangeTokenRow | null> {
	if (!rawToken) {
		return null
	}
	const consumed = await tx
		.update(emailChangeTokens)
		.set({ consumedAt: now })
		.where(
			and(
				eq(emailChangeTokens.tokenHash, hashToken(rawToken)),
				isNull(emailChangeTokens.consumedAt),
				gt(emailChangeTokens.expiresAt, now)
			)
		)
		.returning(tokenColumns)
	return consumed[0] ?? null
}

// One live token per user: the caller holds the user-row lock, so concurrent requests serialize.
export async function replaceEmailChangeToken(
	tx: EmailChangeTx,
	{
		userId,
		previousEmail,
		newEmail,
		now = new Date(),
	}: {
		userId: string
		previousEmail: string
		newEmail: string
		now?: Date
	}
): Promise<string> {
	await tx
		.delete(emailChangeTokens)
		.where(and(eq(emailChangeTokens.userId, userId), isNull(emailChangeTokens.consumedAt)))
	const rawToken = generateRawToken()
	await tx.insert(emailChangeTokens).values({
		userId,
		tokenHash: hashToken(rawToken),
		previousEmail,
		newEmail,
		expiresAt: new Date(now.getTime() + EMAIL_CHANGE_TOKEN_TTL_MS),
	})
	return rawToken
}

export async function deleteUserEmailChangeTokens(
	tx: EmailChangeTx,
	userId: string
): Promise<void> {
	await tx.delete(emailChangeTokens).where(eq(emailChangeTokens.userId, userId))
}

// Claims the one old-address notice attempt inside the committing transaction; the caller
// sends only when this returns true, so a replay never resends.
export async function claimEmailChangeNotice(
	tx: EmailChangeTx,
	tokenId: string,
	now: Date = new Date()
): Promise<boolean> {
	const claimed = await tx
		.update(emailChangeTokens)
		.set({ noticeSentAt: now })
		.where(and(eq(emailChangeTokens.id, tokenId), isNull(emailChangeTokens.noticeSentAt)))
		.returning({ id: emailChangeTokens.id })
	return claimed.length > 0
}

const REAP_INTERVAL_MS = 15 * 60 * 1000
const REAP_BATCH_LIMIT = 5000
const reapGate = createIntervalGate()

export function __resetEmailChangeReapGateForTests(): void {
	reapGate.lastPassedAt = 0
}

// In-request, not cron: scale-to-zero leaves no background process. SKIP LOCKED avoids
// deadlock with erasure's deletes; the batch cap bounds how long erasure can wait on us.
export function maybeReapExpiredEmailChangeTokens(now: number): void {
	if (!passIfDue(reapGate, REAP_INTERVAL_MS, now)) {
		return
	}
	// An explicit UTC string, not a Date: pg serializes a Date as local time with an offset.
	const cutoff = new Date(now).toISOString()
	const onFailure = (error: unknown): void => {
		logger.error('[EmailChangeTokens] expired-row sweep failed', {
			error: error instanceof Error ? error.message : String(error),
		})
	}
	try {
		void Promise.resolve(
			db.execute(sql`
        DELETE FROM ${emailChangeTokens}
        WHERE ctid IN (
          SELECT ctid FROM ${emailChangeTokens}
          WHERE ${emailChangeTokens.expiresAt} < ${cutoff}
          ORDER BY ${emailChangeTokens.expiresAt}
          LIMIT ${REAP_BATCH_LIMIT}
          FOR UPDATE SKIP LOCKED
        )
      `)
		).catch(onFailure)
	} catch (error) {
		onFailure(error)
	}
}
