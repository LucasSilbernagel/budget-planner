/** Pins the source shape only; the real proof is the bundle check on dist/. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const MAILER = join(__dirname, '..', 'mailer.ts')
const source = (): string => readFileSync(MAILER, 'utf8')

const ENV_KEY = 'E2E_MAIL_OUTBOX'
const GATE = `import.meta.env.DEV && process.env['${ENV_KEY}']`

function outboxConditions(): string[] {
	const conditions = [...source().matchAll(/if \(([^)]*\)?[^{]*?)\) \{/g)].map((m) =>
		(m[1] ?? '').trim()
	)
	return conditions.filter((c) => c.includes(ENV_KEY))
}

describe('dev-only outbox seam (magic-link + email-change confirmation)', () => {
	it('gates every outbox branch on NOTHING but the DEV build flag, evaluated first', () => {
		// The whole condition, exactly: `true || import.meta.env.DEV && …` contains
		// the gate verbatim and would pass a substring check.
		const gates = outboxConditions()
		expect(gates.length).toBeGreaterThan(0)
		for (const gate of gates) {
			expect(gate).toBe(GATE)
		}
	})

	it('reads the variable only inside those branches (the gate and the write)', () => {
		const reads = source().split(`process.env['${ENV_KEY}']`).length - 1
		expect(reads).toBe(outboxConditions().length * 2)
	})

	it('imports the file system only inside the gated branches', () => {
		const text = source()
		// A static import survives a production build even when its only caller
		// is deleted; the dynamic ones inside the branches go with them.
		expect(text).not.toMatch(/^import .*['"](node:)?fs(\/promises)?['"]/m)
		const imports = text.split("import('node:fs/promises')").length - 1
		expect(imports).toBe(outboxConditions().length)
		for (const gate of outboxConditions()) {
			const gateAt = text.indexOf(`if (${gate}) {`)
			const fsImport = text.indexOf("import('node:fs/promises')", gateAt)
			const branchEnd = text.indexOf('return undefined', gateAt)
			expect(gateAt).toBeGreaterThan(0)
			expect(fsImport).toBeGreaterThan(gateAt)
			expect(fsImport).toBeLessThan(branchEnd)
		}
	})

	it('never widens the gate to a runtime environment check', () => {
		// The outbox must not rely on the surrounding runtime NODE_ENV check.
		expect(source()).not.toMatch(/import\.meta\.env\.MODE/)
	})
})
