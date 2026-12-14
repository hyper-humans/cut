// Pure split câu ZH thành pieces KHÔNG dấu + danh sách mark theo thứ tự — nền
// của Option B split-first (literal-fidelity 03): punctuation thuộc CODE, LLM
// không emit dấu nào cả. Pattern học từ VideoLingo split step (ticket 01 —
// biến dấu câu thành cấu trúc trước khi LLM thấy text; "LLM propose — code áp")
// nhưng khắt khe hơn: mapping dấu 1:1 (ticket 02) do code áp lúc ghép, gate
// chặn mọi mark trong literal piece. Không đụng zh-chunk.ts (vùng runtime
// subtitles, có timeline) — module này split theo TEXT thuần cho translate.
// NFC chuẩn hoá đầu vào (đồng bộ charLen của line-split + parsePolishChunks).

// ── Mapping dấu câu 1:1 (literal-fidelity 02 — user chốt) ───────────────────

export const ZH_VI_MARK_MAP: Readonly<Record<string, string>> = {
	'，': ',',
	'、': ',',
	'。': '.',
	'？': '?',
	'！': '!',
	'；': ';',
	'：': ':',
	'…': '…'
}

// Mark clause — cũng là điểm tách piece. Runs liên tiếp ('？！', '……') gộp
// thành 1 boundary nhiều ký tự, map lần lượt từng ký tự lúc ghép.
export const ZH_CLAUSE_MARKS = new Set(Object.keys(ZH_VI_MARK_MAP))

// Marks cấm trong literal piece — bao cả marks nguồn (ZH lẫn bản map VI/ASCII)
// lẫn mọi dấu câu Việt/Châu Âu/dấu bổ trợ: piece đưa LLM không dấu, literal
// về cũng không được LLM tự gắn dấu nào (gate translate gọi findForbiddenMark).
export const PIECE_FORBIDDEN_MARKS = new Set([
	...ZH_CLAUSE_MARKS,
	',',
	'.',
	'?',
	'!',
	';',
	':',
	'-',
	'–',
	'—',
	'"',
	"'",
	'(',
	')',
	'«',
	'»',
	'「',
	'」',
	'『',
	'』',
	'《',
	'》',
	'（',
	'）',
	'·',
	'・'
])

export interface ZhClauseSplit {
	// Pieces không dấu (NFC + trim, không piece rỗng). pieces.length ===
	// marks.length (câu kết thúc bằng dấu) HOẶC marks.length + 1 (câu không
	// dấu cuối — ASR cắt). marks[i] đứng giữa pieces[i] và pieces[i+1]; run
	// cuối cùng đứng SAU pieces cuối (dấu cuối câu).
	pieces: string[]
	marks: string[]
}

// Tách text thành {pieces, marks} — null khi text rỗng/rỗng sau trim hoặc BẮT
// ĐẦU bằng mark (piece đầu sẽ rỗng — ASR không sinh text dạng này; caller HALT
// với segment id thay vì dịch một piece rỗng).
export function splitZhClauses(text: string): ZhClauseSplit | null {
	const chars = [...text.normalize('NFC')]
	const pieces: string[] = []
	const marks: string[] = []
	let buffer = ''
	for (const ch of chars) {
		if (ZH_CLAUSE_MARKS.has(ch)) {
			const piece = buffer.trim()
			if (piece.length > 0) {
				pieces.push(piece)
				marks.push(ch)
			} else if (marks.length > 0) {
				// run dấu liên tiếp ('？！', '……。') — gộp vào boundary vừa mở
				marks[marks.length - 1] += ch
			} else {
				return null // text bắt đầu bằng dấu — không có piece nào đứng trước
			}
			buffer = ''
			continue
		}
		buffer += ch
	}
	const last = buffer.trim()
	if (last.length > 0) pieces.push(last)
	if (pieces.length === 0) return null // text rỗng / chỉ toàn dấu giữa trống
	return { pieces, marks }
}

// Map 1 run dấu (một boundary, có thể nhiều ký tự '？！') → chuỗi mark VI.
// Mark lạ → throw (invariant nội bộ: marks chỉ sinh từ ZH_CLAUSE_MARKS).
export function mapMarkRun(run: string): string {
	let out = ''
	for (const ch of run) {
		const mapped = ZH_VI_MARK_MAP[ch]
		if (mapped === undefined) throw new Error(`mark lạ không có trong bảng mapping: '${ch}'`)
		out += mapped
	}
	return out
}

// Ghép pieces + insert dấu đã map (ticket 02) — spacing kiểu Việt: 1 space
// SAU mark (không space cuối chuỗi). marks.length ∈ {pieces.length,
// pieces.length − 1} là invariant của splitZhClauses; lệch → throw (caller
// ghép sai thứ tự pieces/marks là bug code, không phải dữ liệu).
export function joinLiteralPieces(pieces: readonly string[], marks: readonly string[]): string {
	if (pieces.length === 0) throw new Error('joinLiteralPieces: pieces rỗng')
	if (marks.length !== pieces.length && marks.length !== pieces.length - 1) {
		throw new Error(
			`joinLiteralPieces: lệch contract pieces/marks — ${pieces.length} pieces vs ${marks.length} marks`
		)
	}
	let out = pieces[0]
	for (let i = 0; i < marks.length; i++) {
		out += mapMarkRun(marks[i])
		if (i + 1 < pieces.length) out += ` ${pieces[i + 1]}`
	}
	return out.trimEnd()
}

// Chuẩn hoá literal piece từ LLM: NFC + gộp whitespace + trim — hygiene
// whitespace thôi, KHÔNG đụng dấu (mark trong piece là fail của gate, không
// phải chuyện sửa lặng lẽ).
export function normalizePieceLiteral(text: string): string {
	return text.normalize('NFC').replace(/\s+/g, ' ').trim()
}

// Mark đầu tiên tìm thấy trong piece literal (gate) — null nếu sạch dấu.
export function findForbiddenMark(text: string): string | null {
	for (const ch of text.normalize('NFC')) {
		if (PIECE_FORBIDDEN_MARKS.has(ch)) return ch
	}
	return null
}
