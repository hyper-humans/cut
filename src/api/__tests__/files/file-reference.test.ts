import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'bun:test'

import { isFileReferenced } from '@api/files/file-reference'

// Interface contract (Q10): v1 luôn trả false — sau này service tham chiếu
// thật ra đời chỉ thay logic bên trong, interface giữ nguyên.
describe('isFileReferenced', () => {
	test('v1 luôn trả false cho bất kỳ fileId nào', async () => {
		expect(await isFileReferenced(randomUUID())).toBe(false)
	})
})
