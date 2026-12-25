import { beforeEach, describe, expect, it, vi } from 'vitest'

const { selectLimit, dbTransaction, patchPaddleCustomerEmail, captureError } = vi.hoisted(() => {
	const selectLimit = vi.fn()
	const dbTransaction = vi.fn()
	return {
		selectLimit,
		dbTransaction,
		patchPaddleCustomerEmail: vi.fn(),
		captureError: vi.fn(),
	}
})

vi.mock('@budget-planner/db/client', () => ({
	db: {
		select: vi.fn(() => ({
			from: vi.fn(() => ({
				where: vi.fn(() => ({ limit: selectLimit })),
			})),
		})),
		transaction: dbTransaction,
	},
}))
vi.mock('@/server/paddle/customer-api', () => ({ patchPaddleCustomerEmail }))
vi.mock('@/server/email/mailer', () => ({
	sendEmailChangeConfirmation: vi.fn(),
	sendEmailChangeNotice: vi.fn(),
}))
vi.mock('@/lib/error-tracking', () => ({ captureError }))
vi.mock('@/lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { verifyEmailChange } from '../email-change'

const NOW = Date.now()

const liveTokenRow = {
	id: 'tok-1',
	userId: 'user-1',
	previousEmail: 'old@example.com',
	newEmail: 'new@example.com',
	expiresAt: new Date(NOW + 600_000),
	consumedAt: null,
	noticeSentAt: null,
}

const userRow = {
	id: 'user-1',
	email: 'old@example.com',
	paddleId: 'ctm_1',
	isDeleted: false,
}

beforeEach(() => {
	vi.clearAllMocks()
	// Advisory reads, in order: token, user, collision.
	selectLimit
		.mockResolvedValueOnce([liveTokenRow])
		.mockResolvedValueOnce([userRow])
		.mockResolvedValueOnce([])
	patchPaddleCustomerEmail.mockResolvedValue({
		ok: true,
		email: 'new@example.com',
		updatedAt: NOW - 60_000,
	})
})

describe('verifyEmailChange — unique violation in the final transaction', () => {
	it('maps a 23505 to a collision refusal with a reconciliation capture — never a 500', async () => {
		const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
			code: '23505',
		})
		dbTransaction.mockRejectedValueOnce(pgError)

		const result = await verifyEmailChange({ rawToken: 'raw-token', sessionUserId: 'user-1' })

		expect(result).toEqual({ outcome: 'refused', reason: 'collision' })
		expect(captureError).toHaveBeenCalledWith(pgError, {
			scope: 'email-change-reconciliation',
			classification: 'unique-violation',
		})
	})
	it('maps a non-23505 transaction failure to refused/error with the verify scope', async () => {
		const boom = new Error('connection reset')
		dbTransaction.mockRejectedValueOnce(boom)

		const result = await verifyEmailChange({ rawToken: 'raw-token', sessionUserId: 'user-1' })

		expect(result).toEqual({ outcome: 'refused', reason: 'error' })
		expect(captureError).toHaveBeenCalledWith(boom, { scope: 'email-change-verify' })
	})
})
