import { useState } from 'react'
import { cn } from '@/lib/cn'

type Status = 'idle' | 'submitting' | 'accepted' | 'error'

export type EmailChangeFormProps = {
	className?: string
}

const GENERIC_ERROR = 'Something went wrong. Please try again.'

export function EmailChangeForm({ className = '' }: EmailChangeFormProps) {
	const [newEmail, setNewEmail] = useState('')
	const [status, setStatus] = useState<Status>('idle')
	const [message, setMessage] = useState('')

	const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
		event.preventDefault()
		if (status === 'submitting') {
			return
		}
		setStatus('submitting')
		setMessage('')

		try {
			const response = await fetch('/api/account/email/request', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ email: newEmail }),
			})
			if (response.status === 400) {
				const body = (await response.json().catch(() => null)) as {
					error?: string
				} | null
				setStatus('error')
				setMessage(body?.error ?? GENERIC_ERROR)
				return
			}
			if (!response.ok) {
				throw new Error('request failed')
			}
			setStatus('accepted')
		} catch {
			setStatus('error')
			setMessage(GENERIC_ERROR)
		}
	}

	return (
		<div className={cn('rounded-md border border-gray-200 p-4 dark:border-gray-700', className)}>
			<h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
				Change email address
			</h3>
			<p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
				We&apos;ll send a confirmation link to the new address. Open it while signed in to this
				account — the link only works in the session that requested it. Your other sessions stay
				signed in.
			</p>
			<form onSubmit={handleSubmit} className="mt-3" aria-busy={status === 'submitting'}>
				{status === 'submitting' && (
					<p role="status" aria-live="polite" className="sr-only">
						Requesting email change…
					</p>
				)}
				<label
					htmlFor="email-change-new-email"
					className="block text-sm font-medium text-gray-700 dark:text-gray-300"
				>
					New email address
				</label>
				<div className="mt-1 flex flex-col gap-2 sm:flex-row">
					<input
						id="email-change-new-email"
						name="email"
						type="email"
						autoComplete="email"
						required
						value={newEmail}
						onChange={(event) => setNewEmail(event.target.value)}
						className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
					/>
					<button
						type="submit"
						disabled={status === 'submitting'}
						className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-wait disabled:opacity-60"
					>
						{status === 'submitting' ? 'Requesting…' : 'Request change'}
					</button>
				</div>
			</form>
			{status === 'accepted' && (
				<p
					role="status"
					aria-live="polite"
					className="mt-3 text-sm font-medium text-green-700 dark:text-green-300"
				>
					Request received. If the address can be used, we&apos;ll send a confirmation email.
				</p>
			)}
			{status === 'error' && message && (
				<p role="alert" className="mt-3 text-sm font-medium text-red-700 dark:text-red-300">
					{message}
				</p>
			)}
		</div>
	)
}
