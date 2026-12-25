import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EmailChangeForm } from '../email-change-form'

const originalFetch = global.fetch

beforeEach(() => {
	global.fetch = vi.fn()
})

afterEach(() => {
	global.fetch = originalFetch
})

describe('EmailChangeForm', () => {
	it('renders a labelled email input and explains the flow', () => {
		render(<EmailChangeForm />)
		expect(screen.getByLabelText('New email address')).toBeDefined()
		expect(screen.getByText(/confirmation link to the new address/i)).toBeDefined()
		expect(screen.getByText(/only works in the session that requested it/i)).toBeDefined()
		expect(screen.getByText(/other sessions stay signed in/i)).toBeDefined()
	})

	it('POSTs the new address and announces the no-delivery-guarantee accepted copy', async () => {
		vi.mocked(global.fetch).mockResolvedValue(
			new Response(JSON.stringify({ success: true }), { status: 200 })
		)
		render(<EmailChangeForm />)

		await userEvent.type(screen.getByLabelText('New email address'), 'new@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))

		await waitFor(() => {
			expect(screen.getByRole('status').textContent).toBe(
				"Request received. If the address can be used, we'll send a confirmation email."
			)
		})
		expect(global.fetch).toHaveBeenCalledWith(
			'/api/account/email/request',
			expect.objectContaining({
				method: 'POST',
				body: JSON.stringify({ email: 'new@example.com' }),
			})
		)
	})

	it('announces a 400 error with the server message', async () => {
		vi.mocked(global.fetch).mockResolvedValue(
			new Response(JSON.stringify({ success: false, error: 'New email must be different' }), {
				status: 400,
			})
		)
		render(<EmailChangeForm />)

		await userEvent.type(screen.getByLabelText('New email address'), 'old@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))

		await waitFor(() => {
			expect(screen.getByRole('alert').textContent).toBe('New email must be different')
		})
	})

	it('announces a generic error when the request fails', async () => {
		vi.mocked(global.fetch).mockRejectedValue(new Error('network'))
		render(<EmailChangeForm />)

		await userEvent.type(screen.getByLabelText('New email address'), 'new@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))

		await waitFor(() => {
			expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Please try again.')
		})
	})

	it('shows the generic error on a non-OK, non-400 response (e.g. 429)', async () => {
		vi.mocked(global.fetch).mockResolvedValue(
			new Response(
				JSON.stringify({ success: false, error: 'Too many requests. Please try again later.' }),
				{
					status: 429,
				}
			)
		)
		render(<EmailChangeForm />)

		await userEvent.type(screen.getByLabelText('New email address'), 'new@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))

		await waitFor(() => {
			expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Please try again.')
		})
		expect(screen.queryByRole('status')).toBeNull()
	})

	it('announces the pending state while the request is in flight', async () => {
		let release!: (value: Response) => void
		vi.mocked(global.fetch).mockReturnValue(
			new Promise<Response>((resolve) => {
				release = resolve
			})
		)
		render(<EmailChangeForm />)

		await userEvent.type(screen.getByLabelText('New email address'), 'new@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))

		await waitFor(() => {
			expect(screen.getByRole('status').textContent).toBe('Requesting email change…')
		})
		expect(screen.getByRole('button', { name: 'Requesting…' })).toBeDisabled()
		release(new Response(JSON.stringify({ success: true }), { status: 200 }))
		await waitFor(() => {
			expect(screen.getByRole('status').textContent).toContain('Request received')
		})
	})

	it('never guarantees delivery in any state copy', async () => {
		vi.mocked(global.fetch).mockResolvedValue(
			new Response(JSON.stringify({ success: true }), { status: 200 })
		)
		render(<EmailChangeForm />)
		await userEvent.type(screen.getByLabelText('New email address'), 'new@example.com')
		await userEvent.click(screen.getByRole('button', { name: 'Request change' }))
		await waitFor(() => expect(screen.getByRole('status')).toBeDefined())
		expect(document.body.textContent).not.toMatch(/will send|guaranteed|delivered/i)
	})
})
