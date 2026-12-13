import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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
	readStageError,
	readSubtitles,
	readTheme,
	readTranslation,
	removeArtifactRel,
	removeDirRel,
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

describe('translation.json — translate output (ADR 0003: field literal)', () => {
	test('readTranslation: thiếu / parse hỏng / shape cũ textLiteral / entry thiếu literal → null; shape mới → trả file', async () => {
		expect(await readTranslation(pid)).toBeNull()

		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'translation.json'), 'không phải json')
		expect(await readTranslation(pid)).toBeNull()

		// shape cũ trước ADR 0003 — không migrate, coi như artifact hỏng (re-run
		// translate là con đường sinh lại đúng shape)
		await writeFile(
			path.join(dir, 'translation.json'),
			JSON.stringify({ segments: [{ segmentId: 'seg-001', textLiteral: 'bản dịch' }] })
		)
		expect(await readTranslation(pid)).toBeNull()

		await writeFile(path.join(dir, 'translation.json'), JSON.stringify({ segments: [{ segmentId: 'seg-001' }] }))
		expect(await readTranslation(pid)).toBeNull() // entry thiếu literal

		const valid = { segments: [{ segmentId: 'seg-001', literal: 'bản dịch' }] }
		await writeFile(path.join(dir, 'translation.json'), JSON.stringify(valid))
		expect(await readTranslation(pid)).toEqual(valid)
	})
})

describe('removeArtifactRel / removeDirRel — xoá artifact + thư mục (re-run reset v2)', () => {
	test('removeArtifactRel: xoá file; file vắng → idempotent không throw', async () => {
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, 'sub.mp4'), 'video')
		await removeArtifactRel(pid, 'sub.mp4')
		expect(await Bun.file(path.join(dir, 'sub.mp4')).exists()).toBe(false)
		await removeArtifactRel(pid, 'sub.mp4') // lần nữa — vẫn ok
	})

	test('removeDirRel: xoá cả thư mục con (dub/tts units — re-run reset dub_tts)', async () => {
		const ttsDir = path.join(tempDir, pid, 'dub', 'tts')
		await mkdir(ttsDir, { recursive: true })
		await writeFile(path.join(ttsDir, 'manifest.json'), '{}')
		await writeFile(path.join(ttsDir, 'unit-001.wav'), 'wav-bytes')
		await removeDirRel(pid, 'dub/tts')
		expect(await Bun.file(path.join(ttsDir, 'manifest.json')).exists()).toBe(false)
		expect(await Bun.file(path.join(ttsDir, 'unit-001.wav')).exists()).toBe(false)
		await removeDirRel(pid, 'dub/tts') // dir vắng — idempotent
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
