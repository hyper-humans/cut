// Section Subtitles style của Settings — styling burn-in ASS cho phụ đề (font,
// size, outline, blur cạnh chữ, margin, màu) + backdrop blur (nền video mờ phía
// sau cue — sigma gblur, 0 = tắt). Lưu qua PUT subtitles.style (deep-merge
// server; constraints không đụng). Project mới materialize style lúc tạo;
// project cũ nhận giá trị default qua deep merge khi resolve — mux re-run là có
// backdrop. Dirty tracking như các section khác (compare local ↔ lần save cuối).
import { useEffect, useMemo, useState } from 'react'

import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { putGlobalConfig, type GlobalConfigData, type SubtitleStyleData } from './api-client'
import { Field, FooterStatus, SectionCard } from './settings-ui'

// Input giữ string — parse + validate lúc dirty/save (không NaN giữa chừng khi
// user đang gõ dở số).
type StyleForm = {
	fontName: string
	fontSize: string
	outline: string
	blur: string
	marginH: string
	marginV: string
	backdropBlur: string
	primaryColour: string
	outlineColour: string
}

// ASS colour &HAABBGGRR — alpha 00 = opaque (burn-in không dùng alpha chữ).
const ASS_COLOUR_RE = /^&H[0-9A-Fa-f]{8}$/

function toForm(style: SubtitleStyleData): StyleForm {
	return {
		fontName: style.fontName,
		fontSize: String(style.fontSize),
		outline: String(style.outline),
		blur: String(style.blur),
		marginH: String(style.marginH),
		marginV: String(style.marginV),
		backdropBlur: String(style.backdropBlur),
		primaryColour: style.primaryColour,
		outlineColour: style.outlineColour
	}
}

// Parse form → style hợp lệ, hoặc null khi có field sai (caller hiện problems,
// nút Save tắt).
function parseForm(form: StyleForm): SubtitleStyleData | null {
	const num = (key: keyof StyleForm, min: number, max = Number.POSITIVE_INFINITY): number | null => {
		const v = Number(form[key])
		if (form[key].trim() === '' || !Number.isFinite(v) || v < min || v > max) return null
		return v
	}
	const fontSize = num('fontSize', 1)
	const outline = num('outline', 0)
	const blur = num('blur', 0)
	const marginH = num('marginH', 0)
	const marginV = num('marginV', 0)
	const backdropBlur = num('backdropBlur', 0, 25)
	const coloursOk = ASS_COLOUR_RE.test(form.primaryColour.trim()) && ASS_COLOUR_RE.test(form.outlineColour.trim())
	if (fontSize === null || outline === null || blur === null || marginH === null || marginV === null || backdropBlur === null || !coloursOk) {
		return null
	}
	return {
		fontName: form.fontName.trim(),
		fontSize,
		outline,
		blur,
		marginH,
		marginV,
		backdropBlur,
		primaryColour: form.primaryColour.trim().toUpperCase(),
		outlineColour: form.outlineColour.trim().toUpperCase()
	}
}

function problemsOf(form: StyleForm): string[] {
	const problems: string[] = []
	const num = (key: keyof StyleForm, label: string, min: number, max = Number.POSITIVE_INFINITY) => {
		const v = Number(form[key])
		if (form[key].trim() === '' || !Number.isFinite(v) || v < min || v > max) {
			problems.push(`${label} phải là số trong [${min}, ${max === Number.POSITIVE_INFINITY ? '∞' : max}]`)
		}
	}
	num('fontSize', 'FontSize', 1)
	num('outline', 'Outline', 0)
	num('blur', 'Blur', 0)
	num('marginH', 'MarginH', 0)
	num('marginV', 'MarginV', 0)
	num('backdropBlur', 'Backdrop blur', 0, 25)
	if (!ASS_COLOUR_RE.test(form.primaryColour.trim())) problems.push('PrimaryColour phải là &H + 8 hex (vd &H00FFFFFF)')
	if (!ASS_COLOUR_RE.test(form.outlineColour.trim())) problems.push('OutlineColour phải là &H + 8 hex (vd &H00000000)')
	return problems
}

export function SubtitlesStyleSection(props: {
	value: SubtitleStyleData
	onSaved: (next: GlobalConfigData) => void
	onDirtyChange?: (dirty: boolean) => void
}) {
	const [form, setForm] = useState<StyleForm>(toForm(props.value))
	const [saving, setSaving] = useState(false)
	const [status, setStatus] = useState<{ kind: 'error' | 'success'; message: string } | null>(null)

	// Dirty = local khác lần save cuối (props.value) — JSON compare 2 vế cùng shape.
	const isDirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(toForm(props.value)), [form, props.value])

	// Báo dirty lên page (leave-guard) + xoá status "Đã lưu" cũ khi edit lại.
	useEffect(() => {
		props.onDirtyChange?.(isDirty)
		if (isDirty) setStatus(null)
	}, [isDirty, props.onDirtyChange])

	// Sync từ props CHỈ khi không dirty — section khác save không được clobber
	// edits đang dở của section này.
	useEffect(() => {
		if (isDirty) return
		setForm(toForm(props.value))
	}, [props.value, isDirty])

	const problems = problemsOf(form)
	const parsed = parseForm(form)

	const set = (key: keyof StyleForm, value: string) => setForm((prev) => ({ ...prev, [key]: value }))

	const reset = () => {
		setForm(toForm(props.value))
		setStatus(null)
	}

	const save = async () => {
		if (parsed === null || problems.length > 0 || saving || !isDirty) return
		setSaving(true)
		setStatus(null)
		try {
			const next = await putGlobalConfig({ subtitles: { style: parsed } })
			setForm(toForm(next.subtitles.style))
			props.onSaved(next)
			setStatus({ kind: 'success', message: 'Đã lưu — project mới materialize lúc tạo; project cũ nhận khi re-run mux.' })
		} catch (error) {
			setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
		} finally {
			setSaving(false)
		}
	}

	return (
		<SectionCard
			icon="solar:subtitles-linear"
			title="Subtitles style (burn-in)"
			badge={parsed?.backdropBlur === 0 ? 'backdrop: tắt' : `backdrop sigma ${form.backdropBlur}`}
			note="Style libass đè lên phụ đề burn-in (cả bản sub lẫn dub). Backdrop blur = nền video mờ phía sau cue — khối just-fit theo chữ, chỉ hiện khi có cue."
			footer={
				<>
					<FooterStatus
						status={status ?? (problems.length > 0 ? { kind: 'error', message: problems[0] } : null)}
						hint="Style này là default template — project đã materialize giữ giá trị riêng của nó."
					/>
					<div className="flex shrink-0 items-center gap-2">
						{isDirty && (
							<Button variant="secondary" onClick={reset} disabled={saving}>
								Hoàn tác
							</Button>
						)}
						<Button onClick={() => void save()} disabled={saving || problems.length > 0 || !isDirty}>
							{saving ? 'Đang lưu…' : 'Lưu thay đổi'}
						</Button>
					</div>
				</>
			}
		>
			<div className="grid grid-cols-3 gap-3">
				<Field label="Font name" hint="Rỗng = libass chọn system font" className="col-span-3">
					<Input
						value={form.fontName}
						onChange={(e) => set('fontName', e.target.value)}
						placeholder="DejaVu Sans / Arial…"
						className="font-mono text-[12px]"
					/>
				</Field>
				<Field label="Font size">
					<Input type="number" min={1} value={form.fontSize} onChange={(e) => set('fontSize', e.target.value)} />
				</Field>
				<Field label="Outline">
					<Input type="number" min={0} value={form.outline} onChange={(e) => set('outline', e.target.value)} />
				</Field>
				<Field label="Blur cạnh chữ" hint="Làm mềm viền glyph">
					<Input type="number" min={0} value={form.blur} onChange={(e) => set('blur', e.target.value)} />
				</Field>
				<Field label="MarginH" hint="Cách 2 cạnh trái/phải">
					<Input type="number" min={0} value={form.marginH} onChange={(e) => set('marginH', e.target.value)} />
				</Field>
				<Field label="MarginV" hint="Cách đáy màn hình">
					<Input type="number" min={0} value={form.marginV} onChange={(e) => set('marginV', e.target.value)} />
				</Field>
				<Field label="Backdrop blur" hint="0 = tắt · tối đa 25">
					<Input type="number" min={0} max={25} value={form.backdropBlur} onChange={(e) => set('backdropBlur', e.target.value)} />
				</Field>
			</div>
			<div className="grid grid-cols-2 gap-3">
				<Field label="PrimaryColour" hint="&HAABBGGRR — chữ">
					<Input value={form.primaryColour} onChange={(e) => set('primaryColour', e.target.value)} placeholder="&H00FFFFFF" className="font-mono text-[12px]" />
				</Field>
				<Field label="OutlineColour" hint="&HAABBGGRR — viền">
					<Input value={form.outlineColour} onChange={(e) => set('outlineColour', e.target.value)} placeholder="&H00000000" className="font-mono text-[12px]" />
				</Field>
			</div>
		</SectionCard>
	)
}
