// UI primitive: Input văn bản (Phase C — user-mandated convention). Dumb,
// spread input props; width/đặc thù khác để qua className ở nơi gọi. Style
// đồng bộ ngôn ngữ UI mẫu "hypercreator": rounded-lg, focus viền indigo +
// ring indigo mềm (ring-indigo-100).
import type { InputHTMLAttributes } from 'react'

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
	const { className, type = 'text', ...rest } = props
	return (
		<input
			type={type}
			className={[
				'w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900',
				'placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none',
				className
			]
				.filter(Boolean)
				.join(' ')}
			{...rest}
		/>
	)
}
