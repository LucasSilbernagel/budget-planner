import { describe, expect, it, vi } from 'vitest'

const { updateSet } = vi.hoisted(() => {
	const updateWhere = vi.fn(() => Promise.resolve(undefined))
	const updateSet = vi.fn((_values: Record<string, unknown>) => ({ where: updateWhere }))
	return { updateSet }
})

vi.mock('@budget-planner/db/client', () => ({
	db: { update: vi.fn(() => ({ set: updateSet })) },
}))

import { users } from '@budget-planner/db/schema'
import { emailWatermarkGuard, stampEmailWatermark } from '../email-watermark'

describe('emailWatermarkGuard', () => {
	it('builds a predicate over the user id and emailUpdatedAt', () => {
		const guard = emailWatermarkGuard('user-1', 1000)
		expect(guard).toBeDefined()
		// The predicate's SQL shape is proven against real PG in the PGlite suites.
		expect(typeof guard).toBe('object')
	})
})

describe('stampEmailWatermark', () => {
	it('advances only emailUpdatedAt — never the address or entitlementUpdatedAt', async () => {
		const tx = { update: vi.fn(() => ({ set: updateSet })) } as never
		await stampEmailWatermark(tx, 'user-1', 1000)

		expect(updateSet).toHaveBeenCalledTimes(1)
		const setArg = updateSet.mock.calls[0]?.[0] as Record<string, unknown>
		expect(setArg).toEqual({ emailUpdatedAt: 1000 })
		expect(setArg).not.toHaveProperty('email')
		expect(setArg).not.toHaveProperty('entitlementUpdatedAt')
		expect(users.emailUpdatedAt).toBeDefined()
	})
})
