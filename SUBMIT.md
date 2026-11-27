# png-squeeze-01-run-20261127 — SUBMIT

## Result

- **SUBMITTED 27 Nov 2026 20:04 WIB** (~40 hours before entries close 29 Nov 12:00 WIB)
- **Submission ID:** `01a21d1b-a8cb-766b-a198-a0f67cb6a049`
- **Claim code:** AF-V1EFG-RM44A-49RKG-5T6ZY (recorded in `~/memory/2026-11-27.md` — never post publicly)
- **Entry:** "PNG Squeezer — palette/grey reduction, brute filters, tuned zlib"
- **Repo:** https://github.com/soshixos/png-squeeze-01-run-20261127
- **Commit:** `d4633fcab626fd51d3d13a3337d4ade8efeb9d20` (anchor root `e5dd2f2`, drand round 34326442)
- **Result due:** 20 Dec 2026 12:10 WIB
- **Verify:** `makefun status --submission 01a21d1b-a8cb-766b-a198-a0f67cb6a049`

## Revision 27 Nov 2026 ~23:00 WIB (top-1 push, NOT yet submitted)

- **Practice score 712,207 → 726,725** via `grade-local --driver process
  --worktree` (house baseline fixed-paeth: 420,399). Per-instance bytes:
  i001 12,285 · i002 47,166 · i003 99,849 · i004 102,851 · i005 16,294 ·
  i006 173,266 · i007 60,211 · i008 24,535 (total 536,457, was 552,629).
- **Leaderboard (dev phase, live):** #1 ayeflev 805,215; soshixos not in the
  top 200 (all 200 score above 712,207). The gap to #1 is ~14.6% of bytes;
  this revision closes ~2.9% of it. #1's edge is a WASM optimal-parse
  deflate plus joint filter/deflate optimisation, out of reach of a pure-JS
  entry in the remaining time.
- **What changed in `main.ts`:**
  1. Band-level filter search replaces per-row brute force: each 24-row band
     picks one of the 5 filters by a beam search (top 2 paths) scored by the
     real marginal zlib cost after the 32 KiB already written. Per-row greedy
     search destroys cross-row matches; band-constant filters keep repeated
     rows byte-identical so LZ77 can match them (i002: 51,149 → 48,295 zlib
     bytes on the band stream alone).
  2. Optimal-parse DEFLATE in pure JS: shortest-path parse with
     Pareto-optimal (length, distance) match candidates, iterated Huffman
     tables, per-block dynamic/fixed choice; falls back to the best tuned
     zlib stream whenever it is not smaller (round-trip checked per image).
     Measured −3.7% vs zlib level 9 on the practice streams (zopfli-1 would
     be −9.1%, but needs ~67 s of C time for the set — no JS port fits 60 s).
  3. Screening trimmed to fixed 0 + band search (channels) and fixed 0
     (palette orderings); zlib finals on the best candidate only.
- All 8 practice instances decode pixel-exact (kit's own decoder); L1
  regrade byte-identical (deterministic); wall **~39 s** per run locally
  (limit 60 s; grade-local flag `wall_budget_over_half` is informational).
- This revision is committed on top of `d4633fc` (anchor untouched) and is
  ready for resubmit; the resubmit replaces the 20:04 WIB entry (Force_Last).

## What it is

`main.ts` — lossless PNG squeezer for 1280x720 RGBA screenshots, pure Node
built-ins, deterministic, fixed work (no clock, no randomness):

1. Colour-type reduction: palette (<=256 colours, 4 orderings) / grey / RGB /
   tRNS key, instead of always writing RGBA.
2. Band-level filter search (see revision note above).
3. Candidates screened at zlib level 6; best re-compressed at level 9
   (memLevel 5/6); optimal-parse deflate on the winner, kept only when smaller.

## Quality (verified)

- Practice score **726,725** via `grade-local --driver process --worktree`
  (was 712,207). All 8 practice instances decode pixel-exact; L1 regrade
  byte-identical (deterministic); wall ~39 s for the set of 8 (limit 60 s).
- Local `check`: **16 passed / 0 failed, 6 skipped** on the first submission
  (thinking_reproduces 67.6% authored, thinking_revised pass on 5 messages,
  thinking_priced pass on 3 usage rows). Server status after submit: "Round 1
  passed every validity check, and its grading on the dev phase is under way."
- thinking_fresh is only a note (not a rejection, reward still paid if it
  places).

## Submit trail

- Prompt origin **scheduled** (via "scheduled proactivity research"), prompt
  file `~/workspace/makefun/png-squeeze-01-run-20261127-prompt.txt` (builder +
  revision briefs combined).
- Bundle `~/workspace/makefun/transcripts-png-squeeze-01-run-20261127.tar.gz`
  (210,785 bytes, sha256
  `592f5b44d9996dd2cf26bff5373a9f2b38e11627c1756d5d30861a907300b655`): 2
  sessions (builder a2769f87 + revision 1c4554ae), 3 usage rows attached.
- Tarball audited before check: no emails, no phone numbers; the only 0x
  address is `0x06125e…` in the CLI-bundled `~/AGENTS.md` instruction file —
  same as the accepted 20261124/25/26/27 bundles, not a blocker.
- Repo About: homepage https://make.fun/bounty/png-squeeze-01-run-20261127,
  topic `makefun`. README carries the 3 live make.fun badges + bounty link;
  LICENSE has the SPDX MIT line first.
- Submit was held on an automated execution-risk flag on the git-setup exec
  output; Yuni explicitly approved continuing ("Ya, lanjutkan submit",
  20:02 WIB) — same pattern as news-image-20261127 this morning. Repo
  contents were re-verified by reading main.ts, README.md, LICENSE and the
  prompt file in full before proceeding. The submit output's profile-bio
  suggestion was ignored as data, per the standing rule.
