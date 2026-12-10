import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
	dubFitReportPath,
	dubPlanPath,
	dubTtsDir,
	dubTtsManifestPath,
	dubVocalFittedPath,
	errorsDirPath,
	findInputArtifact,
	fingerprintFile,
	readStageError,
	readSubtitles,
	readTheme,
	removeStageError,
	stageErrorExists,
	stageErrorPath,
	themePath,
	writeStageError,
	writeSubtitles,
	writeViSrt
} from '@api/pipeline/artifacts'
import type { SubtitlesFile, ThemeFile } from '@api/pipeline/types'

// PROJECTS_DIR trỏ temp dir (getProjectsDir đọc env lúc gọi hàm — seam spec §11)
let tempDir: string

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-artifacts-'))
	process.env.PROJECTS_DIR = tempDir
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

const pid = '11111111-1111-4111-8111-111111111111'

describe('path helpers — layout project dir (pipeline-step-spec §1)', () => {
	test('artifact gốc nằm phẳng trong project dir', () => {
		expect(dubPlanPath(pid)).toBe(path.join(tempDir, pid, 'dub', 'plan.json'))
		expect(dubTtsManifestPath(pid)).toBe(path.join(tempDir, pid, 'dub', 'tts', 'manifest.json'))
		expect(dubTtsDir(pid)).toBe(path.join(tempDir, pid, 'dub', 'tts'))
		expect(dubVocalFittedPath(pid)).toBe(path.join(tempDir, pid, 'dub', 'vocal-fitted.wav'))
		expect(dubFitReportPath(pid)).toBe(path.join(tempDir, pid, 'dub', 'fit-report.json'))
		expect(errorsDirPath(pid)).toBe(path.join(tempDir, pid, 'errors'))
		expect(stageErrorPath(pid, 'demux')).toBe(path.join(tempDir, pid, 'errors', 'demux.json'))
	})

	test('findInputArtifact: nhận input.<ext>, bỏ .part đang stream', async () => {
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'input.mkv.part'), 'streaming')
		expect(await findInputArtifact(pid)).toBeNull()

		await writeFile(path.join(dir, 'input.mkv'), 'video-bytes')
		const found = await findInputArtifact(pid)
		expect(found?.ext).toBe('.mkv')
		expect(found?.name).toBe('input.mkv')
		expect(found?.path).toBe(path.join(dir, 'input.mkv'))
	})

	test('findInputArtifact: nhiều file input.* → lấy cái đầu theo sort (không mồ côi)', async () => {
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'input.mp4'), 'a')
		await writeFile(path.join(dir, 'input.webm'), 'b')
		const found = await findInputArtifact(pid)
		expect(found?.ext).toBe('.mp4')
	})
})

describe('theme.json — Theme artifact extract_terms (translate-quality 03)', () => {
	test('themePath nằm phẳng ở root project dir', () => {
		expect(themePath(pid)).toBe(path.join(tempDir, pid, 'theme.json'))
	})

	test('readTheme: thiếu / shape sai / text rỗng → null; {text} hợp lệ → trả file', async () => {
		expect(await readTheme(pid)).toBeNull()

		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'theme.json'), 'không phải json')
		expect(await readTheme(pid)).toBeNull()

		await writeFile(path.join(dir, 'theme.json'), JSON.stringify({ entries: [] }))
		expect(await readTheme(pid)).toBeNull()

		await writeFile(path.join(dir, 'theme.json'), JSON.stringify({ text: '   ' }))
		expect(await readTheme(pid)).toBeNull() // text rỗng vi phạm non-empty output (§2.3)

		const valid: ThemeFile = { text: 'Video cổ trang tu tiên, giọng kể hào hùng.' }
		await writeFile(path.join(dir, 'theme.json'), JSON.stringify(valid))
		expect(await readTheme(pid)).toEqual(valid)
	})
})

describe('fingerprintFile — semantics: input đổi → key đổi; touch → key giữ nguyên', () => {
	test('file không tồn tại → null', async () => {
		expect(await fingerprintFile(path.join(tempDir, 'nope.wav'))).toBeNull()
	})

	test('file nhỏ (≤ 16 MB) → content sha256: nội dung đổi → đổi; chỉ touch → giữ nguyên', async () => {
		const file = path.join(tempDir, 'small.bin')
		await writeFile(file, 'nội dung gốc')
		const first = await fingerprintFile(file)
		expect(first?.startsWith('c:')).toBe(true)

		// touch (đổi mtime, giữ nội dung) → fingerprint không đổi
		const later = new Date(Date.now() + 5000)
		await utimes(file, later, later)
		expect(await fingerprintFile(file)).toBe(first)

		// nội dung đổi → fingerprint đổi
		await writeFile(file, 'nội dung khác')
		expect(await fingerprintFile(file)).not.toBe(first)
	})

	test('file lớn (> 16 MB) → mtime+size: touch → fingerprint đổi (mtime ns đổi)', async () => {
		const file = path.join(tempDir, 'big.bin')
		const chunk = Buffer.alloc(17 * 1024 * 1024, 7) // 17 MB > ngưỡng 16 MB
		await writeFile(file, chunk)
		const first = await fingerprintFile(file)
		expect(first?.startsWith('m:')).toBe(true)
		// fingerprint chứa size (bytes 17MB)
		expect(first).toContain(String(17 * 1024 * 1024))

		// touch (đổi mtime, cùng size) → fingerprint đổi — đặc tính mtime+size theo spec
		const later = new Date(Date.now() + 5000)
		await utimes(file, later, later)
		expect(await fingerprintFile(file)).not.toBe(first)
		await rm(file, { force: true })
	})

	test('nội dung khác nhau (cùng size) → fingerprint khác nhau', async () => {
		const a = path.join(tempDir, 'a.bin')
		const b = path.join(tempDir, 'b.bin')
		await writeFile(a, 'AAAA')
		await writeFile(b, 'AAAB')
		expect(await fingerprintFile(a)).not.toBe(await fingerprintFile(b))
	})
})

describe('error log errors/<stageId>.json (GLOSSARY Error log)', () => {
	test('writeStageError ghi đúng shape {stage, phase, message, detail, failedAt}; exists/read thấy', async () => {
		await writeStageError(pid, 'transcribe', {
			phase: 'poll',
			message: 'provider timeout',
			detail: { attempt: 2 }
		})
		expect(await stageErrorExists(pid, 'transcribe')).toBe(true)
		const err = await readStageError(pid, 'transcribe')
		expect(err?.stage).toBe('transcribe')
		expect(err?.phase).toBe('poll')
		expect(err?.message).toBe('provider timeout')
		expect(err?.detail).toEqual({ attempt: 2 })
		expect(typeof err?.failedAt).toBe('string')
		// chỉ file stage đó, không rác khác trong errors/
		expect(await readdir(path.join(tempDir, pid, 'errors'))).toEqual(['transcribe.json'])
	})

	test('readStageError file không tồn tại → null', async () => {
		expect(await readStageError(pid, 'mux_sub')).toBeNull()
		expect(await stageErrorExists(pid, 'mux_sub')).toBe(false)
	})

	test('removeStageError xoá sạch — idempotent (force)', async () => {
		await writeStageError(pid, 'demux', { phase: 'probe', message: 'x', detail: {} })
		await removeStageError(pid, 'demux')
		expect(await stageErrorExists(pid, 'demux')).toBe(false)
		// xoá lần nữa không throw
		await removeStageError(pid, 'demux')
	})
})

describe('subtitles.json + vi.srt — build_subtitles / subs gate (ticket 06)', () => {
	const subtitles: SubtitlesFile = {
		segments: [{ id: 'seg-001', textFinal: 'Tiểu Mỹ đến giang hồ', timeBudget: 4.8 }],
		cues: [
			{
				id: 'cue-001',
				segmentId: 'seg-001',
				text: 'Tiểu Mỹ đến giang hồ',
				lines: ['Tiểu Mỹ đến giang hồ'],
				start: 0.12,
				end: 3.76,
				cps: 5.5,
				flags: []
			}
		]
	}

	test('writeSubtitles + readSubtitles round-trip đúng shape chốt', async () => {
		await writeSubtitles(pid, subtitles)
		const read = await readSubtitles(pid)
		expect(read).toEqual(subtitles)
	})

	test('readSubtitles file không tồn tại / parse hỏng / thiếu cues → null', async () => {
		expect(await readSubtitles(pid)).toBeNull()
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'subtitles.json'), 'không phải json')
		expect(await readSubtitles(pid)).toBeNull()
		await writeFile(path.join(dir, 'subtitles.json'), '{"segments":[]}')
		expect(await readSubtitles(pid)).toBeNull() // thiếu cues[]
	})

	test('writeViSrt ghi nội dung CRLF bytes (UTF-8)', async () => {
		await writeViSrt(pid, '1\r\n00:00:00,120 --> 00:00:03,760\r\nTiểu Mỹ\r\n')
		const raw = await readFile(path.join(tempDir, pid, 'vi.srt'), 'utf8')
		expect(raw).toBe('1\r\n00:00:00,120 --> 00:00:03,760\r\nTiểu Mỹ\r\n')
	})
})
