// Tests GET /api/config/piper-voices — catalog PiperHub qua pipertts (deep
// import piperhub). Network seam: mock globalThis.fetch trả fixture models.json
// (cùng rule với transcribe.test.ts — external HTTP qua mock, không đụng
// GitHub raw thật). clearPiperHubCache giữa các test — pipertts cache
// in-memory catalog (fetchPiperHubModels).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { clearPiperHubCache } from 'pipertts/dist/piperhub'

import { api } from '@api/index'
import { listPiperVoiceCatalog } from '@api/config/piper-voices'

// Fixture shape piper-bank models.json (rút gọn từ PiperHubModelEntry)
const CATALOG = [
	{
		slug: 'doanhdoanh-vietnamese-vi-nmh19xx',
		name: 'Doanh Doanh — Vietnamese Medium Voice',
		repo: 'rhasspy/piper-voices',
		onnx: 'vi/vi_VN/doanhdoanh/medium/doanhdoanh-vietnamese-vi-nmh19xx.onnx',
		json: 'vi/vi_VN/doanhdoanh/medium/doanhdoanh-vietnamese-vi-nmh19xx.onnx.json',
		quality: 'medium',
		lang: 'vi',
		langName: 'Vietnamese',
		voices: 1,
		sampleRate: 22050,
		usable: true
	},
	{
		slug: 'glados-french-medium-voice',
		name: 'GLaDOS - French Medium Voice',
		repo: 'some/glados',
		onnx: 'fr_FR-glados_fr-medium.onnx',
		json: 'fr_FR-glados_fr-medium.onnx.json',
		quality: 'medium',
		lang: 'fr',
		voices: 1,
		usable: true
	},
	{
		slug: 'broken-voice',
		name: 'Broken Voice (files missing)',
		repo: 'some/broken',
		onnx: 'x.onnx',
		json: 'x.onnx.json',
		lang: 'vi',
		usable: false
	},
	{
		slug: 'piper-plus-voice',
		name: 'Piper Plus Voice (forked runtime)',
		repo: 'some/plus',
		onnx: 'p.onnx',
		json: 'p.onnx.json',
		lang: 'vi',
		usable: true,
		piperPlus: true
	}
]

const ORIGINAL_FETCH = globalThis.fetch

function mockCatalogFetch(): void {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		if (url.includes('piper-bank') && url.includes('models.json')) {
			return new Response(JSON.stringify(CATALOG), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		return new Response('mock không có route', { status: 404 })
	}) as typeof fetch
}

function mockNetworkDown(): void {
	globalThis.fetch = (async () => {
		throw new Error('network down')
	}) as unknown as typeof fetch
}

beforeEach(() => {
	clearPiperHubCache()
})

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH
	clearPiperHubCache()
})

describe('listPiperVoiceCatalog — service', () => {
	test('không language → toàn catalog, id hub:<slug>, cờ usable/piperPlus đúng', async () => {
		mockCatalogFetch()
		const items = await listPiperVoiceCatalog(undefined)
		expect(items).toHaveLength(4)
		expect(items.find((i) => i.slug === 'doanhdoanh-vietnamese-vi-nmh19xx')).toMatchObject({
			id: 'hub:doanhdoanh-vietnamese-vi-nmh19xx',
			name: 'Doanh Doanh — Vietnamese Medium Voice',
			lang: 'vi',
			quality: 'medium',
			numSpeakers: 1,
			sampleRate: 22050,
			usable: true,
			piperPlus: false
		})
		// usable=false → cờ false (UI đẩy xuống cuối, disable nút thêm)
		expect(items.find((i) => i.slug === 'broken-voice')?.usable).toBe(false)
		expect(items.find((i) => i.slug === 'piper-plus-voice')?.piperPlus).toBe(true)
	})

	test('language=vi → chỉ entries vi (broken + piperPlus vẫn vào — UI tự đánh dấu)', async () => {
		mockCatalogFetch()
		const items = await listPiperVoiceCatalog('vi')
		expect(items.map((i) => i.slug).sort()).toEqual(['broken-voice', 'doanhdoanh-vietnamese-vi-nmh19xx', 'piper-plus-voice'])
	})

	test('network hỏng → throw (route chuyển 502)', async () => {
		mockNetworkDown()
		expect(listPiperVoiceCatalog('vi')).rejects.toThrow('network down')
	})
})

describe('GET /api/config/piper-voices — route', () => {
	test('200 {voices, count}; ?language lọc; 502 khi network hỏng', async () => {
		mockCatalogFetch()
		const res = await api.handle(new Request('http://localhost/api/config/piper-voices?language=vi'))
		expect(res.status).toBe(200)
		const data = (await res.json()) as { voices: Array<{ id: string }>; count: number }
		expect(data.count).toBe(3)
		expect(data.voices[0]?.id).toContain('hub:')

		const resAll = await api.handle(new Request('http://localhost/api/config/piper-voices'))
		expect(resAll.status).toBe(200)
		expect(((await resAll.json()) as { count: number }).count).toBe(4)

		mockNetworkDown()
		clearPiperHubCache()
		const resFail = await api.handle(new Request('http://localhost/api/config/piper-voices'))
		expect(resFail.status).toBe(502)
		const err = (await resFail.json()) as { error: string }
		expect(err.error).toContain('network down')
	})
})
