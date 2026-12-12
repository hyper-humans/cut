import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import { backgroundWavPath, originalWavPath, vocalWavPath } from '@api/pipeline/artifacts'
import type { StageContext } from '@api/pipeline/engine'
import type { GlobalConfig } from '@api/config/global-config'
import { normalizeStem, resolveDevice, separateStage, SEGMENT_SECONDS } from '@api/pipeline/stages/separate'

// ── resolveDevice — auto-detect cuda → mps → cpu, config = escape hatch ─────

describe('resolveDevice', () => {
	const mk = (platform: string, hasCuda: boolean) => ({
		platform,
		hasCuda: async () => hasCuda
	})

	test('config force giá trị cụ thể → dùng nguyên, không detect', async () => {
		expect(await resolveDevice('cuda', mk('darwin', false))).toBe('cuda')
		expect(await resolveDevice('mps', mk('linux', false))).toBe('mps')
		expect(await resolveDevice('cpu', mk('darwin', true))).toBe('cpu')
	})

	test('auto + có nvidia-smi exit 0 → cuda (ưu tiên cao nhất)', async () => {
		expect(await resolveDevice('auto', mk('linux', true))).toBe('cuda')
		expect(await resolveDevice('auto', mk('darwin', true))).toBe('cuda')
	})

	test('auto + không cuda + darwin → mps', async () => {
		expect(await resolveDevice('auto', mk('darwin', false))).toBe('mps')
	})

	test('auto + không cuda + linux/win → cpu', async () => {
		expect(await resolveDevice('auto', mk('linux', false))).toBe('cpu')
		expect(await resolveDevice('auto', mk('win32', false))).toBe('cpu')
	})

	test('config lạ → coi như auto (default)', async () => {
		expect(await resolveDevice('robot', mk('darwin', false))).toBe('mps')
	})
})

// ── normalizeStem — ffmpeg chuẩn hoá 44.1 kHz stereo s16le, idempotent ──────

describe('normalizeStem (ffmpeg thật)', () => {
	let tempDir: string

	beforeEach(async () => {
		tempDir = await mkdtemp(path.join('/tmp', 'hypercut-sep-norm-'))
	})

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true })
	})

	async function genFloatMono22050(name: string): Promise<string> {
		const p = path.join(tempDir, name)
		const proc = Bun.spawn(
			['ffmpeg', '-hide_banner', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050:duration=0.5', '-ac', '1', '-c:a', 'pcm_f32le', p],
			{ stdout: 'ignore', stderr: 'pipe', stdin: 'ignore' }
		)
		const exit = await proc.exited
		if (exit !== 0) throw new Error(`fixture gen fail: ${await new Response(proc.stderr).text()}`)
		return p
	}

	async function probeWav(p: string): Promise<{ codec: string; sampleRate: string; channels: number }> {
		const proc = Bun.spawn(
			['ffprobe', '-v', 'error', '-show_streams', '-print_format', 'json', '-select_streams', 'a:0', p],
			{ stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' }
		)
		const json = JSON.parse(await new Response(proc.stdout).text()) as {
			streams: Array<{ codec_name: string; sample_rate: string; channels: number }>
		}
		await proc.exited
		const s = json.streams[0]
		return { codec: s.codec_name, sampleRate: s.sample_rate, channels: s.channels }
	}

	test('float mono 22050 → 44100 stereo pcm_s16le', async () => {
		const src = await genFloatMono22050('float.wav')
		const dst = path.join(tempDir, 'normalized.wav')
		await normalizeStem(src, dst, {})
		const fmt = await probeWav(dst)
		expect(fmt).toEqual({ codec: 'pcm_s16le', sampleRate: '44100', channels: 2 })
	})

	test('idempotent — normalize output lần nữa vẫn đúng chuẩn', async () => {
		const src = await genFloatMono22050('float.wav')
		const once = path.join(tempDir, 'once.wav')
		const twice = path.join(tempDir, 'twice.wav')
		await normalizeStem(src, once, {})
		await normalizeStem(once, twice, {})
		const fmt = await probeWav(twice)
		expect(fmt).toEqual({ codec: 'pcm_s16le', sampleRate: '44100', channels: 2 })
	})
})

// ── Executor — fake `uvx` trên PATH (không cần demucs thật) ──────────────────

const PROJECT_ID = 'proj-00000000-0000-4000-8000-000000000000'

let tempDir: string
let projectDir: string
let fakeBinDir: string
let originalPathEnv: string | undefined
let fixtureWav: string

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG_STUB: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: 'test-voice'
}

interface CtxRecorder {
	ctx: StageContext
	phases: string[]
	logs: string[]
	progress: number[]
	pids: Array<number | null>
}

function makeCtx(device?: string): CtxRecorder {
	const phases: string[] = []
	const logs: string[] = []
	const progress: number[] = []
	const pids: Array<number | null> = []
	const global: GlobalConfig = structuredClone(DEFAULT_GLOBAL_CONFIG)
	// ticket 05: pipeline values đọc từ ctx.config (project row materialized)
	const config: ResolvedProjectConfig = { ...CONFIG_STUB }
	if (device !== undefined) config.separate = { ...CONFIG_STUB.separate, device }
	const ctx: StageContext = {
		projectId: PROJECT_ID,
		stageId: 'separate',
		projectDir,
		global,
		config,
		publishLog: (line) => logs.push(line),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async (pid) => {
			pids.push(pid)
		}
	}
	return { ctx, phases, logs, progress, pids }
}

// Fake uvx (sh): parse -n/--out, ghi args ra file assertion, tạo stems bằng
// copy input — test wiring executor mà không đụng torch.
const FAKE_UVX = `#!/bin/sh
model=""; out=""; prev=""; src=""
for a in "$@"; do
  [ "$prev" = "-n" ] && model="$a"
  [ "$prev" = "--out" ] && out="$a"
  src="$a"
  prev="$a"
done
echo "$@" > "$FAKE_DEMUCS_ARGS_FILE"
mkdir -p "$out/$model/original"
cp "$src" "$out/$model/original/vocals.wav"
cp "$src" "$out/$model/original/no_vocals.wav"
echo "separated ok" >&2
`

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-separate-'))
	process.env.PROJECTS_DIR = tempDir
	projectDir = path.join(tempDir, PROJECT_ID)
	await mkdir(projectDir, { recursive: true })
	// fixture original.wav mono float 22050 — normalize phải chuẩn hoá được
	fixtureWav = path.join(tempDir, 'fixture.wav')
	const gen = Bun.spawn(
		['ffmpeg', '-hide_banner', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050:duration=0.5', '-ac', '1', '-c:a', 'pcm_f32le', fixtureWav],
		{ stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' }
	)
	if ((await gen.exited) !== 0) throw new Error('fixture gen fail')
	// fake uvx + PATH injection
	fakeBinDir = path.join(tempDir, 'fakebin')
	await mkdir(fakeBinDir, { recursive: true })
	await writeFile(path.join(fakeBinDir, 'uvx'), FAKE_UVX)
	await chmod(path.join(fakeBinDir, 'uvx'), 0o755)
	originalPathEnv = process.env.PATH
	process.env.PATH = `${fakeBinDir}:${originalPathEnv ?? ''}`
	await Bun.write(originalWavPath(PROJECT_ID), Bun.file(fixtureWav))
})

afterEach(async () => {
	process.env.PATH = originalPathEnv
	delete process.env.FAKE_DEMUCS_ARGS_FILE
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function probeWav(p: string): Promise<{ codec: string; sampleRate: string; channels: number }> {
	const proc = Bun.spawn(
		['ffprobe', '-v', 'error', '-show_streams', '-print_format', 'json', '-select_streams', 'a:0', p],
		{ stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' }
	)
	const json = JSON.parse(await new Response(proc.stdout).text()) as {
		streams: Array<{ codec_name: string; sample_rate: string; channels: number }>
	}
	await proc.exited
	const s = json.streams[0]
	return { codec: s.codec_name, sampleRate: s.sample_rate, channels: s.channels }
}

describe('separateStage.run — fake uvx, ffmpeg thật', () => {
	test('phases load→infer→normalize; stems chuẩn 44.1/2ch/s16le; .demucs dọn sạch', async () => {
		const argsFile = path.join(tempDir, 'demucs-args.txt')
		process.env.FAKE_DEMUCS_ARGS_FILE = argsFile
		const { ctx, phases, logs, pids, progress } = makeCtx('cpu') // force — không detect
		await separateStage.run(ctx)

		expect(phases).toEqual(['load', 'infer', 'normalize'])

		// 2 stems đúng chuẩn chốt cứng (bất kể nguồn float mono 22050)
		for (const p of [vocalWavPath(PROJECT_ID), backgroundWavPath(PROJECT_ID)]) {
			await expect(Bun.file(p).exists()).resolves.toBe(true)
			expect(await probeWav(p)).toEqual({ codec: 'pcm_s16le', sampleRate: '44100', channels: 2 })
		}

		// demucs command đúng: --with numpy (packaging bug demucs arm64) + model +
		// two-stems + device + segment + out + input
		const args = (await readFile(argsFile, 'utf8')).split('\n')[0].split(' ').filter((x) => x !== '')
		expect(args.slice(0, 3)).toEqual(['--with', 'numpy', 'demucs'])
		expect(args[3]).toBe('--two-stems=vocals')
		expect(args).toContain('-n')
		expect(args[args.indexOf('-n') + 1]).toBe('htdemucs')
		expect(args).toContain('--device')
		expect(args[args.indexOf('--device') + 1]).toBe('cpu')
		expect(args).toContain('--segment')
		expect(args[args.indexOf('--segment') + 1]).toBe(String(SEGMENT_SECONDS))
		expect(args).toContain('--out')
		expect(args[args.indexOf('--out') + 1]).toBe(path.join(projectDir, '.demucs'))
		expect(args[args.length - 1]).toBe(originalWavPath(PROJECT_ID))

		// log demucs stdout/stderr chảy qua bus; device được log
		expect(logs.some((l) => l.includes('separated ok'))).toBe(true)
		expect(logs.some((l) => l.includes('cpu'))).toBe(true)
		// pid set quanh spawn
		expect(pids.some((p) => typeof p === 'number' && p > 0)).toBe(true)
		// v1 không progress % (spec cấm — separate)
		expect(progress).toEqual([])
		// temp .demucs dọn sạch sau run
		await expect(Bun.file(path.join(projectDir, '.demucs')).exists()).resolves.toBe(false)
	})

	test('device auto (darwin, không nvidia-smi) → mps qua log', async () => {
		if (process.platform !== 'darwin') return // matrix platform đã test ở resolveDevice
		const argsFile = path.join(tempDir, 'demucs-args.txt')
		process.env.FAKE_DEMUCS_ARGS_FILE = argsFile
		const { ctx, logs } = makeCtx('auto')
		await separateStage.run(ctx)
		const args = (await readFile(argsFile, 'utf8')).split('\n')[0].split(' ').filter((x) => x !== '')
		expect(args[args.indexOf('--device') + 1]).toBe('mps')
		expect(logs.some((l) => l.includes('mps'))).toBe(true)
	})

	test('re-run (re-entry) — ghi đè in-place, idempotent', async () => {
		process.env.FAKE_DEMUCS_ARGS_FILE = path.join(tempDir, 'args.txt')
		const { ctx } = makeCtx('cpu')
		await separateStage.run(ctx)
		const first = await Bun.file(vocalWavPath(PROJECT_ID)).arrayBuffer()
		await separateStage.run(ctx)
		const second = await Bun.file(vocalWavPath(PROJECT_ID)).arrayBuffer()
		expect(second.byteLength).toBe(first.byteLength)
		expect(await probeWav(vocalWavPath(PROJECT_ID))).toEqual({ codec: 'pcm_s16le', sampleRate: '44100', channels: 2 })
	})

	test('infer fail (uvx exit 1) → throw phase infer + stderrTail trong detail', async () => {
		const failDir = path.join(tempDir, 'failbin')
		await mkdir(failDir, { recursive: true })
		await writeFile(path.join(failDir, 'uvx'), '#!/bin/sh\necho "boom line" >&2\nexit 1\n')
		await chmod(path.join(failDir, 'uvx'), 0o755)
		const savedPath = process.env.PATH
		process.env.PATH = `${failDir}:${originalPathEnv ?? ''}`
		try {
			const { ctx } = makeCtx('cpu')
			let caught: unknown = null
			try {
				await separateStage.run(ctx)
			} catch (e) {
				caught = e
			}
			const err = caught as (Error & { phase?: string; detail?: unknown }) | null
			expect(err?.phase).toBe('infer')
			const detail = err?.detail as { stderrTail: string[] } | undefined
			expect(detail?.stderrTail).toContain('boom line')
		} finally {
			process.env.PATH = savedPath
		}
		// fail → không sinh artifact nửa vời
		await expect(Bun.file(vocalWavPath(PROJECT_ID)).exists()).resolves.toBe(false)
		await expect(Bun.file(backgroundWavPath(PROJECT_ID)).exists()).resolves.toBe(false)
	})

	test('normalize fail (stem garbage) → throw phase normalize + cleanup stems', async () => {
		const garbageDir = path.join(tempDir, 'garbagebin')
		await mkdir(garbageDir, { recursive: true })
		await writeFile(
			path.join(garbageDir, 'uvx'),
			`#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--out" ] && out="$a"; prev="$a"; done
mkdir -p "$out/htdemucs/original"
echo "not-a-wav" > "$out/htdemucs/original/vocals.wav"
echo "not-a-wav" > "$out/htdemucs/original/no_vocals.wav"
`
		)
		await chmod(path.join(garbageDir, 'uvx'), 0o755)
		const savedPath = process.env.PATH
		process.env.PATH = `${garbageDir}:${originalPathEnv ?? ''}`
		try {
			const { ctx, phases } = makeCtx('cpu')
			let caught: unknown = null
			try {
				await separateStage.run(ctx)
			} catch (e) {
				caught = e
			}
			const err = caught as (Error & { phase?: string }) | null
			expect(err?.phase).toBe('normalize')
			// không artifact nửa vời
			await expect(Bun.file(vocalWavPath(PROJECT_ID)).exists()).resolves.toBe(false)
			await expect(Bun.file(backgroundWavPath(PROJECT_ID)).exists()).resolves.toBe(false)
		} finally {
			process.env.PATH = savedPath
		}
	})
})
