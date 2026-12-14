// UI primitive: Select (dùng chéo settings + projects right-panel — dumb
// primitive theo convention components/ui). Style đồng bộ Input: rounded-lg,
// focus viền indigo + ring indigo mềm; caller thêm className riêng (width,
// font-mono cho giá trị kỹ thuật…).
import type { SelectHTMLAttributes } from 'react'

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
	const { className, children, ...rest } = props
	return (
		<select
			className={[
				'w-full cursor-pointer appearance-none rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900',
				'bg-[url("data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2212%22%20height%3D%2212%22%20viewBox%3D%220%200%2024%2024%22%3E%3Cpath%20fill%3D%22none%22%20stroke%3D%22%2364748b%22%20stroke-width%3D%222%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20d%3D%22m6%209%206%206%206-6%22%2F%3E%3C%2Fsvg%3E")] bg-[length:12px_12px] bg-[position:right_10px_center] bg-no-repeat pr-7',
				'focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60',
				className
			]
				.filter(Boolean)
				.join(' ')}
			{...rest}
		>
			{children}
		</select>
	)
}
