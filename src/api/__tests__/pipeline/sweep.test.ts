import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates } from '../../../db/schema'
import { sweepInterruptedStages } from '@api/pipeline/sweep'

// DB dev dùng chung — chỉ cleanup rows mình tạo (cascade qua projects)
let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-sweep-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-sw-${crypto.randomUUID().slice(0, 8)}-`
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function createProject(): Promise<string> {
	const [row] = await db.insert(projects).values({ name: `${runPrefix}p` }).returning()
	projectRowIds.push(row.id)
	await mkdir(path.join(tempDir, row.id), { recursive: true })
	return row.id
}

async function setRunning(pid: string, stageId: string, pidOrNull: number | null): Promise<void> {
	await db.insert(stageStates).values({ projectId: pid, stageId, status: 'running', pid: pidOrNull }).onConflictDoUpdate({
		target: [stageStates.projectId, stageStates.stageId],
		set: { status: 'running', pid: pidOrNull, updatedAt: new Date() }
	})
}

// Spawn 1 process sống lâu (sleep) → trả pid; killProcess dọn sau test
async function spawnSleeper(): Promise<{ pid: number; kill: () => Promise<void> }> {
	const child = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' })
	return {
		pid: child.pid,
		kill: async () => {
			child.kill('SIGKILL')
			await child.exited
		}
	}
}

async function spawnQuickExit(): Promise<number> {
	const child = Bun.spawn(['true'])
	await child.exited
	return child.pid // chắc chắn đã chết
}

describe('sweepInterruptedStages', () => {
	test('không có row running → sweep 0, không đụng gì', async () => {
		expect(await sweepInterruptedStages()).toBe(0)
	})

	test('row running pid chết → failed phase interrupted + error file đúng shape', async () => {
		const pid = await createProject()
		const deadPid = await spawnQuickExit()
		await setRunning(pid, 'transcribe', deadPid)

		const swept = await sweepInterruptedStages()
		expect(swept).toBe(1)

		const [row] = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		expect(row.status).toBe('failed')
		expect(row.phase).toBe('interrupted')
		expect(row.pid).toBeNull()

		const errFile = path.join(tempDir, pid, 'errors', 'transcribe.json')
		expect(await Bun.file(errFile).exists()).toBe(true)
		const err = (await Bun.file(errFile).json()) as {
			stage: string
			phase: string
			message: string
			detail: { stageId: string }
			failedAt: string
		}
		expect(err.stage).toBe('transcribe')
		expect(err.phase).toBe('interrupted')
		expect(err.message).toBe('server restarted mid-run')
		expect(err.detail.stageId).toBe('transcribe')
		expect(typeof err.failedAt).toBe('string')
	})

	test('row running pid null → vẫn interrupted (không có gì để kill)', async () => {
		const pid = await createProject()
		await setRunning(pid, 'demux', null)
		expect(await sweepInterruptedStages()).toBe(1)
		const [row] = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		expect(row.status).toBe('failed')
		expect(row.phase).toBe('interrupted')
	})

	test('row running pid CÒN SỐNG → SIGTERM (process chết) rồi mới mark failed', async () => {
		const pid = await createProject()
		const sleeper = await spawnSleeper()
		try {
			await setRunning(pid, 'separate', sleeper.pid)
			// sweep phải kill sleeper — chờ tối đa 6s (SIGTERM → 5s → SIGKILL)
			const swept = await Promise.race([
				sweepInterruptedStages(),
				Bun.sleep(6000).then(() => -1)
			])
			expect(swept).toBe(1)

			// sleeper đã chết do sweep (SIGTERM kết thúc sleep trên unix)
			const exited = await Promise.race([sleeper.kill().then(() => true), Bun.sleep(2000).then(() => false)])
			expect(exited).toBe(true)

			const [row] = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(row.status).toBe('failed')
			expect(row.phase).toBe('interrupted')
		} finally {
			await sleeper.kill() // safety net
		}
	}, 12000)

	test('status khác running (done/failed) → sweep không đụng', async () => {
		const pid = await createProject()
		await db
			.insert(stageStates)
			.values({ projectId: pid, stageId: 'mux_sub', status: 'done' })
			.onConflictDoNothing()
		expect(await sweepInterruptedStages()).toBe(0)
		const [row] = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		expect(row.status).toBe('done')
	})

	test('nhiều row running cùng lúc (khác project) → sweep tất cả', async () => {
		const p1 = await createProject()
		const p2 = await createProject()
		const dead1 = await spawnQuickExit()
		const dead2 = await spawnQuickExit()
		await setRunning(p1, 'demux', dead1)
		await setRunning(p2, 'translate', dead2)
		expect(await sweepInterruptedStages()).toBe(2)
		const rows1 = await db
			.select()
			.from(stageStates)
			.where(and(eq(stageStates.projectId, p1), eq(stageStates.stageId, 'demux')))
		expect(rows1[0]?.status).toBe('failed')
		const rows2 = await db
			.select()
			.from(stageStates)
			.where(and(eq(stageStates.projectId, p2), eq(stageStates.stageId, 'translate')))
		expect(rows2[0]?.status).toBe('failed')
	})
})
