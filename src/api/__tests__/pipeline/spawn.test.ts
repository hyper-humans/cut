import { describe, expect, test } from 'bun:test'

import { createProgressParser, runSpawn, SpawnTimeoutError, stageError } from '@api/pipeline/spawn'

// ── runSpawn — contract spec effort §10 ─────────────────────────────────────

describe('runSpawn — exit code + tails', () => {
	test('exit != 0 → trả exitCode + tails đủ hai stream', async () => {
		const res = await runSpawn('sh', ['-c', 'echo out-line; echo err-line >&2; exit 3'])
		expect(res.exitCode).toBe(3)
		expect(res.signal).toBeNull()
		expect(res.stdoutTail).toEqual(['out-line'])
		expect(res.stderrTail).toEqual(['err-line'])
	})

	test('exit 0 → exitCode 0', async () => {
		const res = await runSpawn('sh', ['-c', 'true'])
		expect(res.exitCode).toBe(0)
	})

	test('stderrTail giữ đúng 20 dòng cuối (cũ bị drop)', async () => {
		const res = await runSpawn('sh', [
			'-c',
			'i=1; while [ $i -le 25 ]; do echo "line-$i" >&2; i=$((i+1)); done'
		])
		expect(res.stderrTail).toHaveLength(20)
		expect(res.stderrTail[0]).toBe('line-6')
		expect(res.stderrTail[19]).toBe('line-25')
	})

	test('stdoutTail cũng cap 20 dòng cuối', async () => {
		const res = await runSpawn('sh', [
			'-c',
			'i=1; while [ $i -le 22 ]; do echo "s-$i"; i=$((i+1)); done'
		])
		expect(res.stdoutTail).toHaveLength(20)
		expect(res.stdoutTail[0]).toBe('s-3')
		expect(res.stdoutTail[19]).toBe('s-22')
	})
})

describe('runSpawn — per-line callbacks', () => {
	test('mỗi dòng stdout/stderr → callback (CRLF cũng tách được)', async () => {
		const out: string[] = []
		const err: string[] = []
		await runSpawn('sh', ['-c', 'printf "a\\nb\\r\\n"; printf "e1\\r\\ne2\\n" >&2'], {
			onStdoutLine: (l) => out.push(l),
			onStderrLine: (l) => err.push(l)
		})
		expect(out).toEqual(['a', 'b'])
		expect(err).toEqual(['e1', 'e2'])
	})
})

describe('runSpawn — timeout', () => {
	test('timeout → SIGTERM giết process → throw SpawnTimeoutError kèm stderrTail', async () => {
		let error: SpawnTimeoutError | null = null
		try {
			await runSpawn('sh', ['-c', 'echo started >&2; sleep 30'], { timeoutMs: 300 })
		} catch (e) {
			error = e as SpawnTimeoutError
		}
		expect(error).toBeInstanceOf(SpawnTimeoutError)
		expect(error?.message).toContain('timeout')
		expect(error?.stderrTail).toContain('started')
	})

	test('process ignore SIGTERM → escalate SIGKILL sau killGrace', async () => {
		let error: SpawnTimeoutError | null = null
		const started = Date.now()
		try {
			await runSpawn('sh', ['-c', 'trap "" TERM; echo stubborn >&2; sleep 30'], {
				timeoutMs: 300,
				killGraceMs: 300
			})
		} catch (e) {
			error = e as SpawnTimeoutError
		}
		expect(error).toBeInstanceOf(SpawnTimeoutError)
		expect(error?.stderrTail).toContain('stubborn')
		// 300ms timeout + 300ms grace — throw chờ process chết thật
		expect(Date.now() - started).toBeGreaterThan(550)
		expect(Date.now() - started).toBeLessThan(5000)
	})
})

describe('runSpawn — onSpawn + cwd', () => {
	test('onSpawn nhận pid hợp lệ; cwd áp dụng', async () => {
		let pid: number | null = null
		const res = await runSpawn('pwd', [], { cwd: '/tmp', onSpawn: (p) => (pid = p) })
		expect(pid).toBeGreaterThan(1)
		// macOS /tmp symlink → /private/tmp — chỉ cần đuôi 'tmp'
		expect(res.stdoutTail[0].endsWith('tmp')).toBe(true)
	})
})

describe('runSpawn — captureStderr extension (loudnorm JSON cần stderr full)', () => {
	test('mặc định KHÔNG có stderrFull (contract tails không đổi)', async () => {
		const res = await runSpawn('sh', ['-c', 'echo e1 >&2'])
		expect(res.stderrFull).toBeUndefined()
	})

	test('captureStderr: true → stderrFull ghép nguyên stderr theo dòng', async () => {
		const res = await runSpawn('sh', ['-c', 'echo e1 >&2; echo e2 >&2; echo out'], { captureStderr: true })
		expect(res.stderrFull).toBe('e1\ne2\n')
		expect(res.stderrTail).toEqual(['e1', 'e2']) // tail vẫn hoạt động song song
	})
})

// ── createProgressParser — parse khối out_time_ms + progress=end (§10) ──────

describe('createProgressParser', () => {
	test('out_time_ms (micro giây) / duration → % 0–100 integer', () => {
		const emitted: number[] = []
		const p = createProgressParser(10, (pct) => emitted.push(pct))
		p.line('out_time_ms=0')
		p.line('frame=1')
		p.line('out_time_ms=2500000')
		p.line('out_time_us=5000000')
		p.line('out_time_ms=N/A')
		expect(emitted).toEqual([0, 25, 50])
	})

	test('vượt duration → clamp 100; progress=end không emit lặp 100 (dedupe)', () => {
		const emitted: number[] = []
		const p = createProgressParser(10, (pct) => emitted.push(pct))
		p.line('out_time_ms=20000000')
		p.line('progress=continue')
		p.line('progress=end')
		expect(emitted).toEqual([100])
	})

	test('cùng % không emit lại (dedupe consecutive)', () => {
		const emitted: number[] = []
		const p = createProgressParser(100, (pct) => emitted.push(pct))
		p.line('out_time_ms=1000000')
		p.line('out_time_ms=1400000')
		p.line('out_time_ms=1500000')
		expect(emitted).toEqual([1, 2]) // 1, 1, 2 — 1% không lặp
	})

	test('out_time âm/garbage → bỏ qua không crash', () => {
		const emitted: number[] = []
		const p = createProgressParser(10, (pct) => emitted.push(pct))
		p.line('out_time_ms=-9223372036854775808')
		p.line('out_time_ms=abc')
		expect(emitted).toEqual([])
	})
})

// ── Integration thật: ffmpeg -progress pipe:1 qua runSpawn ──────────────────

describe('runSpawn — ffmpeg -progress pipe:1 (integration)', () => {
	test('progress chảy 0→100 qua onProgress với duration khớp', async () => {
		const emitted: number[] = []
		const res = await runSpawn(
			'ffmpeg',
			[
				'-hide_banner',
				'-nostats',
				'-f',
				'lavfi',
				'-i',
				'testsrc=duration=2:size=64x64:rate=10',
				'-c:v',
				'libx264',
				'-progress',
				'pipe:1',
				'-f',
				'null',
				'-'
			],
			{ onProgress: (pct) => emitted.push(pct), progressDurationSeconds: 2 }
		)
		expect(res.exitCode).toBe(0)
		expect(emitted.length).toBeGreaterThan(0)
		expect(emitted[0]).toBeGreaterThanOrEqual(0)
		expect(emitted[emitted.length - 1]).toBe(100)
		// tăng đơn điệu, integer
		for (let i = 1; i < emitted.length; i++) {
			expect(emitted[i]).toBeGreaterThanOrEqual(emitted[i - 1])
			expect(Number.isInteger(emitted[i])).toBe(true)
		}
	})
})

// ── stageError + ensureExit — error contract cho error file ─────────────────

describe('stageError / ensureExit', () => {
	test('stageError gắn .phase + .detail vào Error', () => {
		const e = stageError('extract', 'ffmpeg fail', { exitCode: 1, stderrTail: ['x'] })
		expect(e).toBeInstanceOf(Error)
		expect((e as Error & { phase?: string }).phase).toBe('extract')
		expect((e as Error & { detail?: unknown }).detail).toEqual({ exitCode: 1, stderrTail: ['x'] })
	})
})
