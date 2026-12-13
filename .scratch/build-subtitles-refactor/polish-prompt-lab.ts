// Lab verify prompt polish iterate-until-fit (ticket 04) — chạy data THẬT
// project 08a61737 (fixture golden ticket 08) qua provider DeepSeek thật,
// đo shape/fit/quality từng attempt. KHÔNG phải test tự động — script chạy tay
// `bun run .scratch/build-subtitles-refactor/polish-prompt-lab.ts` (cần DB có
// provider entry + mạng). Report JSON ghi cạnh file để đối chiếu.
//
// Chunk pipeline trong lab mô phỏng stage tương lai (ticket 07): chunkZhSegment
// → mergeShortChunks → chunk overCapNoPunct resolve bằng mechanicalSplitChunk
// (stage thật sẽ thử LLM split trước — khác biệt chỉ số chunk, không ảnh hưởng
// prompt shape đang verify).
import { readFileSync } from 'node:fs'
import { db } from '../../src/db/index'
import { appConfig } from '../../src/db/schema'
import { eq } from 'drizzle-orm'
import { REAL_LITERALS, REAL_SEGMENTS } from '../../src/api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper'
import { charLen, normalizeText } from '../../src/api/pipeline/pure/line-split'
import {
	chunkZhSegment,
	mergeShortChunks,
	mechanicalSplitChunk,
	type ZhChunk,
} from '../../src/api/pipeline/pure/zh-chunk'
import {
	buildPolishBatchPrompt,
	buildPolishRetryPrompt,
	buildPolishTrimPrompt,
	parsePolishChunks,
	POLISH_MAX_FIT_ATTEMPTS,
	SYSTEM_PROMPT,
	type PolishAttemptFeedback,
	type PolishChunk,
} from '../../src/api/pipeline/pure/polish-prompt'
import { findTermHits } from '../../src/api/pipeline/stages/translate'
import { callLlmJson } from '../../src/api/pipeline/providers/llm'
import type { ProviderEntry } from '../../src/api/config/global-config'
import type { TermEntry } from '../../src/api/pipeline/types'

const PROJECT_DIR = '.data/projects/08a61737-f1bd-438e-8bf5-a6fcd0cf0d66'
const REPORT_PATH = '.scratch/build-subtitles-refactor/polish-lab-report.json'

// Constraints vi (đúng DEFAULT_GLOBAL_CONFIG — project materialize y vậy)
const CONSTRAINTS = { cps: 17, minCueDuration: 0.625, maxCueDuration: 7 }

const theme = (JSON.parse(readFileSync(`${PROJECT_DIR}/theme.json`, 'utf8')) as { text: string }).text
const terms = (JSON.parse(readFileSync(`${PROJECT_DIR}/terms.json`, 'utf8')) as { entries: TermEntry[] }).entries

// Provider DeepSeek từ global config (credential không in ra)
const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
const entries = ((row?.data as { llmProviders?: { entries?: ProviderEntry[] } })?.llmProviders?.entries ?? [])
const entry = entries.find((e) => e.name === 'DeepSeek')
if (!entry) {
	console.error('Không tìm thấy provider entry "DeepSeek" trong global config')
	process.exit(1)
}
console.log(`Provider: ${entry.name} model=${entry.model} concurrency=${entry.concurrency}`)
console.log(`Theme: ${theme.slice(0, 60)}… | terms: ${terms.length} entries`)
console.log('='.repeat(100))

interface ChunkReport {
	zh: string
	budgetVi: number
	windowDur: number
	attempts: number[] // chars đo được mỗi attempt (theo thứ tự attempt)
	bestChars: number
	bestText: string
	fit: boolean
	estCps: number // chars/windowDur — ước lượng cps nếu timing neo window (extension chưa tính)
}

interface SegmentReport {
	segmentId: string
	chunkCount: number
	fitAttempt1: boolean
	attemptsUsed: number
	chunks: ChunkReport[]
	texts: string[]
	logs: string[]
}

const reports: SegmentReport[] = []
let usageTotals = { prompt: 0, completion: 0, total: 0 }

for (const seg of REAL_SEGMENTS) {
	const literal = REAL_LITERALS[seg.id] ?? ''
	// ── Chunk pipeline như stage tương lai ──
	const constraints = { ...CONSTRAINTS }
	let chunks: ZhChunk[] = mergeShortChunks(chunkZhSegment(seg, constraints), constraints)
	chunks = chunks.flatMap((c) => (c.overCapNoPunct ? mechanicalSplitChunk(c, seg.words ?? [], constraints) : [c]))
	const polishChunks: PolishChunk[] = chunks.map((c) => ({ text: c.text, budgetVi: c.charBudgetVi }))
	const hits = findTermHits(seg.text, terms)

	const input = {
		sourceLanguage: 'zh',
		targetLanguage: 'vi',
		chunks: polishChunks,
		literal,
		theme,
		stylePrompt: null,
		hits: hits.map((h) => ({ word: h.word, vi: h.vi })),
	}

	const logs: string[] = []
	const attemptTexts: string[][] = [] // texts mỗi attempt (NFC)
	let shapeFails = 0

	const callOnce = async (prompt: string): Promise<string[]> => {
		const result = await callLlmJson<string[]>(entry, {
			system: SYSTEM_PROMPT,
			user: prompt,
			parse: (raw) => parsePolishChunks(raw, polishChunks.length),
			label: seg.id,
			onLog: (line) => {
				logs.push(line)
				if (line.includes('fail')) shapeFails++
			},
			maxAttempts: 2,
		})
		if (result.usage) {
			usageTotals.prompt += result.usage.promptTokens
			usageTotals.completion += result.usage.completionTokens
			usageTotals.total += result.usage.totalTokens
		}
		return result.value
	}

	// ── Vòng iterate-until-fit (Q2: tối đa 3 attempt, fallback ít vượt nhất) ──
	let current = await callOnce(buildPolishBatchPrompt(input))
	attemptTexts.push(current)
	const fitOf = (texts: string[]): boolean[] =>
		texts.map((t, i) => charLen(normalizeText(t)) <= polishChunks[i].budgetVi)
	let fits = fitOf(current)
	while (fits.some((f) => !f) && attemptTexts.length < POLISH_MAX_FIT_ATTEMPTS) {
		const feedback: PolishAttemptFeedback = {
			texts: current,
			overBudget: new Set(fits.flatMap((f, i) => (f ? [] : [i]))),
			attempt: attemptTexts.length,
		}
		// Attempt cuối → trim-style (chỉ việc cắt, ví dụ before→after); attempt
		// giữa → feedback đầy đủ trên thân bài chuẩn
		const isFinal = attemptTexts.length === POLISH_MAX_FIT_ATTEMPTS - 1
		current = await callOnce(
			isFinal ? buildPolishTrimPrompt(input, feedback) : buildPolishRetryPrompt(input, feedback),
		)
		attemptTexts.push(current)
		fits = fitOf(current)
	}

	// Fallback (Q2/Q3, refinement lab run 1): per chunk chọn bản FIT đầu tiên
	// theo thứ tự attempt; không attempt nào fit → bản ÍT VƯỚT NHẤT (min
	// overshoot) — "ngắn nhất" thường là bản xóa nhiều ý nhất mà timing vẫn có
	// thể tha (extension); mất ý thì không flag nào báo
	const best: string[] = polishChunks.map((_, i) => {
		const fitting = attemptTexts.find((texts) => charLen(normalizeText(texts[i])) <= polishChunks[i].budgetVi)
		if (fitting) return fitting[i]
		let bestText = attemptTexts[0][i]
		for (const texts of attemptTexts) {
			if (charLen(texts[i]) < charLen(bestText)) bestText = texts[i]
		}
		return bestText
	})

	const chunkReports: ChunkReport[] = polishChunks.map((c, i) => {
		const windowDur = Math.max(0.001, chunks[i].window.end - chunks[i].window.start)
		const bestText = best[i]
		return {
			zh: c.text,
			budgetVi: c.budgetVi,
			windowDur: Math.round(windowDur * 100) / 100,
			attempts: attemptTexts.map((texts) => charLen(normalizeText(texts[i]))),
			bestChars: charLen(normalizeText(bestText)),
			bestText,
			fit: charLen(normalizeText(bestText)) <= c.budgetVi,
			estCps: Math.round((charLen(normalizeText(bestText)) / windowDur) * 10) / 10,
		}
	})

	const attemptsUsed = attemptTexts.length
	reports.push({
		segmentId: seg.id,
		chunkCount: polishChunks.length,
		fitAttempt1: fits.every((f) => f) && attemptsUsed === 1,
		attemptsUsed,
		chunks: chunkReports,
		texts: best,
		logs,
	})

	// In compact per segment
	const fitCount = chunkReports.filter((c) => c.fit).length
	console.log(
		`${seg.id} — ${polishChunks.length} chunks | attempt ${'→'.repeat(attemptsUsed - 1) || '—'}${attemptsUsed} | fit ${fitCount}/${polishChunks.length}${shapeFails ? ` | shape-fails ${shapeFails}` : ''}`,
	)
	for (const [i, c] of chunkReports.entries()) {
		const flag = c.fit ? '✓' : '✗'
		console.log(
			`  ${flag} [${i + 1}] budget ${c.budgetVi} — attempts ${c.attempts.join('→')} best ${c.bestChars} | dur ${c.windowDur}s estCps ${c.estCps} | ${JSON.stringify(c.bestText)}`,
		)
	}
}

console.log('='.repeat(100))
const allChunks = reports.flatMap((r) => r.chunks)
const fit1 = reports.filter((r) => r.fitAttempt1).length
const fitFinal = allChunks.filter((c) => c.fit).length
const maxCps = Math.max(...allChunks.map((c) => c.estCps))
console.log(`TỔNG: ${reports.length} segments, ${allChunks.length} chunks`)
console.log(`Segment fit ngay attempt 1: ${fit1}/${reports.length}`)
console.log(`Chunk fit cuối cùng: ${fitFinal}/${allChunks.length} (fallback shortest còn thiếu ${allChunks.length - fitFinal})`)
console.log(`Chunk estCps > 17 (ước lượng window — extension chưa tính): ${allChunks.filter((c) => c.estCps > 17).length}`)
console.log(`estCps max: ${maxCps}`)
console.log(`Tokens: prompt ${usageTotals.prompt}, completion ${usageTotals.completion}, total ${usageTotals.total}`)

await Bun.write(REPORT_PATH, JSON.stringify({ reports, usageTotals }, null, 2))
console.log(`Report chi tiết: ${REPORT_PATH}`)
process.exit(0)
