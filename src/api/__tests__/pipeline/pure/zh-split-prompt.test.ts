// Tests pure zh-split-prompt (build-subtitles-refactor 07 — spec ticket 03
// điểm 4): prompt LLM split `[br]` 2 phương án cho chunk overCapNoPunct — parse
// shape nghiêm + map option → word indices bằng token khớp NGUYÊN VĂN words
// (LLM xáo chữ → null → mechanical fallback). Kỳ vọng literal trên fixture
// 20-char không punct dùng được.
import { describe, expect, test } from 'bun:test'

import { chunkZhSegment } from '@api/pipeline/pure/zh-chunk'
import {
	buildZhSplitPrompt,
	parseZhSplitOptions,
	zhSplitCutsFromOption,
} from '@api/pipeline/pure/zh-split-prompt'
import type { TranscriptSegment, TranscriptWord } from '@api/pipeline/types'

const CONS = { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 }

// 19 words (20 chars incl '。' bám word cuối), words[i] = [i×0.1, (i+1)×0.1]
const makeWords = (): TranscriptWord[] => {
	const text = '原本雄浑至极的气息此刻已然变得紊乱不堪。'
	const words: TranscriptWord[] = []
	let i = 0
	for (const ch of [...text]) {
		if ('。！？…，；、：'.includes(ch)) {
			words[words.length - 1]!.punctuation = ch
			continue
		}
		words.push({ text: ch, start: i * 0.1, end: (i + 1) * 0.1, punctuation: '', confidence: 1 })
		i++
	}
	return words
}

const flaggedChunk = () => {
	const words = makeWords()
	const seg: TranscriptSegment = { id: 'seg-t', start: 0, end: 2, text: '原本雄浑至极的气息此刻已然变得紊乱不堪。', speakerId: null, words }
	const [chunk] = chunkZhSegment(seg, CONS)
	return { chunk: chunk!, words }
}

const spaced = (words: readonly TranscriptWord[]): string =>
	words.map((w) => w.text + (w.punctuation ?? '')).join(' ')

describe('buildZhSplitPrompt', () => {
	test('prompt mang nguyên văn spaced + cap + mandate cắt có nghĩa + theme + JSON shape', () => {
		const { words } = flaggedChunk()
		const prompt = buildZhSplitPrompt({ words, theme: 'Võ hiệp cổ trang' })
		expect(prompt).toContain('19 ký tự kể cả dấu câu')
		expect(prompt).toContain(spaced(words))
		expect(prompt).toContain('[br]')
		expect(prompt).toContain('ranh giới ngữ nghĩa')
		expect(prompt).toContain('Võ hiệp cổ trang')
		expect(prompt).toContain('{"option1"')
	})

	test('theme rỗng → không section Theme (defensive)', () => {
		const { words } = flaggedChunk()
		const prompt = buildZhSplitPrompt({ words, theme: '  ' })
		expect(prompt).not.toContain('Theme (tóm tắt nội dung video')
	})
})

describe('parseZhSplitOptions', () => {
	test('object {option1, option2} hợp lệ → NFC', () => {
		const out = parseZhSplitOptions({ option1: 'a'.normalize('NFD'), option2: 'b' })
		expect(out.option1).toBe('a')
		expect(out.option2).toBe('b')
	})

	test('sai shape → throw (shape-retry trong callLlmJson xử lý)', () => {
		expect(() => parseZhSplitOptions('string')).toThrow('option1')
		expect(() => parseZhSplitOptions({ option1: 'x' })).toThrow('option2')
		expect(() => parseZhSplitOptions({ option1: 'x', option2: '' })).toThrow('option2')
		expect(() => parseZhSplitOptions({ option1: '', option2: 'y' })).toThrow('option1')
	})
})

describe('zhSplitCutsFromOption — token khớp nguyên văn + word indices', () => {
	test('[br] giữa words → cut-before index tuyệt đối', () => {
		const { chunk, words } = flaggedChunk()
		const option = `${spaced(words.slice(0, 12))} [br] ${spaced(words.slice(12))}`
		expect(zhSplitCutsFromOption(option, chunk, words)).toEqual([12])
	})

	test('nhiều [br] → cuts tăng dần', () => {
		const { chunk, words } = flaggedChunk()
		const option = `${spaced(words.slice(0, 5))} [br] ${spaced(words.slice(5, 12))} [br] ${spaced(words.slice(12))}`
		expect(zhSplitCutsFromOption(option, chunk, words)).toEqual([5, 12])
	})

	test('LLM xáo chữ / thiếu / thừa token → null (không đoán mò)', () => {
		const { chunk, words } = flaggedChunk()
		expect(zhSplitCutsFromOption('lệch nguyên văn không khớp', chunk, words)).toBeNull()
		expect(zhSplitCutsFromOption(spaced(words), chunk, words)).toBeNull() // không [br]
		expect(zhSplitCutsFromOption(`${spaced(words)} thừa`, chunk, words)).toBeNull()
	})

	test('[br] đầu/cuối đoạn hoặc liền nhau → null (piece rỗng)', () => {
		const { chunk, words } = flaggedChunk()
		expect(zhSplitCutsFromOption(`[br] ${spaced(words)}`, chunk, words)).toBeNull()
		expect(zhSplitCutsFromOption(`${spaced(words)} [br]`, chunk, words)).toBeNull()
		expect(zhSplitCutsFromOption(`${spaced(words.slice(0, 5))} [br] [br] ${spaced(words.slice(5))}`, chunk, words)).toBeNull()
	})
})
