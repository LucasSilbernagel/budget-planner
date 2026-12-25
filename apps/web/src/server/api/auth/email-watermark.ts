// One non-regressing predicate for every writer of `users.emailUpdatedAt`: the Paddle
// webhook and the email-change verify. Two copies would drift apart.

import type { db } from '@budget-planner/db/client'
import { users } from '@budget-planner/db/schema'
import { and, eq, isNull, lt, or } from 'drizzle-orm'

export type EmailWatermarkTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

// Carried into the UPDATE's WHERE, not just pre-checked: two concurrent writers can both
// pass a pre-read, and the loser must match no row. A NULL watermark always passes.
export function emailWatermarkGuard(userId: string, occurredAt: number) {
	return and(
		eq(users.id, userId),
		or(isNull(users.emailUpdatedAt), lt(users.emailUpdatedAt, occurredAt))
	)
}

// Advance the email watermark without touching the address itself. Never writes
// `entitlementUpdatedAt`: the streams order independently.
export async function stampEmailWatermark(
	tx: EmailWatermarkTx,
	userId: string,
	occurredAt: number
): Promise<void> {
	await tx
		.update(users)
		.set({ emailUpdatedAt: occurredAt })
		.where(emailWatermarkGuard(userId, occurredAt))
}
