# 05 — Implement split-first translate + re-run 833893c4

Type: task
Status: claimed

## Question

Không phải decision — ticket thực thi theo chỉ đạo user sau khi 02/03/04 resolve:

1. Pure module split ZH (pieces + marks, rejoin + mapping 1:1) + tests — đặt theo `docs/architecture.md`
2. Rework `translate.ts`: prompt pieces + origin-echo + parse gate (count/echo/zero-mark) + rejoin — giữ schema translation.json, 1 call/segment
3. Update tests translate stage + chạy full suite
4. Re-run translate cho project `833893c4` (kéo invalidate downstream theo chain hiện có)
5. Verify bằng bộ kiểm định punctuation — mục tiêu 124/124 sequence khớp, 0 mark lạ; đối chiếu bằng mắt seg-001 ("Sát Ý Quy Nhất"), seg-028/090/082 (meaning drift)

## Answer

(đang thực hiện)
