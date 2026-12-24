---
# pkm-gqr8
title: The assistant cannot save a note that is only a JSON object, a list or null
status: todo
type: bug
created_at: 2026-12-24T13:46:00Z
updated_at: 2026-12-24T13:46:00Z
---

When the whole text the assistant passes to save_note is a JSON object, a JSON list or the word null, the MCP argument model decodes it before the tool sees it, so the approval gate refuses the write. The refusal message does not say why.

Found while reviewing the approval card. It is older than the todo topics.

- [ ] Such a text is saved as written, or the refusal says what is wrong and what to do
- [ ] A test through the gate for each of the three
