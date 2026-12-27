---
# pkm-vfaa
title: FailedHealthCheck (filter_too_much) in test_accepted_options_round_trip_to_their_normal_form
status: completed
type: bug
priority: normal
created_at: 2026-12-27T00:21:16Z
updated_at: 2026-12-27T00:28:51Z
---

A full server run failed once with `FailedHealthCheck: ... 9 inputs were generated successfully, while 50 inputs were filtered out` in `server/tests/test_macro_options.py::test_accepted_options_round_trip_to_their_normal_form`. It passes when run alone.


## Summary of Changes

**Symptom.** A full server run failed with `FailedHealthCheck: ... 9 inputs were generated successfully, while 50 inputs were filtered out` in `test_accepted_options_round_trip_to_their_normal_form`.

**Cause.** The test drew option values from an alphabet that held every refused character, then discarded refused options with `assume`. Only about a fifth of its draws were accepted as it ran, so an unlucky start could trip the health check. The accepted ones were mostly short or blank, so few held a colon, a comma or padding.

**Fix.** The generator builds only accepted values: no refused character, and no doubled bracket. Nothing is discarded, and the test asserts that such options are accepted. It draws padding, tabs, colons, quotes and single brackets, and commas in filters and sort names. A new property puts each refused mark anywhere in a filter, a sort name or a column, and expects the refusal to name it. The round trip also checks that options and their normal form write the same text, which the old test missed.

No other test in `server/tests` uses `assume`. The two that use a Hypothesis `.filter` keep most of their draws and are unchanged. No product code or documented rule changed.
