// Lab verify Fix 4 — vi-naturalness rules trong polish prompt (dub-quality 09).
// Chạy polish iterate-until-fit (y hệt stage) trên 3 segment có lỗi thật của
// project 08a61737 qua provider thật, N samples mỗi segment, kiểm pattern:
//   seg-002 — cấm "khít khao" (collocation sai cho 配合无间)
//   seg-011 — cấm "tổ chức đen" (组织 = mô trong ngữ cảnh chiến giáp sinh vật)
//   seg-005 — cấm "thật (là) thủ đoạn" (calque thứ tự: 好狠的手段)
// KHÔNG phải test tự động — chạy tay `bun .scratch/dub-quality/polish-target-lab.ts`
// (cần DB có provider entry + mạng). Exit 1 khi pattern lỗi vẫn xuất hiện.
import { readFileSync } from 'node:fs'
import { db } from '../../src/db/index'
import { appConfig } from '../../src/db/schema'
import { eq } from 'drizzle-orm'
import { charLen, normalizeText } from '../../src/api/pipeline/pure/line-split'
import {
	chunkZhSegment,
	mergeShortChunks,
	mechanicalSplitChunk,
	synthesizeWords,
	type ZhChunk
} from '../../src/api/pipeline/pure/zh-chunk'
import {
	buildPolishBatchPrompt,
	buildPolishRetryPrompt,
	buildPolishTrimPrompt,
	parsePolishChunks,
	POLISH_MAX_FIT_ATTEMPTS,
	SYSTEM_PROMPT,
	type PolishAttemptFeedback,
	type PolishChunk
} from '../../src/api/pipeline/pure/polish-prompt'
import { findTermHits } from '../../src/api/pipeline/stages/translate'
import { callLlmJson } from '../../src/api/pipeline/providers/llm'
import { DEFAULT_GLOBAL_CONFIG } from '../../src/api/config/global-config'
import type { ProviderEntry } from '../../src/api/config/global-config'
import type { TermEntry, Transcript, TranslationFile } from '../../src/api/pipeline/types'

const PROJECT_DIR = '.data/projects/08a61737-f1bd-438e-8bf5-a6fcd0cf0d66'
const TARGET_SEGMENTS = ['seg-002', 'seg-005', 'seg-011']
const SAMPLES = Number(process.argv[2] ?? 3)

// Constraint vi — đúng DEFAULT_GLOBAL_CONFIG (cps 20 sau 07b, factor 1.0)
const CONSTRAINTS = {
	cps: DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi.cps,
	minCueDuration: DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi.minCueDuration,
	maxCueDuration: DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi.maxCueDuration
}

const transcript = JSON.parse(readFileSync(`${PROJECT_DIR}/transcript.json`, 'utf8')) as Transcript
const translation = JSON.parse(readFileSync(`${PROJECT_DIR}/translation.json`, 'utf8')) as TranslationFile
const theme = (JSON.parse(readFileSync(`${PROJECT_DIR}/theme.json`, 'utf8')) as { text: string }).text
const terms = (JSON.parse(readFileSync(`${PROJECT_DIR}/terms.json`, 'utf8')) as { entries: TermEntry[] }).entries

const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
const entries = ((row?.data as { llmProviders?: { entries?: ProviderEntry[] } })?.llmProviders?.entries ?? [])
const entry = entries.find((e) => e.name === 'DeepSeek')
if (!entry) {
	console.error('Không tìm thấy provider entry "DeepSeek" trong global config')
	process.exit(1)
}
console.log(`Provider: ${entry.name} model=${entry.model} | constraints cps=${CONSTRAINTS.cps} min=${CONSTRAINTS.minCueDuration} max=${CONSTRAINTS.maxCueDuration} | samples=${SAMPLES}`)

const segById = new Map(transcript.segments.map((s) => [s.id, s]))
const litById = new Map(translation.segments.map((s) => [s.segmentId, s.literal]))

interface Check {
	segmentId: string
	pattern: RegExp
	reason: string
}
const CHECKS: Check[] = [
	{ segmentId: 'seg-002', pattern: /khít khao/i, reason: 'collocation sai (配合无间)' },
	{ segmentId: 'seg-011', pattern: /tổ chức\s*đen/i, reason: 'sai nghĩa 组织 (phải là mô)' },
	{ segmentId: 'seg-005', pattern: /thật (là )?thủ đoạn/i, reason: 'calque thứ tự (好狠的手段)' }
]

let failures = 0
const fail = (msg: string) => {
	failures++
	console.log(`FAIL  ${msg}`)
}

for (const segmentId of TARGET_SEGMENTS) {
	const seg = segById.get(segmentId)
	const literal = litById.get(segmentId)
	if (!seg || !literal) {
		fail(`${segmentId} — không có trong transcript/translation`)
		continue
	}
	const check = CHECKS.find((c) => c.segmentId === segmentId)!
	const words = (seg.words ?? []).length > 0 ? seg.words : synthesizeWords(seg)
	const source = { ...seg, words }
	const hits = findTermHits(seg.text, terms)

	for (let sample = 1; sample <= SAMPLES; sample++) {
		// Chunk pipeline như stage (overCapNoPunct resolve mechanical — đủ cho lab)
		let chunks: ZhChunk[] = mergeShortChunks(chunkZhSegment(source, CONSTRAINTS), CONSTRAINTS)
		chunks = chunks.flatMap((c) => (c.overCapNoPunct ? mechanicalSplitChunk(c, words, CONSTRAINTS) : [c]))
		const polishChunks: PolishChunk[] = chunks.map((c) => ({ text: c.text, budgetVi: c.charBudgetVi }))
		const input = {
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			chunks: polishChunks,
			literal,
			theme,
			stylePrompt: null,
			hits: hits.map((h) => ({ word: h.word, vi: h.vi }))
		}

		const callOnce = async (prompt: string): Promise<string[]> => {
			const result = await callLlmJson<string[]>(entry, {
				system: SYSTEM_PROMPT,
				user: prompt,
				parse: (raw) => parsePolishChunks(raw, polishChunks.length),
				label: `${segmentId}#${sample}`,
				onLog: () => {},
				maxAttempts: 2
			})
			return result.value
		}

		let current = await callOnce(buildPolishBatchPrompt(input))
		const attemptTexts: string[][] = [current]
		const fitOf = (texts: string[]): boolean[] => texts.map((t, i) => charLen(normalizeText(t)) <= polishChunks[i].budgetVi)
		let fits = fitOf(current)
		while (fits.some((f) => !f) && attemptTexts.length < POLISH_MAX_FIT_ATTEMPTS) {
			const feedback: PolishAttemptFeedback = {
				texts: current,
				overBudget: new Set(fits.flatMap((f, i) => (f ? [] : [i]))),
				attempt: attemptTexts.length
			}
			const isFinal = attemptTexts.length === POLISH_MAX_FIT_ATTEMPTS - 1
			current = await callOnce(isFinal ? buildPolishTrimPrompt(input, feedback) : buildPolishRetryPrompt(input, feedback))
			attemptTexts.push(current)
			fits = fitOf(current)
		}
		const best: string[] = polishChunks.map((chunk, i) => {
			const fitting = attemptTexts.find((texts) => charLen(normalizeText(texts[i])) <= chunk.budgetVi)
			if (fitting) return fitting[i]
			let bestText = attemptTexts[0][i]
			for (const texts of attemptTexts) {
				if (charLen(normalizeText(texts[i])) < charLen(normalizeText(bestText))) bestText = texts[i]
			}
			return bestText
		})

		const joined = normalizeText(best.join(' '))
		const flagged = check.pattern.test(joined)
		console.log(`── ${segmentId} sample ${sample}: ${flagged ? `✗ VẪN LỖI (${check.reason})` : '✓ sạch'} — ${JSON.stringify(joined)}`)
		if (flagged) fail(`${segmentId} sample ${sample}: pattern "${check.pattern.source}" vẫn khớp`)
	}
}

console.log('='.repeat(80))
if (failures > 0) {
	console.log(`TỔNG: ${failures} fail`)
	process.exit(1)
}
console.log('TỔNG: mọi sample sạch pattern lỗi')
process.exit(0)
