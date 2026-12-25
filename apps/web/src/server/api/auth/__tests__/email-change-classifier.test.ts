import { describe, expect, it } from 'vitest'
import { classifyEmailChange } from '../email-change'
import type { EmailChangeTokenRead, EmailChangeTokenRow } from '../email-change-token'

const NOW = new Date('2026-12-25T12:00:00Z')

const tokenRow: EmailChangeTokenRow = {
	id: 'tok-1',
	userId: 'user-1',
	previousEmail: 'old@example.com',
	newEmail: 'new@example.com',
	expiresAt: new Date(NOW.getTime() + 60_000),
	consumedAt: null,
	noticeSentAt: null,
}

const user = {
	id: 'user-1',
	email: 'old@example.com',
	paddleId: 'ctm_1',
	isDeleted: false,
}

const read = (
	state: 'unknown' | 'live' | 'expired' | 'consumed',
	overrides: Partial<EmailChangeTokenRow> = {}
): EmailChangeTokenRead =>
	state === 'unknown' ? { state } : { state, token: { ...tokenRow, ...overrides } }

type Row = {
	name: string
	token: EmailChangeTokenRead
	user: typeof user | null
	expectedPaddleId?: string
	collisionUserId?: string | null
	expected: unknown
}

const consumedAt = new Date(NOW.getTime() - 1000)

const MATRIX: Row[] = [
	{ name: 'unknown token', token: read('unknown'), user, expected: { outcome: 'invalid' } },
	{ name: 'expired unconsumed', token: read('expired'), user, expected: { outcome: 'invalid' } },
	{
		name: 'expired consumed',
		token: read('expired', { consumedAt }),
		user,
		expected: { outcome: 'invalid' },
	},
	{ name: 'user missing', token: read('live'), user: null, expected: { outcome: 'invalid' } },
	{
		name: 'user soft-deleted',
		token: read('live'),
		user: { ...user, isDeleted: true },
		expected: { outcome: 'invalid' },
	},
	{
		name: 'consumed + current=newEmail → idempotent success (any collision)',
		token: read('consumed', { consumedAt }),
		user: { ...user, email: 'new@example.com' },
		collisionUserId: 'someone-else',
		expected: { outcome: 'idempotent-success' },
	},
	{
		name: 'consumed + current=newEmail + paddleId changed → still idempotent (no writes)',
		token: read('consumed', { consumedAt }),
		user: { ...user, email: 'new@example.com', paddleId: 'ctm_2' },
		expectedPaddleId: 'ctm_1',
		expected: { outcome: 'idempotent-success' },
	},
	{
		name: 'consumed + divergent email → refused',
		token: read('consumed', { consumedAt }),
		user: { ...user, email: 'other@example.com' },
		expected: { outcome: 'refused', reason: 'consumed-divergent' },
	},
	{
		name: 'live + current=newEmail + paddleId match → already-applied',
		token: read('live'),
		user: { ...user, email: 'NEW@example.com' },
		expected: { outcome: 'already-applied' },
	},
	{
		name: 'live + current=newEmail + paddleId changed → refused',
		token: read('live'),
		user: { ...user, email: 'new@example.com', paddleId: 'ctm_2' },
		expectedPaddleId: 'ctm_1',
		expected: { outcome: 'refused', reason: 'paddle-id-changed' },
	},
	{
		name: 'live + current=newEmail + bystander collision → refused',
		token: read('live'),
		user: { ...user, email: 'new@example.com' },
		collisionUserId: 'user-2',
		expected: { outcome: 'refused', reason: 'collision' },
	},
	{
		name: 'live + current=previousEmail + no collision → proceed',
		token: read('live'),
		user,
		expected: { outcome: 'proceed' },
	},
	{
		name: 'live + current=previousEmail (legacy mixed case) → proceed',
		token: read('live'),
		user: { ...user, email: 'OLD@example.com' },
		expected: { outcome: 'proceed' },
	},
	{
		name: 'live + current=previousEmail + advisory collision → refused before PATCH',
		token: read('live'),
		user,
		collisionUserId: 'user-2',
		expected: { outcome: 'refused', reason: 'collision' },
	},
	{
		name: 'live + current=previousEmail + locked paddleId changed → refused',
		token: read('live'),
		user: { ...user, paddleId: 'ctm_2' },
		expectedPaddleId: 'ctm_1',
		expected: { outcome: 'refused', reason: 'paddle-id-changed' },
	},
	{
		name: 'live + current neither previous nor new → superseded',
		token: read('live'),
		user: { ...user, email: 'third@example.com' },
		expected: { outcome: 'refused', reason: 'superseded' },
	},
]

describe('classifyEmailChange — required outcome matrix', () => {
	it.each(MATRIX.map((row) => [row.name, row] as const))('%s', (_name, row) => {
		expect(
			classifyEmailChange({
				token: row.token,
				user: row.user,
				expectedPaddleId: row.expectedPaddleId ?? row.user?.paddleId ?? '',
				collisionUserId: row.collisionUserId ?? null,
			})
		).toEqual(row.expected)
	})
})
