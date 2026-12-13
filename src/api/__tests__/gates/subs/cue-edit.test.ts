// Tests cue-edit service (ticket 06 §2 — gates/subs/cue-edit.ts): pure
// applyCueTextEdit (domain logic của PATCH /cues/:cueId tách khỏi HTTP
// handler) + syncViSrt (gộp cặp writeViSrt(serializeViSrt(cues)) từng nhân
// bản ở cue-patch + subs-gate-approve). Behavior pin ở mức service khớp
// route cũ; flow-level qua HTTP đã cover ở __tests__/gates/subs-gate.test.ts.
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

import { applyCueTextEdit, syncViSrt } from '@api/gates/subs/cue-edit'
import type { SubtitleConstraint } from '@api/config/global-config'
import { serializeViSrt } from '@api/pipeline/pure/serialize-srt'
import type { SubtitlesFile } from '@api/pipeline/types'

// ── Fixture: 2 segments / 3 cues (theo fixture subs-gate.test.ts) ───────────

const CUE_001_TEXT = 'Tiểu Mỹ đến giang hồ'
const CUE_002_TEXT = 'Cô ấy gặp Đoạn Dự'
const CUE_003_TEXT = 'Bóng đêm bao trùm'

function fixture(): SubtitlesFile {
	return {
		segments: [
			{ id: 'seg-001', textFinal: `${CUE_001_TEXT} ${CUE_002_TEXT}`, timeBudget: 7.38 },
			{ id: 'seg-002', textFinal: CUE_003_TEXT, timeBudget: 3 }
		],
		cues: [
			{ id: 'cue-001', segmentId: 'seg-001', text: CUE_001_TEXT, start: 0.12, end: 3.76, cps: 5.5, lines: [CUE_001_TEXT], flags: [] },
			{ id: 'cue-002', segmentId: 'seg-001', text: CUE_002_TEXT, start: 3.84, end: 7.5, cps: 5.2, lines: [CUE_002_TEXT], flags: ['OVERLAPS_NEXT_CUE'] },
			{ id: 'cue-003', segmentId: 'seg-002', text: CUE_003_TEXT, start: 10, end: 13, cps: 5.7, lines: [CUE_003_TEXT], flags: ['CPS_VIOLATION', 'OUTSIDE_DURATION'] }
		]
	}
}

// Constraints vi mặc định (config DEFAULT_CONFIG — worked example: 42 chars/
// line, cps 17)
const CONSTRAINTS: SubtitleConstraint = {
	maxCharsPerLine: 42,
	cps: 17,
	cpsFlagThreshold: 20,
	minCueDuration: 0.833,
	maxCueDuration: 7,
	extensionMin: 0.5,
	extensionMax: 2
}

// ── applyCueTextEdit ────────────────────────────────────────────────────────

describe('applyCueTextEdit', () => {
	test('cueId lạ → null (route map 404)', () => {
		expect(applyCueTextEdit(fixture(), 'cue-999', 'x', CONSTRAINTS)).toBeNull()
	})

	test('sửa text → cue.text + lines re-split (60 codepoints > 42 → 2 dòng) + cps recompute trên timing cũ', () => {
		const subtitles = fixture()
		// 60 codepoints (47 chữ + 13 space) / 3.64s — worked example từ flow test
		// subs-gate (cùng text, cùng split 2 dòng)
		const newText = 'Tiểu Mỹ một mình bước vào chốn giang hồ tăm tối đầy sóng gió'
		const edited = applyCueTextEdit(subtitles, 'cue-001', newText, CONSTRAINTS)
		expect(edited).not.toBeNull()
		expect(edited?.cue.id).toBe('cue-001')
		expect(edited?.cue.text).toBe(newText)
		// re-split render-ready — worked example cùng flow test
		expect(edited?.cue.lines).toEqual(['Tiểu Mỹ một mình bước vào chốn', 'giang hồ tăm tối đầy sóng gió'])
		// timing không đổi → cps = 60/3.64 ≈ 16.48
		expect(edited?.cue.start).toBe(0.12)
		expect(edited?.cue.end).toBe(3.76)
		expect(edited?.cue.cps).toBeCloseTo(60 / 3.64, 6)
		expect(edited?.cue.flags).toEqual([]) // cps dưới ngưỡng 17 — không flag
	})

	test('cps dưới ngưỡng → CPS_VIOLATION bị gỡ, flag khác giữ nguyên', () => {
		const subtitles = fixture()
		const edited = applyCueTextEdit(subtitles, 'cue-003', 'Bóng tối', CONSTRAINTS) // 8 chars / 3s → cps 2.7
		expect(edited?.cue.flags).toEqual(['OUTSIDE_DURATION'])
		// cue không đụng đến giữ nguyên flags
		expect(subtitles.cues[1].flags).toEqual(['OVERLAPS_NEXT_CUE'])
	})

	test('cps tràn ngưỡng → CPS_VIOLATION thêm vào, flag có sẵn giữ nguyên', () => {
		const subtitles = fixture()
		// 300 codepoints / 3.64s → cps ~82 > 17
		const edited = applyCueTextEdit(subtitles, 'cue-001', 'dài'.repeat(100), CONSTRAINTS)
		expect(edited?.cue.flags).toContain('CPS_VIOLATION')
		// flag khác trên cue đó (nếu có) không mất
		const withoutCps = edited?.cue.flags.filter((f) => f !== 'CPS_VIOLATION') ?? []
		expect(withoutCps).toEqual([])
	})

	test('cps vùng 17–20 (19) → KHÔNG flag — ngưỡng flag là cpsFlagThreshold 20, không phải budget cps (ticket 06)', () => {
		const subtitles = fixture()
		// cue-003 duration 3s — 'dài'.repeat(19) = 57 codepoints → cps 19: trên
		// budget 17 nhưng dưới ngưỡng flag 20 → CPS_VIOLATION cũ phải bị gỡ
		const edited = applyCueTextEdit(subtitles, 'cue-003', 'dài'.repeat(19), CONSTRAINTS)
		expect(edited?.cue.cps).toBeCloseTo(19, 6)
		expect(edited?.cue.flags).toEqual(['OUTSIDE_DURATION'])
	})

	test('cps 21 > cpsFlagThreshold → CPS_VIOLATION — budget cps 17 không còn là ngưỡng flag (ticket 06)', () => {
		const subtitles = fixture()
		// 'dài'.repeat(21) = 63 codepoints / 3s → cps 21 > 20 → flag
		const edited = applyCueTextEdit(subtitles, 'cue-003', 'dài'.repeat(21), CONSTRAINTS)
		expect(edited?.cue.cps).toBeCloseTo(21, 6)
		expect(edited?.cue.flags).toEqual(['CPS_VIOLATION', 'OUTSIDE_DURATION'])
	})

	test('text normalize: NFC + collapse khoảng trắng — mọi phép đếm trên NFC (spec §4.6)', () => {
		const subtitles = fixture()
		// input: cùng literal NFD (mỗi dấu tổ hợp 1 codepoint riêng) + double
		// space/tab/trailing space — service phải về đúng literal NFC 17 codepoints
		const raw = 'Bóng đêm bao trùm'.normalize('NFD').split(' ').join('  ') + '\t'
		const edited = applyCueTextEdit(subtitles, 'cue-003', raw, CONSTRAINTS)
		expect(edited?.cue.text).toBe('Bóng đêm bao trùm') // NFC 17 codepoints
		expect(edited?.cue.lines).toEqual(['Bóng đêm bao trùm']) // 17 ≤ 42 → 1 dòng
		expect(edited?.cue.cps).toBeCloseTo(17 / 3, 6) // đếm trên NFC, không NFD
	})

	test('textFinal re-ghép từ cues segment cha SAU sửa + sync vào segment (segment khác không đổi)', () => {
		const subtitles = fixture()
		const newText = 'Tiểu Mỹ độc hành'
		const edited = applyCueTextEdit(subtitles, 'cue-001', newText, CONSTRAINTS)
		// seg-001: cue-001 (đã sửa) + cue-002 (giữ nguyên)
		expect(edited?.textFinal).toBe(`${newText} ${CUE_002_TEXT}`)
		// mutate in place — caller writeSubtitles cả object
		expect(subtitles.segments[0].textFinal).toBe(`${newText} ${CUE_002_TEXT}`)
		expect(subtitles.segments[1].textFinal).toBe(CUE_003_TEXT)
	})

	test('protectedTerms truyền xuống line split — cấm cắt giữa term "Ô Nha" (ticket 07c)', () => {
		const subtitles = fixture()
		// 56 codepoints > 42 — không terms → min-diff cắt giữa "Ô Nha" (cut6 d3);
		// có terms → cut6 rớt tier 4 → break trước "của Ô Nha"
		const newText = 'thì sát chiêu mạnh nhất của Ô Nha đã tích tụ thành hình.'
		const withoutTerms = applyCueTextEdit(subtitles, 'cue-003', newText, CONSTRAINTS)
		expect(withoutTerms?.cue.lines).toEqual(['thì sát chiêu mạnh nhất của Ô', 'Nha đã tích tụ thành hình.'])
		const withTerms = applyCueTextEdit(subtitles, 'cue-003', newText, CONSTRAINTS, ['Ô Nha'])
		expect(withTerms?.cue.lines).toEqual(['thì sát chiêu mạnh nhất', 'của Ô Nha đã tích tụ thành hình.'])
	})
})

// ── syncViSrt ───────────────────────────────────────────────────────────────

describe('syncViSrt', () => {
	afterEach(() => {
		delete process.env.PROJECTS_DIR
	})

	test('ghi vi.srt = serializeViSrt(cues) vào PROJECTS_DIR/<id>/vi.srt (CRLF serializer)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-cue-edit-'))
		process.env.PROJECTS_DIR = tempDir
		try {
			const pid = '0197c0de-0000-7000-8000-000000000001'
			const dir = path.join(tempDir, pid)
			await mkdir(dir, { recursive: true })
			const cues = fixture().cues
			await syncViSrt(pid, cues)
			const srt = await readFile(path.join(dir, 'vi.srt'), 'utf8')
			expect(srt).toBe(serializeViSrt(cues))
			expect(srt).toContain('\r\n') // format CRLF (nguồn burn)
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})
