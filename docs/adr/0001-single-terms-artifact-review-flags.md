# Một artifact terms duy nhất + review flags theo project config

Termbase từng là 2 file — `terms-candidates.json` (draft do extract_terms sinh) và `terms.json` `{version, entries}` (mới tồn tại sau khi duyệt gate, version++ mỗi lần sửa). Quyết định 2026-12-13: hợp nhất thành **một** `terms.json` `{entries}` — extract_terms ghi thẳng (output stage, re-run xoá + sinh lại), duyệt hay sửa sau đó chỉ ghi đè entries; không version, không draft/approved trong file. Việc pipeline có dừng chờ duyệt ở extract_terms/build_subtitles hay không là flag review trong project config (`review.extractTerms` / `review.buildSubtitles`) — chốt lúc tạo project, mặc định bật; tắt → gate tự `approved` khi stage giữ gate done (pipeline tự chạy tiếp, nội dung vẫn xem/sửa được sau, sửa xong các bước sau tự re-run).

Vì sao: hai file là hai nguồn truth cho cùng một danh sách (bảng review sau approval từng đọc nhầm file draft cũ), còn `version` đã mất consumer từ khi state machine v2 bỏ cache key. Flag tắt phục vụ chạy hàng loạt không cần human-in-the-loop; bật là default an toàn vì entry LLM đề xuất sai sẽ bị `findTermHits` ép vào mọi câu chứa word đó — người duyệt là lưới chặn duy nhất.

## Considered Options

- Giữ 2 file candidates/terms — bỏ: lệch nguồn truth, bug UI lặp lại.
- Giữ `version` trong file — bỏ: không còn ai đọc nó; bỏ đi thì shape gọn, PATCH đồng thời là hành vi invalidation rõ (reset subtree translate).
- Flag review PATCH được sau khi tạo — bỏ: chốt lúc tạo tránh mọi edge flip giữa chừng (gate awaiting → tự approved giữa run); nhu cầu "không muốn duyệt" xử được bằng cách duyệt nhanh hoặc tạo lại project.
