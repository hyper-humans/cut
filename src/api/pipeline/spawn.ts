// Spawn wrapper chung (spec effort §10): binary + args ARRAY (không ghép shell
// string), env inherit (Bun.spawn mặc định), stdout/stderr per line → callback
// (stage adapter publish thành event `log`), timeout SIGTERM → 5 s → SIGKILL,
// trả {exitCode, signal, stdoutTail, stderrTail} — tail 20 dòng cuối cho error
// file `detail`. Mode `-progress pipe:1`: parse khối `out_time_ms` + `progress=end`
// → callback % 0–100 (out_time_ms là MICRO giây dù tên — đã verify ffmpeg 9.1);
// adapter tự cung duration để nhân (spec §10).
//
// Pure module — không db, không Elysia, không import engine (type-only).

const TAIL_LINES = 20
const DEFAULT_KILL_GRACE_MS = 5000 // SIGTERM → 5 s → SIGKILL (spec §10)

// ── Types ───────────────────────────────────────────────────────────────────

export interface SpawnResult {
	exitCode: number | null
	signal: string | null
	stdoutTail: string[]
	stderrTail: string[]
	// Chỉ khi captureStdout: true (ffprobe JSON cần stdout full — tail 20 dòng
	// không đủ; contract §10 trả tails, extension này không đổi semantics)
	stdoutFull?: string
	// Chỉ khi captureStderr: true (loudnorm print_format=json in khối JSON giữa
	// stderr — tail 20 dòng có thể cắt đầu khối; cùng lý extension captureStdout)
	stderrFull?: string
}

export interface SpawnOptions {
	timeoutMs?: number
	cwd?: string
	// Mặc định 5000 (spec) — test seam rút ngắn để không đợi thật 5 s
	killGraceMs?: number
	// pid process vừa spawn — stage adapter gọi ctx.setPid(pid) (sweep spec §8)
	onSpawn?: (pid: number) => void
	onStdoutLine?: (line: string) => void
	onStderrLine?: (line: string) => void
	// `-progress pipe:1` mode: caller tự thêm arg `-progress pipe:1` vào args;
	// wrapper parse stdout → onProgress(percent 0–100 integer)
	onProgress?: (percent: number) => void
	progressDurationSeconds?: number
	// Ghép nguyên stdout (dùng cho ffprobe -print_format json)
	captureStdout?: boolean
	// Ghép nguyên stderr (dùng cho loudnorm print_format=json — mux_dub measure)
	captureStderr?: boolean
}

// Error contract của stage executor (engine.ts StagePhaseError): throw Error có
// `.phase` → engine ghi đúng phase vào errors/<stageId>.json; `.detail` → field
// `detail` free-form của error file (stderrTail, exitCode, measured values…).
export type StageToolError = Error & { phase?: string; detail?: unknown }

export class SpawnTimeoutError extends Error {
	stderrTail: string[]
	stdoutTail: string[]
	timeoutMs: number

	constructor(message: string, opts: { timeoutMs: number; stdoutTail: string[]; stderrTail: string[] }) {
		super(message)
		this.name = 'SpawnTimeoutError'
		this.timeoutMs = opts.timeoutMs
		this.stdoutTail = opts.stdoutTail
		this.stderrTail = opts.stderrTail
	}
}

// ── killByPid — kill process theo pid: SIGTERM → grace → SIGKILL ────────────
// Dùng chung 2 nơi: startup sweep (orphan kill khi restart — sweep.ts) và Stop
// (kill process con đang chạy qua pid lưu stage_states — pipeline-run-controls
// 01). Cùng semantics timeout kill của runSpawn ở trên.

const TERMINATE_GRACE_MS = 5000
const POLL_INTERVAL_MS = 100

export async function killByPid(pid: number, opts: { graceMs?: number } = {}): Promise<void> {
	try {
		process.kill(pid, 0) // signal 0 = probe tồn tại
	} catch {
		return // ESRCH — đã chết, không còn gì để kill
	}
	try {
		process.kill(pid, 'SIGTERM')
	} catch {
		return // không kill được (quyền) — bỏ qua, caller vẫn finalize theo flag
	}
	const deadline = Date.now() + (opts.graceMs ?? TERMINATE_GRACE_MS)
	while (Date.now() < deadline) {
		await Bun.sleep(POLL_INTERVAL_MS)
		try {
			process.kill(pid, 0)
		} catch {
			return // đã thoát sau SIGTERM
		}
	}
	try {
		process.kill(pid, 'SIGKILL')
	} catch {
		// đã chết giữa chừng — bỏ qua
	}
}

// ── stageError / ensureExit — helpers stage executor dùng chung ──────────────

export function stageError(phase: string, message: string, detail?: unknown): StageToolError {
	return Object.assign(new Error(message), { phase, detail }) as StageToolError
}

// Spawn xong mà exit != 0 → throw stage error phase tương ứng, stderrTail vào
// detail (ticket 02: "fail → Error kèm stderrTail cho error file detail")
export function ensureExit(phase: string, tool: string, res: SpawnResult, extraDetail?: Record<string, unknown>): void {
	if (res.exitCode === 0) return
	throw stageError(
		phase,
		`${tool} thoát mã ${res.exitCode}${res.signal ? ` (signal ${res.signal})` : ''}`,
		{ tool, exitCode: res.exitCode, signal: res.signal, stderrTail: res.stderrTail, ...extraDetail }
	)
}

// ── runFfmpeg — invocation ffmpeg dùng chung ────────────────────────────────
// Prefix ['-hide_banner','-nostdin','-nostats'] áp cho MỌI ffmpeg: banner/stats
// tắt (stats \r spam log events), stdin ignore. `args` là args ffmpeg thuần
// (đầu '-y', '-i'…, KHÔNG gồm prefix). ffprobe dùng runToolSpawn riêng (quiet
// flag khác: '-v error' — demux.ts probeMediaJson).
export async function runFfmpeg(args: string[], phase: string, label: string, opts: SpawnOptions = {}): Promise<SpawnResult> {
	return runToolSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', ...args], phase, label, opts)
}

// runSpawn + map SpawnTimeoutError → stage error có phase (stderrTail vào detail)
export async function runToolSpawn(
	bin: string,
	args: string[],
	phase: string,
	tool: string,
	opts: SpawnOptions = {}
): Promise<SpawnResult> {
	try {
		return await runSpawn(bin, args, opts)
	} catch (error) {
		if (error instanceof SpawnTimeoutError) {
			throw stageError(phase, `${tool} vượt timeout ${error.timeoutMs}ms (SIGTERM→SIGKILL)`, {
				tool,
				timeoutMs: error.timeoutMs,
				stderrTail: error.stderrTail
			})
		}
		throw error
	}
}

// ── -progress parser (pure — test riêng không cần process) ──────────────────
// ffmpeg -progress pipe:1 in khối key=value trên stdout, kết thúc `progress=end`.
// `out_time_ms` là MICRO giây (quirk ffmpeg giữ cho tương thích; `out_time_us`
// cùng giá trị — prefer us khi có). % = out_time / duration, clamp 0–100.

export function createProgressParser(
	durationSeconds: number,
	emit: (percent: number) => void
): { line: (line: string) => void } {
	let lastPct = -1
	const emitOnce = (pct: number) => {
		if (pct !== lastPct) {
			lastPct = pct
			emit(pct)
		}
	}
	return {
		line(line: string) {
			const match = line.match(/^out_time_us=(-?\d+)/) ?? line.match(/^out_time_ms=(-?\d+)/)
			if (match && durationSeconds > 0) {
				const seconds = Number(match[1]) / 1e6
				if (!Number.isFinite(seconds) || seconds < 0) return // N/A hoặc âm đầu encode
				const pct = Math.max(0, Math.min(100, Math.round((seconds / durationSeconds) * 100)))
				emitOnce(pct)
				return
			}
			if (line.trim() === 'progress=end') emitOnce(100)
		}
	}
}

// ── Line splitter — tách stream thành dòng theo \n, \r\n và \r (tqdm/ffmpeg ──
// stats dùng \r). Trả về lines đã emit (caller tự giữ tail).

async function forEachLine(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	onLine: (line: string) => void
): Promise<string[]> {
	const lines: string[] = []
	const decoder = new TextDecoder()
	let buffer = ''
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		buffer += decoder.decode(value, { stream: true })
		// Chuẩn hoá CRLF rồi tách theo \n / \r đơn lẻ
		const parts = buffer.split(/\r\n|\r|\n/)
		buffer = parts.pop() ?? '' // phần cuối chưa kết thúc dòng
		for (const line of parts) {
			lines.push(line)
			onLine(line)
		}
	}
	buffer += decoder.decode() // flush decoder
	if (buffer.length > 0) {
		lines.push(buffer)
		onLine(buffer)
	}
	return lines
}

function tailOf(lines: string[]): string[] {
	return lines.slice(-TAIL_LINES)
}

// ── runSpawn ────────────────────────────────────────────────────────────────

export async function runSpawn(bin: string, args: string[], opts: SpawnOptions = {}): Promise<SpawnResult> {
	const proc = Bun.spawn([bin, ...args], {
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: 'ignore',
		cwd: opts.cwd,
		// env inherit (spec §10). Truyền process.env THẬN TRỌNG: Bun.spawn KHÔNG
		// tự đọc runtime process.env cho binary lookup nếu không truyền env —
		// truyền reference làm PATH lookup dùng giá trị PATH hiện thời.
		env: process.env
	})
	opts.onSpawn?.(proc.pid)

	let exited = false
	const exitedPromise = proc.exited.then((code) => {
		exited = true
		return code
	})

	let timedOut = false
	let mainTimer: ReturnType<typeof setTimeout> | undefined
	let graceTimer: ReturnType<typeof setTimeout> | undefined
	if (opts.timeoutMs !== undefined) {
		mainTimer = setTimeout(() => {
			timedOut = true
			proc.kill('SIGTERM')
			graceTimer = setTimeout(() => {
				if (!exited) proc.kill('SIGKILL')
			}, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
		}, opts.timeoutMs)
	}

	// Parser progress dùng chung cho stdout (nếu bật mode -progress)
	const progress = opts.onProgress
		? createProgressParser(opts.progressDurationSeconds ?? 0, opts.onProgress)
		: null

	let stdoutLines: string[] = []
	let stderrLines: string[] = []
	let stdoutFull = ''
	let stderrFull = ''
	const stdoutReader = proc.stdout.getReader()
	const stderrReader = proc.stderr.getReader()
	const collect = Promise.all([
		forEachLine(stdoutReader, (line) => {
			if (opts.captureStdout) stdoutFull += `${line}\n`
			progress?.line(line)
			opts.onStdoutLine?.(line)
		}).then((lines) => {
			stdoutLines = lines
		}),
		forEachLine(stderrReader, (line) => {
			if (opts.captureStderr) stderrFull += `${line}\n`
			opts.onStderrLine?.(line)
		}).then((lines) => {
			stderrLines = lines
		})
	])

	try {
		// Process chết trước khi pipe EOF (con orphan kế thừa fd — VD `sh -c
		// 'sleep 30'` ăn SIGTERM, sleep mồ côi giữ pipe) → cancel qua READER
		// (stream bị lock — cancel qua reader mới hợp lệ) để pending read resolve
		// done:true, không treo vô hạn.
		await Promise.race([exitedPromise, collect])
		if (exited) {
			stdoutReader.cancel().catch(() => {})
			stderrReader.cancel().catch(() => {})
		}
		await collect
		const exitCode = await exitedPromise
		if (timedOut) {
			throw new SpawnTimeoutError(`${bin} vượt timeout ${opts.timeoutMs}ms (SIGTERM→SIGKILL)`, {
				timeoutMs: opts.timeoutMs ?? 0,
				stdoutTail: tailOf(stdoutLines),
				stderrTail: tailOf(stderrLines)
			})
		}
		return {
			exitCode,
			signal: proc.signalCode === null ? null : String(proc.signalCode),
			stdoutTail: tailOf(stdoutLines),
			stderrTail: tailOf(stderrLines),
			...(opts.captureStdout ? { stdoutFull } : {}),
			...(opts.captureStderr ? { stderrFull } : {})
		}
	} finally {
		clearTimeout(mainTimer)
		clearTimeout(graceTimer)
	}
}
