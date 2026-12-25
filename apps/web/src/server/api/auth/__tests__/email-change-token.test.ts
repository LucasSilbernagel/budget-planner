import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
	dbSelect,
	dbUpdate,
	dbDelete,
	dbInsert,
	dbExecute,
	selectLimit,
	updateReturning,
	insertValues,
	deleteWhere,
} = vi.hoisted(() => {
	const selectLimit = vi.fn()
	const selectWhere = vi.fn(() => ({ limit: selectLimit }))
	const selectFrom = vi.fn(() => ({ where: selectWhere }))
	const dbSelect = vi.fn(() => ({ from: selectFrom }))
	const updateReturning = vi.fn()
	const updateWhere = vi.fn(() => ({ returning: updateReturning }))
	const updateSet = vi.fn(() => ({ where: updateWhere }))
	const dbUpdate = vi.fn(() => ({ set: updateSet }))
	const deleteWhere = vi.fn(() => Promise.resolve(undefined))
	const dbDelete = vi.fn(() => ({ where: deleteWhere }))
	const insertValues = vi.fn((_values: Record<string, unknown>) => Promise.resolve(undefined))
	const dbInsert = vi.fn(() => ({ values: insertValues }))
	const dbExecute = vi.fn((_query: unknown) => Promise.resolve(undefined))
	return {
		dbSelect,
		dbUpdate,
		dbDelete,
		dbInsert,
		dbExecute,
		selectLimit,
		updateReturning,
		insertValues,
		deleteWhere,
	}
})

vi.mock('@budget-planner/db/client', () => ({
	db: {
		select: dbSelect,
		update: dbUpdate,
		delete: dbDelete,
		insert: dbInsert,
		execute: dbExecute,
	},
}))
vi.mock('@/lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import {
	__resetEmailChangeReapGateForTests,
	claimEmailChangeNotice,
	consumeEmailChangeToken,
	EMAIL_CHANGE_TOKEN_TTL_MS,
	generateRawToken,
	hashToken,
	maybeReapExpiredEmailChangeTokens,
	readEmailChangeToken,
	replaceEmailChangeToken,
} from '../email-change-token'

const NOW = new Date('2026-12-25T12:00:00Z')

const liveRow = {
	id: 'tok-1',
	userId: 'user-1',
	previousEmail: 'old@example.com',
	newEmail: 'new@example.com',
	expiresAt: new Date(NOW.getTime() + 60_000),
	consumedAt: null,
	noticeSentAt: null,
}

beforeEach(() => {
	vi.clearAllMocks()
	__resetEmailChangeReapGateForTests()
})

describe('generateRawToken / hashToken (reused login-token semantics)', () => {
	it('produces a 43-char base64url raw value and a 64-char hex SHA-256 at rest', () => {
		const raw = generateRawToken()
		expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/)
		expect(hashToken(raw)).toMatch(/^[0-9a-f]{64}$/)
		expect(hashToken(raw)).not.toBe(raw)
	})
})

describe('readEmailChangeToken classification', () => {
	it('is unknown for an empty token without querying', async () => {
		expect(await readEmailChangeToken('')).toEqual({ state: 'unknown' })
		expect(dbSelect).not.toHaveBeenCalled()
	})

	it('is unknown when no row matches the hash', async () => {
		selectLimit.mockResolvedValueOnce([])
		expect(await readEmailChangeToken('raw', NOW)).toEqual({ state: 'unknown' })
	})

	it('is live for an unconsumed, unexpired row', async () => {
		selectLimit.mockResolvedValueOnce([liveRow])
		expect(await readEmailChangeToken('raw', NOW)).toEqual({ state: 'live', token: liveRow })
	})

	it('is expired when expiresAt has passed, even if unconsumed', async () => {
		const expired = { ...liveRow, expiresAt: new Date(NOW.getTime() - 1) }
		selectLimit.mockResolvedValueOnce([expired])
		expect(await readEmailChangeToken('raw', NOW)).toEqual({ state: 'expired', token: expired })
	})

	it('is expired (not consumed) when both consumed and expired', async () => {
		const both = {
			...liveRow,
			expiresAt: new Date(NOW.getTime() - 1),
			consumedAt: new Date(NOW.getTime() - 2),
		}
		selectLimit.mockResolvedValueOnce([both])
		expect(await readEmailChangeToken('raw', NOW)).toEqual({ state: 'expired', token: both })
	})

	it('is consumed for a consumed, unexpired row', async () => {
		const consumed = { ...liveRow, consumedAt: new Date(NOW.getTime() - 1000) }
		selectLimit.mockResolvedValueOnce([consumed])
		expect(await readEmailChangeToken('raw', NOW)).toEqual({
			state: 'consumed',
			token: consumed,
		})
	})
})

describe('consumeEmailChangeToken (atomic single-use)', () => {
	const tx = { update: dbUpdate } as never

	it('returns the row when exactly one live row is conditionally updated', async () => {
		updateReturning.mockResolvedValueOnce([liveRow])
		expect(await consumeEmailChangeToken(tx, 'raw', NOW)).toEqual(liveRow)
	})

	it('returns null when no row matched (raced, expired or consumed)', async () => {
		updateReturning.mockResolvedValueOnce([])
		expect(await consumeEmailChangeToken(tx, 'raw', NOW)).toBeNull()
	})

	it('returns null for an empty token without touching the database', async () => {
		expect(await consumeEmailChangeToken(tx, '', NOW)).toBeNull()
		expect(dbUpdate).not.toHaveBeenCalled()
	})
})

describe('replaceEmailChangeToken', () => {
	const tx = { delete: dbDelete, insert: dbInsert } as never

	it('deletes earlier unconsumed tokens, then inserts only the hash with a 15-minute TTL', async () => {
		const raw = await replaceEmailChangeToken(tx, {
			userId: 'user-1',
			previousEmail: 'old@example.com',
			newEmail: 'new@example.com',
			now: NOW,
		})

		expect(dbDelete).toHaveBeenCalledTimes(1)
		expect(deleteWhere).toHaveBeenCalledTimes(1)
		expect(dbInsert).toHaveBeenCalledTimes(1)
		const inserted = insertValues.mock.calls[0]?.[0] as Record<string, unknown> & {
			userId: string
			tokenHash: string
			previousEmail: string
			newEmail: string
			expiresAt: Date
		}
		expect(inserted.userId).toBe('user-1')
		expect(inserted.previousEmail).toBe('old@example.com')
		expect(inserted.newEmail).toBe('new@example.com')
		// Only the hash is stored, so a DB leak cannot be replayed as a change link.
		expect(inserted.tokenHash).toBe(hashToken(raw))
		expect(inserted.tokenHash).not.toBe(raw)
		expect(inserted.expiresAt.getTime()).toBe(NOW.getTime() + EMAIL_CHANGE_TOKEN_TTL_MS)
		expect(EMAIL_CHANGE_TOKEN_TTL_MS).toBe(15 * 60 * 1000)
	})
})

describe('claimEmailChangeNotice', () => {
	const tx = { update: dbUpdate } as never

	it('returns true when the NULL marker was claimed', async () => {
		updateReturning.mockResolvedValueOnce([{ id: 'tok-1' }])
		expect(await claimEmailChangeNotice(tx, 'tok-1', NOW)).toBe(true)
	})

	it('returns false when the marker was already claimed (replay never resends)', async () => {
		updateReturning.mockResolvedValueOnce([])
		expect(await claimEmailChangeNotice(tx, 'tok-1', NOW)).toBe(false)
	})
})

describe('maybeReapExpiredEmailChangeTokens', () => {
	it('runs a bounded SKIP LOCKED delete with an explicit UTC cutoff, at most once per interval', () => {
		maybeReapExpiredEmailChangeTokens(NOW.getTime())
		maybeReapExpiredEmailChangeTokens(NOW.getTime() + 1000)
		expect(dbExecute).toHaveBeenCalledTimes(1)
		const arg = dbExecute.mock.calls[0]?.[0] as unknown as {
			queryChunks?: Array<{ value?: string[] }>
		}
		const sqlText = (arg.queryChunks ?? []).flatMap((c) => c.value ?? []).join('')
		expect(sqlText).toContain('SKIP LOCKED')
		expect(sqlText).toContain('LIMIT')
	})

	it('passes again after the interval', () => {
		maybeReapExpiredEmailChangeTokens(NOW.getTime())
		maybeReapExpiredEmailChangeTokens(NOW.getTime() + 16 * 60 * 1000)
		expect(dbExecute).toHaveBeenCalledTimes(2)
	})
})
