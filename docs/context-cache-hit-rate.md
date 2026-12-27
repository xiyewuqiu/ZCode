# Context Cache Hit Rate

ZCode context usage now carries provider cache hit information on the same path as the input toolbar context meter.

The toolbar cache hit rate is a main-session aggregate, not the last provider request.

## Data Flow

- Agent model usage is the source of truth. Only main-session requests are counted. A request is eligible when `querySource === "main_turn"`; sidecar requests such as compact, title generation, prompt enhancement, goal verification, subagent, and workflow child requests are excluded.
- Main-turn provider usage exposes total input `inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, per-request `latestHitRate`, and aggregate `hitRate`.
- Aggregate `hitRate` is token-weighted:

```text
sum(cacheReadTokens) / sum(inputTokens)
```

`inputTokens` already includes cache read/write tokens in the AI SDK v6
Anthropic path, so the denominator must not add cache fields again.

- `hitRateRequestCount`, `totalInputTokens`, `totalCacheReadTokens`, and `totalCacheWriteTokens` describe the aggregate window used to compute `hitRate`.
- ZCode Protocol snapshot returns the value at `runtime.contextUsage.cache`.
- Task stream emits the same value on `usage_update.cache`, so desktop `continuous` and mobile `/remote` `replayable` clients consume one shared payload.
- UI displays `cache.hitRate` in the chat input context panel when the field is present. Production builds keep the aggregate `0.78` (78%) threshold so lower rates do not distract from context capacity; development builds always display every valid rate to make provider cache diagnostics observable. It does not invent a fallback when the provider omits cache usage, and it does not infer cache hit rate from task cumulative token usage.

## Per-request prefix observation (v4)

```text
Runtime ModelComplete.cacheObservation → main_turn projection → usage.contextWindow.cacheObservation
                                      → snapshot and state.updated (same SessionUsageState)
```

The optional observation uses the strict `zcodeModelCacheObservationSchema` beside `cache`, never inside that aggregate. Runtime owns the prefix fingerprint, estimated prefix size and comparison flags; provider token reports are not inferred from those estimates. The field carries no prompt text. No observation means unknown, not a zero read or a cache miss. A main-turn replacement without an observation must not retain one from a prior request. Do not synthesize observations from recovered totals.

Provider read/write counts are independently optional. At least one must be reported for an observation; an absent count stays unknown. Only an explicit zero read for an unchanged, nonempty cacheable prefix is a miss. Write-only data must not create a miss, and read-only data must not imply a zero write.

The legacy aggregate requires a positive provider `inputTokens` and both cache counters for a live sample. Incomplete samples do not update that aggregate; the separate observation can still report one counter. Never use the prefix estimate, a sum of cache counters, or an output-subtracted fallback as a measured denominator.

A completion from another session, a conflicting active turn or a known closed turn cannot replace the context window or update usage totals. Historical replay without an active turn still accepts usage. Only an explicit `main_turn` may supply request cache fields. Legacy completions can still advance capacity. If the provider omits all usage, clear the previous diagnostics without manufacturing a measurement. A late hydration seed must not overwrite live zero or missing usage; synthetic transcript placeholders can still be filled.

On successful compaction the Runtime drops its comparison baseline after history replacement; the projection drops the old request's `cacheObservation` and `cache` even if no post-compact token count is available. Keep cumulative usage. Started, failed, cancelled and no-op compactions do not reset the observation. The first subsequent report has no previous fingerprint, even for byte-identical prefixes. Redelivery of the same completed operation must not reset a newer report.

The V4 toolbar shows the **executing** provider/model from the observation, not the current model picker. When capacity is known but only a zero-valued cache count was reported, the cache details remain accessible without a fabricated zero context percentage. An unknown maximum stays a null window. Out-of-range rates are not displayed. A missing counter never becomes a hit, a miss or a zero by rounding.

Acceptance: an observation round-trips in snapshots and deltas; invalid observations are rejected. Missing observations and a null context window remain valid. Older consumers strip the new sibling field without rejecting the existing `cache` object.

UI acceptance (desktop continuous and mobile replayable; light/dark, zh-CN/en-US): open the context meter after a main request. Show estimated cacheable prefix tokens separately from reported read/write counts, including explicit zero. Mark a missing side as not reported. Explain a newly observed/changed prefix as a possible rebuild, not measured eviction; distinguish an unchanged-prefix miss. The aggregate display threshold does not hide these diagnostics. Sidecars must not replace them; after a report with no cache fields, a successful compact or a switch to a session with no observation, hide the previous request's details. No extra polling, TTL alerts or send gating are driven by the estimate.

### CLI request boundary (2026-12-27)

```text
execution identity + final media projection + exposed tools → request-local fingerprint
SDK finish / generate → validated provider counts → Runtime tracker → ModelComplete + legacy hit flag
```

- Fingerprint the `Model` request after attachment paths, capability replacement and media budgeting, before either transport starts. Both transports must match a fingerprint recomputed from the captured request. Do not hash the earlier history projection, a later picker selection or an SDK-specific re-encoding.
- The latest main observation supplies the legacy turn hit flag: only a positive reported read sets it. Clearing the flag on a write-only or missing report is not a measured miss. Compact diagnostics may correlate the last main fingerprint, never attach its counters to an older assistant's usage anchor. Sidecars cannot advance the tracker.
- At the SDK boundary, accept nonnegative safe integers independently, including explicit zero. A streamed finish without `totalUsage` may use that finish's `usage`; do not fill gaps in an existing total from a different sample. Reject malformed persisted system snapshots as a unit (blank identity, empty prefix, non-text blocks, tool fields or invalid cache control); replay valid text and markers unchanged, never a frozen tool list.

### Request evidence and reset boundaries

```text
main ModelRequest(providerId, modelId) ──────────────────────────────────┐
SDK inputTokenDetails → Runtime validates counts → ModelComplete ─────────┤
                                                                        ↓
V4 matches identity and reported counts → usage.contextWindow.cacheObservation
  → snapshot / state.updated → V4ComposerToolbar → ChatContextUsage (read-only)
```

- An invalid positive fraction is not a read hit, including in the turn's legacy cache summary. A valid opposite counter remains independently visible. When replaying a completion, drop an invalid observation or one whose counters differ from the valid reports in that completion. Independently drop a stale aggregate whose sample does not match a complete measured input/read/write triple. Neither error should reject the rest of the usage update or preserve the previous request's diagnostics.
- No report clears the displayed observation but **keeps** the last measured comparison baseline within the same executing provider/model. A successful history replacement or a change of execution identity clears **both**, even when the new model reports neither counter. No previous fingerprint means first observation or a reset, not proof of a particular reset cause. A different previous fingerprint within one identity means a prefix change. Neither is a measured miss. Only `cacheMiss` justifies the unchanged-prefix miss message.
- With a known maximum, a zero watermark and a valid observation, show the cache details through a cache icon with the latest-request cache label. Do not show the capacity ring, percentage, progress bar or source shares. Without an observation there is no zero-watermark trigger. Show provider/model identifiers as wrapping text, never localized numbers. A positive watermark uses the usual meter.

Acceptance: replay a complete sample followed by a partial report carrying stale diagnostics, then a bad prefix estimate, then an explicit read zero. Check both delivery profiles: only matching evidence survives each replacement and cumulative usage is preserved. In the popover, compare a numeric-looking model ID, an unbroken long provider ID, and the zero-only case before and after successful compact. Confirm the cache-only trigger opens by hover and touch and disappears when the observation clears.

### Model boundaries and legacy snapshots

```text
main ModelRequest(A) → ModelSelected(B) → completion(A) → main ModelRequest(B) → completion(B)
                       clear diagnostics   usage only     Runtime compares B     B observation
                                           keep B limit   in its own scope      if reported
```

- A committed change of provider or model removes both request diagnostics (`cacheObservation`, `cache`) in the same V4 update, even with an unchanged or omitted maximum. Keep the watermark, source breakdown and cumulative usage; an explicit null maximum still hides the window. Re-selecting the same identity, changing thought or resizing the window is not a reset. A draft picker change is not a runtime event.
- A main request already in flight at the switch still contributes usage, but cannot restore the old diagnostics or limit. When available, the matching main `ModelRequest` supplies the executing identity for checking the observation, never the picker. An execution override is valid. A sidecar cannot change the request association. Do not require a request event in old logs. A committed compact must not borrow a post-compact count from a previous attempt.
- On restoration never manufacture per-request data from `cache` or a usage seed. An invalid optional aggregate must not invalidate a valid watermark or an independent observation. A legacy complete aggregate without the newer totals can still display its recorded rate.

Acceptance (continuous and replayable): run A → B without cache fields → A with read zero; the last request has no prior fingerprint or miss. Switch provider only and model only, including during a request; check the published deltas against the parsed snapshot. Open the popover with a legacy aggregate only, then a write-only zero: no estimated prefix for the former; for the latter, label each prefix component as approximate, display write `0` and read as not reported. Recheck after compact with no final count and with a final zero.

## Cold Prefix Warning

The v4 composer warns when the prompt-cache prefix has almost certainly expired, so the next
message would be recomputed at full price (`docs/specs/desktop-agent-evolution.md` §5 Wave 0.2).

- Inputs are only facts the snapshot already carries: `usage.contextWindow.cache`
  (`inputTokens` / `cacheReadTokens` / `cacheWriteTokens`) plus the `endedAt` of the last completed
  `turnHeader` row in the row window. No second cost source and no inferred hit rate.
- Retention comes from what ZCode itself declares on the wire: the stable system prefix uses
  `cache_control.ttl: "1h"` (`apps/zcode-cli/packages/core/src/context/builder.ts`). Official
  `zai` / `bigmodel` providers receive that declaration through the Anthropic-compatible gateway, so
  their TTL is `declared`. Every other provider is `estimate` and never triggers the warning.
- Rules: never warn on an estimated TTL, never warn while a main turn is running, never warn below
  `1024` cacheable prefix tokens, warn at most once per cache write (anchor = `turnId:endedAt`, so
  the next completed turn re-arms it), and the banner is dismissible and never blocks sending.
- Estimated recompute size is `min(inputTokens, cacheReadTokens + cacheWriteTokens)` — `inputTokens`
  already includes cache read/write, so the denominator is not added twice.
- A missing completed `turnHeader` in the 60-row tail window means no warning; the UI does not
  invent an anchor from the newest row's timestamp.

## Context Source Breakdown

Main-session `model_complete` payloads may also carry `contextUsageBreakdown`, which estimates context source proportions by character count. The input toolbar uses that breakdown only for the context popover display; the progress meter's total `used` / `size` still comes from the token usage fields.

Runtime snapshots can arrive while a follow-up turn is already running. During that window the snapshot may have fresher token/cache usage but no new source breakdown yet, because the next `model_complete` has not happened. The renderer keeps the last known breakdown for the same context window instead of clearing the popover, then replaces it when a newer `usage_update.breakdown` arrives.

## Recovery

Runtime snapshots restore aggregate cache hit information from persisted non-summary assistant messages. This keeps visible main-session history recoverable without mixing in title generation or other sidecar requests that do not create normal assistant messages.

```text
provider usage → toTokenUsageInfo → assistant / step-finish token JSON
                                    ├─ active-branch resume/rewind → Runtime aggregate
                                    ├─ latest eligible assistant → V4 meter seed
                                    └─ legacy message mapper → read/write only
```

`TokenUsageInfo.cache.reported` is internal evidence (`both`, `read`, `write` or `none`), not a protocol or database column. Token numbers retain the legacy numeric shape. Only non-negative safe integers are reports. A positive measured input and both reported cache counters fitting inside that input qualify for the rate. In older records without evidence, **each zero is unknown** because writers substituted zero for missing fields. Two positive counters remain recoverable. No historical counter creates a fingerprint, an individual observation or a miss. Neither the internal marker nor the V4 observation is sent through legacy message, step-finish or event payloads.

Acceptance: round-trip full, one-sided, missing and explicit zero counts through JSON; both aggregate paths must skip the same incomplete samples. If the most recent real request is incomplete, do not show an older aggregate as the latest request's cache. A committed summary boundary clears earlier diagnostics even without a usable post-compact count; older token watermarks may still provide capacity. The next complete report resumes the eligible session aggregate. Legacy messages and parts must still parse using the strict existing schemas.

Active-branch selection determines which persisted assistant requests belong to the recovered
aggregate, while the original persisted token metadata supplies their input and cache usage.
Provider/context projections may invalidate Compact-preserved assistant usage to prevent a stale
context anchor, but that projection-only invalidation must not erase the same request from the
recovered cache aggregate.

## Developer Tools Panel

When localStorage contains `zcode:developer-tools:enabled` or the legacy alias
`zcode:token-debug:enabled`, the right-side panel add menu shows a Developer Tools
entry. Values `0`, `false`, `off`, and `no` disable the entry; any other stored value enables it.

The Developer Tools panel is scoped to the active task and includes the token debug view for
main-session model requests with:

- `inputTokens`
- `outputTokens`
- `totalTokens`
- `reasoningTokens`
- `cacheReadTokens`
- `cacheWriteTokens`
- per-request `hitRate`

It also records recent model network status events that help troubleshoot transport failures:

- request lifecycle status such as started, completed, failed, retry scheduled, and stream stalled
- request id, provider, model, base URL, transport, attempt, retryability, duration, delay, status code, and reason/message
- trace/session/request attribution when available
- sanitized request headers and response headers

The panel never displays response body/data. Header values that can carry credentials or cookies are
redacted before they reach the renderer. Each request/response keeps at most 32 headers, with each
name/value limited to 512 characters; error messages are limited to 2048 characters.

The panel reads `session/debug`, a read-only, session-scoped observation query. The CLI session
record owns a bounded in-memory observation of live `model_network_status` events, independent
of chat subscriptions and telemetry reporting. It retains the latest 200 completed main-turn
requests and 100 network events; aggregate counters cover all observed main-turn completions.
Closing the panel does not stop collection. Closing/reclaiming the CLI session or restarting its
process clears these diagnostics; persisted history does not invent missing network timing.

```text
model request status -> CLI session debug observation -> session/debug -> UI hook -> panel
desktop continuous / mobile replayable: unchanged; both read the same observation query
```

Only completed requests with `querySource === "main_turn"` enter the token table and summary.
Retries have distinct physical request IDs; duplicate events/completions must not double count.
Title, compact, subagent and other sidecar requests remain visible in network diagnostics but
do not enter main-turn token statistics. The query never starts/resumes a task or changes its
activity timestamp. It returns metadata and sanitized headers, never prompt or response bodies.
The visible panel refreshes once per second after the previous read settles; hidden panels stop
querying. Task/workspace switches discard stale responses and clear the previous task's view.
Query failures are shown explicitly instead of being rendered as successful empty results.

### Output TPS

Each completed main-turn request shows `TPS (tokens/s)`:

```text
outputTokens / ((durationMs - timeToFirstContentMs) / 1000)
```

Both durations come from the same provider request clock. First content is the first non-empty
text, reasoning or tool-argument output received in a complete SSE frame at the provider fetch
boundary, before compatibility rewriting, SDK processing and retry-safe event buffering. Headers,
heartbeats, metadata, empty block starts and empty deltas do not start this clock. Each physical
attempt owns its timestamp; retries and concurrent requests cannot reuse another attempt's timing.
The existing retry buffer and its commit/retry decisions remain unchanged. The end is that model
request's completion, not the end of the user turn or tool execution. The numerator is the provider's
`outputTokens`, without adding reasoning tokens again. Missing output/timing, non-finite values
or a non-positive generation duration display `—`; an observed zero output with valid timing
displays zero. The column tooltip explains the denominator.

Acceptance: live requests populate a panel opened before or after completion; 120 output tokens,
5 seconds total and 2 seconds to first content yield 40 TPS; duplicates, failed retries and
sidecars cannot inflate the summary; missing timing never uses request duration as a fallback.
Wire-level regressions must cover delayed tool-call release, text compatibility buffering,
reasoning, empty/metadata frames, retries and concurrent requests. A tool-argument delta received
at 300 ms, released at 900 ms and completed at 1000 ms uses 700 ms, even though business-visible
output lasts only 100 ms. Missing wire timing stays unknown; SDK synthetic start and event release
times are not fallbacks. Workspace/task switching, desktop/mobile widths and light/dark themes
preserve isolation and readability. Read-only protocol tests and browser integration evidence remain separate from
formal desktop E2E admission.
