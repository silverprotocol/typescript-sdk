<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What @silverprotocol/claude-agent-sdk does with what it gets

For the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`), read at version 0.3.358. The [README](./README.md) says what your app has to do;
this page is the full list behind it. Programs can read the same in `mapping.json`.

This list is checked against the framework's types and our recordings. Something that stands in neither can be missing.
If you find it, tell us in an [issue](https://github.com/silverprotocol/typescript-sdk/issues).

**How to read a name:** `a/b` is an `a` that holds a `b`, for example an event with a message of one kind. In a path, `[]` means
every entry of a list, and `*` any name. On the right, the first name is one of our events, and the second is the place in it.

## 1. Passed on without a place of its own

What AgJSON has no member for, and where clients find it. Of an object, only the members named here
go out.

| What comes in | Where it goes |
| --- | --- |
| `system/background_tasks_changed` | `ext.anthropic.frame` `frame`. Its `kind` is `background_tasks_changed`. Of its members: `type`, `subtype`, `tasks[].task_id`, `tasks[].run_id`, `tasks[].tool_use_id`, `tasks[].task_type`, `tasks[].subagent_type`, `tasks[].description`, `tasks[].parent_task_id`, `tasks[].ambient`, `tasks[].skip_transcript`, `tasks[].start_time`, the set “every frame” |
| `system/files_persisted` | `ext.anthropic.frame` `frame`. Its `kind` is `files_persisted`. Of its members: `type`, `subtype`, `files[].filename`, `files[].file_id`, `failed[].filename`, `processed_at`, the set “every frame” |
| `system/hook_progress` | `ext.anthropic.frame` `frame`. Its `kind` is `hook_progress`. Of its members: `type`, `subtype`, `hook_id`, `hook_name`, `hook_event`, `stdout`, `stderr`, `output`, the set “every frame” |
| `system/hook_response` | `ext.anthropic.frame` `frame`. Its `kind` is `hook_response`. Of its members: `type`, `subtype`, `hook_id`, `hook_name`, `hook_event`, `stdout`, `stderr`, `output`, `exit_code`, `outcome`, the set “every frame” |
| `system/local_command_output` | `ext.anthropic.frame` `frame`. Its `kind` is `local_command_output`. Of its members: `type`, `subtype`, `content`, the set “every frame” |
| `system/memory_recall` | `ext.anthropic.frame` `frame`. Its `kind` is `memory_recall`. Of its members: `type`, `subtype`, `mode`, `memories[].scope`, `memories[].content`, the set “every frame” |
| `system/mirror_error` | `ext.anthropic.frame` `frame`. Its `kind` is `mirror_error`. Of its members: `type`, `subtype`, `key.sessionId`, the set “every frame” |
| `system/model_refusal_fallback` | `ext.anthropic.frame` `frame`. Its `kind` is `model_refusal_fallback`. Of its members: `type`, `subtype`, `trigger`, `direction`, `scope`, `original_model`, `fallback_model`, `request_id`, `api_refusal_category`, `api_refusal_explanation`, `retracted_message_uuids`, `refused_user_message_uuid`, `content`, the set “every frame” |
| `system/model_refusal_no_fallback` | `ext.anthropic.frame` `frame`. Its `kind` is `model_refusal_no_fallback`. Of its members: `type`, `subtype`, `original_model`, `request_id`, `api_refusal_category`, `api_refusal_explanation`, `refused_user_message_uuid`, `content`, the set “every frame” |
| `system/notification` | `ext.anthropic.frame` `frame`. Its `kind` is `notification`. Of its members: `type`, `subtype`, `key`, `text`, `priority`, `color`, `timeout_ms`, the set “every frame” |
| `system/permission_check_status` | `ext.anthropic.frame` `frame`. Its `kind` is `permission_check_status`. Of its members: `type`, `subtype`, `tool_use_id`, `status`, the set “every frame” |
| `system/session_writes_lost` | `ext.anthropic.frame` `frame`. Its `kind` is `session_writes_lost`. Of its members: `type`, `subtype`, `error_code`, `lost`, `transcript_session_ids`, the set “every frame” |
| `system/status` | `ext.anthropic.frame` `frame`. Its `kind` is `status`. Of its members: `type`, `subtype`, `status`, `compact_result`, `compact_output_chars`, `user_message_uuids`, the set “every frame” |
| `system/task_notification` | `ext.anthropic.frame` `frame`. Its `kind` is `task_notification`. Of its members: `type`, `subtype`, `task_id`, `run_id`, `tool_use_id`, `task_type`, `subagent_type`, `description`, `parent_task_id`, `ambient`, `skip_transcript`, `status`, `reason`, `summary`, `usage.total_tokens`, `usage.tool_uses`, `usage.duration_ms`, `duration_ms`, `resource_links`, `report_message_uuids`, `summary_is_report`, `owned_by_subagent`, the set “every frame” |
| `system/task_notification` `resource_links[]` | `tool.late.result` `content`, `ext.anthropic.frame` `frame.resource_links`. Each a `resource-link` block. A link to a file on the server itself is not among them; the frame has it with `carryDiagnostics`. |
| `system/task_progress` | `ext.anthropic.frame` `frame`. Its `kind` is `task_progress`. Of its members: `type`, `subtype`, `task_id`, `run_id`, `tool_use_id`, `task_type`, `subagent_type`, `description`, `parent_task_id`, `ambient`, `skip_transcript`, `usage.total_tokens`, `usage.tool_uses`, `usage.duration_ms`, `last_tool_name`, `summary`, the set “every frame” |
| `system/task_started` | `ext.anthropic.frame` `frame`. Its `kind` is `task_started`. Of its members: `type`, `subtype`, `task_id`, `run_id`, `tool_use_id`, `task_type`, `subagent_type`, `description`, `parent_task_id`, `ambient`, `skip_transcript`, `is_backgrounded`, `spawn_depth`, `workflow_name`, `prompt`, `owned_by_subagent`, the set “every frame” |
| `system/task_updated` | `ext.anthropic.frame` `frame`. Its `kind` is `task_updated`. Of its members: `type`, `subtype`, `task_id`, `run_id`, `patch.status`, `patch.description`, `patch.end_time`, `patch.total_paused_ms`, `patch.is_backgrounded`, the set “every frame” |
| `system/thinking_tokens` | `ext.anthropic.frame` `frame`. Its `kind` is `thinking_tokens`. Of its members: `type`, `subtype`, `estimated_tokens`, `estimated_tokens_delta`, `user_message_uuid`, the set “every frame” |
| `auth_status` | `ext.anthropic.frame` `frame`. Its `kind` is `auth_status`. Of its members: `type`, `isAuthenticating`, `output`, the set “every frame” |
| `command_lifecycle` | `ext.anthropic.frame` `frame`. Its `kind` is `command_lifecycle`. Of its members: `type`, `command_uuid`, `state`, `idle`, the set “every frame” |
| `conversation_reset` | `ext.anthropic.frame` `frame`. Its `kind` is `conversation_reset`. Of its members: `type`, `new_conversation_id`, `trigger`, `user_message_uuid`, the set “every frame” |
| `prompt_suggestion` | `ext.anthropic.frame` `frame`. Its `kind` is `prompt_suggestion`. Of its members: `type`, `suggestion`, the set “every frame” |
| `tool_use_summary` | `ext.anthropic.frame` `frame`. Its `kind` is `tool_use_summary`. Of its members: `type`, `summary`, `preceding_tool_use_ids`, the set “every frame” |
| `user` | `ext.anthropic.frame` `frame`. Its `kind` is `user`. Of its members: `type`, `isReplay`, `isSynthetic`, `message.role`, `message.content[].text`, `priority`, `origin.kind`, `origin.server`, `origin.from`, `origin.fromMode`, `origin.name`, `origin.fromSession`, `origin.senderTaskId`, `origin.body`, `origin.verifiedPeerPid`, `origin.subkind`, `origin.fireReason`, `origin.runId`, `origin.producer`, `origin.taskKind`, `shouldQuery`, `pasted_content`, `inline_pastes`, `file_attachments`, `agent_id`, `subagent_type`, `task_description`, `hook_feedback.event`, `hook_feedback.text_at`, the set “every frame”, `tool_use_result` with the set “subagent report”, `tool_use_result.outputFile`, `tool_use_result.canReadOutputFile`, `tool_use_result.content`, `tool_use_result.prompt`, `tool_result_meta[]` with the set “note on a tool result”. Not sent: the text, where Claude Code marks the message as its own (`isSynthetic`): that is on request. Only a message without a tool's result, which Claude Code adds in the user's place. A picture or a document in it goes out whole; a part of an unknown kind leaves a notice. Marks that Claude Code itself sets on a message, such as who wrote it, are passed on as they are; don't rely on them. |
| `assistant` `user_message_uuid` | `turn.start` `trigger.ref`, `text.start` `_meta.user_message_uuid`, `reasoning.start` `_meta.user_message_uuid`, `message.metadata` `metadata.user_message_uuid` |
| `assistant` `resume_reason` | `text.start` `_meta.resume_reason`, `reasoning.start` `_meta.resume_reason`, `message.metadata` `metadata.resume_reason` |
| `assistant` `supersedes` | `text.start` `_meta.supersedes`, `reasoning.start` `_meta.supersedes`, `message.metadata` `metadata.supersedes` |
| `assistant` `context_usage` | `text.start` `_meta.context_usage`, `reasoning.start` `_meta.context_usage`, `message.metadata` `metadata.context_usage`. Of its members: `model`, `total_tokens`, `raw_max_tokens`, `percentage`, `over_limit.tokens_over`, `over_limit.kind`, `categories[].id`, `categories[].name`, `categories[].tokens`, `categories[].kind`. The answer to `/context` in numbers. |
| `assistant` `advisor_model` | `text.start` `_meta.advisor_model`, `reasoning.start` `_meta.advisor_model`, `message.metadata` `metadata.advisor_model`. The model of an advisor, if it wrote this message. |
| `assistant` `attribution_agent` | `text.start` `_meta.attribution_agent`, `reasoning.start` `_meta.attribution_agent`, `message.metadata` `metadata.attribution_agent`. The name of the agent that made the request. |
| `result` `stop_reason` | `ext.anthropic.result-meta` `stopReason`. Of a run that failed or was stopped. Of any other it is the `finishReasonRaw` of the turn's end. |
| `assistant` `api_error` | `text.start` `_meta.api_error`, `reasoning.start` `_meta.api_error`, `message.metadata` `metadata.api_error` |
| `assistant` `api_error_code` | `text.start` `_meta.api_error_code`, `reasoning.start` `_meta.api_error_code`, `message.metadata` `metadata.api_error_code` |
| `assistant` `api_error_params` | `text.start` `_meta.api_error_params`, `reasoning.start` `_meta.api_error_params`, `message.metadata` `metadata.api_error_params`. Of its members: `effort`, `provider`, `remedy`, `media`, `media_reason`, `plan_limit_line`, `stream_cut_line`, `largest_part`, `cut`, `hold_wording`, `hold_admin_required`, `hold_url`, `launcher_helper`, `refusal`, `body_kind`, `context_full`, `rate_limit_info` with the set “plan limits”. What Claude Code says of a failed request, without the server's words. |
| `assistant` `message.stop_details` | `turn.done` `messageMetadata.stop_details`. Of its members: `type`, `category`, `explanation`, `recommended_model`, `fallback_has_prefill_claim`, `resumption.type`, `fallbacks[].model`. Why a reply was refused. |
| `stream_event` `ttft_ms` | `message.metadata` `metadata.ttft_ms` |
| `stream_event` `user_message_uuid` | `turn.start` `trigger.ref`, `message.metadata` `metadata.user_message_uuid` |
| `stream_event` `resume_reason` | `message.metadata` `metadata.resume_reason` |
| `user/tool_result` `tool_use_result` | `tool.done` `_meta["anthropic/agentOutput"]`. Of its members: the set “subagent report”. Only of a subagent's result. The data of Claude Code's other tools stays on your server. |
| `user/tool_result` `tool_result_meta[]` | `tool.done` `_meta["anthropic/toolResultMeta"]`. Of its members: the set “note on a tool result”. Claude Code's note on why a call was refused, cut off or could not run. |
| `user/tool_result` `tool_use_result.resourceLinks` | `tool.done` `_meta["anthropic/resourceLinks"]` |
| `system/permission_denied` `decision_reason_type` | `tool.done` `_meta["anthropic/permissionDenied"].decisionReasonType` |
| `system/permission_denied` `decision_reason` | `tool.done` `_meta["anthropic/permissionDenied"].decisionReason` |
| `system/permission_denied` `agent_id` | `tool.done` `_meta["anthropic/permissionDenied"].agentId` |
| `assistant/web_search_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. In an address (`url`, and a `title` that is one), `[removed]` stands for a login and for a known key. Of a failed one see section 6. |
| `assistant/web_fetch_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. In an address (`url`, and a `title` that is one), `[removed]` stands for a login and for a known key. Of a failed one see section 6. |
| `assistant/advisor_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. Of a failed one see section 6. |
| `assistant/code_execution_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. Of a failed one see section 6. |
| `assistant/bash_code_execution_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. Of a failed one see section 6. |
| `assistant/text_editor_code_execution_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. Of a failed one see section 6. |
| `assistant/tool_search_tool_result`, everything in `message.content[]` | `content.block` `block.raw`. The result of a tool that ran on Anthropic's servers, as it came. Of a failed one see section 6. |
| `assistant/container_upload`, everything in `message.content[]` | `content.block` `block.raw`. As it came. |
| `assistant/fallback`, everything in `message.content[]` | `content.block` `block.raw`. As it came. |
| `assistant/mcp_tool_listing`, everything in `message.content[]` | `content.block` `block.raw`. As it came. |
| `user/tool_result`, everything in `message.content[].content[]` | `tool.done` `content[].raw`. The tool wrote it, so it goes out whole. Parts of the types `search_result`, `document` with a text or a list of parts, `tool_reference`, `browser_state`, `tool_addition`, `tool_removal`, `audio`. A part of a type that this version doesn't know goes out the same way from your own tool, less known forms of keys from an MCP server outside your process, and leaves a notice from a built-in tool of Claude Code. A text, a picture, any other document, a resource and a link to one have blocks of their own. |
| `result` `fast_mode_disabled_reason` | `ext.anthropic.result-meta` `fastModeDisabledReason` |
| `result` `user_message_uuid` | `ext.anthropic.result-meta` `userMessageUuid` |
| `result` `resume_reason` | `ext.anthropic.result-meta` `resumeReason` |
| `result` `queued_turn_count` | `ext.anthropic.result-meta` `queuedTurnCount` |
| `result` `result_index` | `ext.anthropic.result-meta` `resultIndex` |
| `result` `local_command` | `ext.anthropic.result-meta` `localCommand` |
| `result` `api_error_status` | `ext.anthropic.result-meta` `apiErrorStatus` |
| `result` `api_error_code` | `ext.anthropic.result-meta` `apiErrorCode` |
| `result` `startup_failure_reason` | `ext.anthropic.result-meta` `startupFailureReason` |
| `result` `deferred_tool_use` | `ext.anthropic.result-meta` `deferredToolUse`. Of its members: `id`, `name`, `input`. The call that a hook paused, with its arguments whole. |
| `result` `origin` | `ext.anthropic.result-meta` `origin`. Of its members: `kind`, `server`, `from`, `fromMode`, `name`, `fromSession`, `senderTaskId`, `body`, `verifiedPeerPid`, `subkind`, `fireReason`, `runId`, `producer`, `taskKind` |
| `result` `subagent_stats` | `ext.anthropic.result-meta` `subagentStats`. Of its members: `spawned`, `started_in_background`, `max_depth`, `spawned_by_subagents`, `completed`, `failed`, `requested.background`, `requested.foreground`, `requested.unset`, `killed.parent`, `killed.user`, `killed.system`, `refused.depth_limit`, `refused.concurrency_limit`, `refused.budget`, `by_type.*`. Counts only. The names in `by_type` are those that you gave your subagents. |
| `result` `modelUsage.*.canonicalModel` | `ext.anthropic.result-meta` `modelUsage.*.canonicalModel` |
| `result` `modelUsage.*.provider` | `ext.anthropic.result-meta` `modelUsage.*.provider` |
| `result` `model_usage_since_last_result` | `ext.anthropic.result-meta` `modelUsageSinceLastResult.*`. Of its members: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `serverToolRequests`, `reasoningTokens`, `cumulative`. The counts of each model since the result before, under AgJSON's names. |
| `result` `user_message_uuids[]` | `ext.anthropic.result-meta` `userMessageUuids[]` |
| `assistant` `narration_block_indexes[]` | `reasoning.start` `_meta.narration_block_indexes[]`, `message.metadata` `metadata.narration_block_indexes[]`. Which blocks Claude Code shows as a remark between two calls. It stands on the first block, or on the message where that came in pieces. |
| `stream_event` `event.delta.estimated_tokens` | `reasoning.delta` `_meta.estimated_tokens`. Claude Code's estimate of the thinking so far. |
| `assistant` `user_message_uuids[]` | `message.metadata` `metadata.user_message_uuids[]`. Only where the message came in pieces. |
| `system/informational` `level` | `content.block` `block._meta.level` |
| `system/informational` `tool_use_id` | `content.block` `block._meta.toolUseId` |
| `system/informational` `prevent_continuation` | `content.block` `block._meta.preventContinuation` |
| `user/tool_result`, everything in `tool_use_result._meta` | `tool.done` `_meta`. The tool wrote it, so it goes out whole. Of an MCP tool's result. Names that begin with `anthropic/` are taken out. |
| `assistant` `resumed_from_incomplete_thinking` | `text.start` `providerMetadata.resumed_from_incomplete_thinking`, `reasoning.start` `providerMetadata.resumed_from_incomplete_thinking`, `tool.start` `providerMetadata.resumed_from_incomplete_thinking`, `message.metadata` `metadata.resumed_from_incomplete_thinking`. Only as `true`: Claude Code went on from a thinking that was cut off. On the first block, or on the message where that came in pieces. |
| `assistant` `aborted` | `text.start` `_meta.aborted`, `reasoning.start` `_meta.aborted`, `message.metadata` `metadata.aborted`. Only as `true`: the message was cut off. On the first block, or on the message where that came in pieces. |
| `result` `stopped_by_permission_check` | `ext.anthropic.result-meta` `stoppedByPermissionCheck`. Only as `true`. |
| `result` `interrupted_by_shutdown` | `ext.anthropic.result-meta` `interruptedByShutdown`. Only as `true`. |

**The sets:**

| Set | Members |
| --- | --- |
| every frame | `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at` |
| token counts | `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `service_tier`, `inference_geo`, `speed`, `server_tool_use.web_search_requests`, `server_tool_use.web_fetch_requests`, `cache_creation.ephemeral_1h_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, `output_tokens_details.thinking_tokens`, `iterations[].type`, `iterations[].model`, `iterations[].input_tokens`, `iterations[].output_tokens`, `iterations[].cache_creation_input_tokens`, `iterations[].cache_read_input_tokens`, `iterations[].cache_creation.ephemeral_1h_input_tokens`, `iterations[].cache_creation.ephemeral_5m_input_tokens`, `iterations[].output_tokens_details.thinking_tokens`, `fallback_credit.status.type`, `fallback_credit.status.reason`, `fallback_credit.status.remove_to_redeem` |
| plan limits | `status`, `resetsAt`, `rateLimitType`, `utilization`, `overageStatus`, `overageResetsAt`, `overageDisabledReason`, `isUsingOverage`, `overageInUse`, `overageEnabled`, `surpassedThreshold`, `dailyCapPaused`, `rateLimitGraceActive`, `limitScope`, `errorCode`, `canUserPurchaseCredits`, `hasChargeableSavedPaymentMethod`, `unifiedWindows.five_hour.utilization`, `unifiedWindows.five_hour.resetsAt`, `unifiedWindows.five_hour.status`, `unifiedWindows.five_hour.surpassedThreshold`, `unifiedWindows.seven_day.utilization`, `unifiedWindows.seven_day.resetsAt`, `unifiedWindows.seven_day.status`, `unifiedWindows.seven_day.surpassedThreshold`, `unifiedWindows.seven_day_overage_included.utilization`, `unifiedWindows.seven_day_overage_included.resetsAt`, `unifiedWindows.seven_day_overage_included.status`, `unifiedWindows.seven_day_overage_included.surpassedThreshold`, `overagePeriodMonthly.utilization`, `overagePeriodChannel.utilization`, `memberSpendLimit.period` |
| subagent report | `agentId`, `agentType`, `description`, `resolvedModel`, `modelsUsed`, `toolsUsed`, `totalToolUseCount`, `totalDurationMs`, `totalTokens`, `status`, `isAsync`, `canContinueAgent`, `harnessNoteCount`, `harnessTailCount`, `harnessSectionHash`, `adviceNotes`, `toolsUsedLine`, `worktreePath`, `worktreeBranch`, `taskId`, `sessionUrl`, `taskCalls[].name`, `taskCalls[].input`, `taskCalls[].result`, `toolStats.readCount`, `toolStats.searchCount`, `toolStats.bashCount`, `toolStats.editFileCount`, `toolStats.linesAdded`, `toolStats.linesRemoved`, `toolStats.otherToolCount`, `toolStats.frameCount`, `usage` with the set “token counts” |
| note on a tool result | `id`, `non_execution_kind`, `call_ended`, `user_feedback`, `refused_by`, `mcp_error_source`, `input_invalid`, `input_changed`, `built_in_tool`, `run_input`, `mcp_own_output`, `uploaded_files`, `rewritten_by_plugin`, `screened_by_plugin`, `write_kind`, `remedy.kind`, `remedy.servers`, `remedy.sign_in`, `remedy.provider`, `remedy.path`, `remedy.managed`, `remedy.feature`, `remedy.cause`, `remedy.policy_kind`, `remedy.blocker`, `remedy.tool`, `remedy.check_failure`, `remedy.removal_risk`, `remedy.long_sleep`, `remedy.message`, `remedy.details`, `file_refusal.reason`, `file_refusal.matches`, `file_refusal.bytes`, `file_refusal.suggestion`, `permission_decision.decision`, `permission_decision.source`, `permission_decision.reason_type`, `permission_decision.plugin_approval`, `permission_decision.auto_mode_rule.list`, `permission_decision.auto_mode_rule.name`, `permission_decision.hook_framing.lead`, `mcp_server.name`, `mcp_server.source`, `mcp_server.built_in`, `mcp_server.opens_mcp_app`, `parts[].kind`, `parts[].length` |

## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

| What comes in | Why it stays out |
| --- | --- |
| `system/control_request_progress` | How far a request of your app to Claude Code has come. |
| `system/hook_started` | That a hook has begun. What it says and how it ends goes out. |
| `system/plugin_install` | That a plugin is being installed. |
| `system/worker_shutting_down` | That Claude Code's process ends. |
| `attachment/hook_success` | A resumed run's own record that a hook of yours ran, with its command. |
| `assistant` `uuid`; `stream_event` `uuid` | The frame's id. The message has its own. |
| `assistant` `timestamp`, `written_at`; `result` `timestamp`, `written_at`; `user/tool_result` `timestamp` | When Claude Code wrote it. |
| `assistant` `request_id` | The id of the request at Anthropic. |
| `assistant` `agent_id` | The subagent's own id. Its turn and its call are named. |
| `assistant` `subagent_type` | The subagent's type. The call has it. |
| `assistant` `task_description` | What the subagent was asked to do. The call has it. |
| `assistant` `local_command_source`, `local_command_run` | Which command an answer belongs to. |
| `assistant` `local_command_outcome` | How a command ended. |
| `assistant` `message.container` | The container on Anthropic's servers. |
| `assistant` `message.context_management` | What Anthropic took out of the request. |
| `assistant` `message.stop_sequence` | The words at which the model stopped. |
| `assistant` `message.usage.service_tier`; `result` `usage.service_tier` | The provider's price class. |
| `assistant` `message.usage.inference_geo`; `result` `usage.inference_geo` | Where the model ran. |
| `assistant` `message.usage.speed`; `result` `usage.speed` | The provider's speed class. |
| `assistant` `message.usage.iterations`; `result` `usage.iterations` | The counts of each step of one request. The sums go out. |
| `assistant` `message.usage.server_tool_use` | How often a tool of Anthropic's ran. |
| `assistant` `message.usage.cache_creation`; `result` `usage.cache_creation`, `modelUsage.*.cacheCreationEphemeral5mInputTokens`, `modelUsage.*.cacheCreationEphemeral1hInputTokens` | The cache's counts by their life. The sum goes out. |
| `result` `duration_ms` | How long the run took. |
| `result` `duration_api_ms` | How long the requests took. |
| `result` `num_turns` | Claude Code's count of its steps. |
| `result` `fast_mode_state` | Whether the fast mode was on. |
| `result` `ttft_ms` | How long the first piece took. |
| `result` `first_stream_post_queue_wait_ms` | A time inside Claude Code. |
| `result` `first_stream_post_queued_behind` | A count inside Claude Code. |
| `result` `uuid`; `user/tool_result` `uuid`; `system/permission_denied` `uuid` | The frame's id. |
| `result` `modelUsage.*.contextWindow` | How much the model can take. It's a fact about the model, not the run. |
| `user/tool_result` `tool_use_result.stdout` | The output of a command. Its result has it as text. |
| `user/tool_result` `tool_use_result.stderr` | The same for its errors. |
| `user/tool_result` `tool_use_result.originalFile` | The whole file as it was before an edit. |
| `user/tool_result` `tool_use_result.filePath` | The path of the file. The call has it. |
| `user/tool_result` `tool_use_result.content` | The subagent's answer. The call's result has it. |
| `user/tool_result` `tool_use_result.prompt` | What the subagent was asked. The call has it. |
| `user/tool_result` `priority` | How your app ordered its messages. Only of a frame with a tool's result; any other is passed on. |
| `user/tool_result` `pasted_content` | What your app said of a pasted text. Only of a frame with a tool's result; any other is passed on. |
| `user/tool_result` `file_attachments` | What your app said of its files. Only of a frame with a tool's result; any other is passed on. |
| `assistant/tool_use` `message.content[].caller` | Which program made the call. The event says only whether the provider runs it. |
| `assistant` `message.stop_details.fallback_credit_token` | A token for credit after a refusal. It belongs to your account. |
| `assistant` `message.stop_details.resumption.token` | The same, to go on after a refusal. |
| `assistant` `message.stop_details.fallbacks[].fallback_credit_token` | The same for another model. |
| `result` `safety_stops` | A count of safety stops. |
| `result` `begun_message_ids[]` | Which messages had begun. |
| `result` `ttft_stream_ms`, `time_to_request_ms`, `time_to_request_from_spawn_ms`, `request_sent_wall_ms`, `time_origin_ms`, `first_content_frame_ms`, `first_stream_post_ms`, `first_stream_post_ack_ms`, `first_stream_post_wall_ms`, `first_text_post_ms`, `first_text_post_queue_wait_ms`, `first_text_post_queued_behind`, `first_text_post_wall_ms`, `warm_spare_claimed` | A time or a count inside Claude Code. |
| `result` `first_request_input_tokens`, `first_request_cache_read_input_tokens` | The counts of the first request alone. The sums go out. |
| `result` `usage.fallback_credit` | Whether a refused request gets a credit. It belongs to your account. |
| `result` `permission_denials[].tool_name`, `permission_denials[].tool_input`, `permission_denials[].auto_mode_unchecked` | A refused call. The call and its result say it. |
| `result` `credential_expires_at` | When your server's sign-in ends. |
| `result` `invalid_config_file` | Which settings file of your server can't be read. |
| `result` `modelUsage.*.maxOutputTokens` | How much the model can write. It's a fact about the model, not the run. |
| `result` `model_usage_since_last_result.*.contextWindow`, `model_usage_since_last_result.*.maxOutputTokens`, `model_usage_since_last_result.*.cacheCreationEphemeral5mInputTokens`, `model_usage_since_last_result.*.cacheCreationEphemeral1hInputTokens`, `model_usage_since_last_result.*.canonicalModel`, `model_usage_since_last_result.*.provider`, `model_usage_since_last_result.*.costBasis` | Beside the counts since the last result. For the whole session some of it goes out with `modelUsage`. |
| `assistant` `message.role`; `stream_event` `event.message.role` | Always the assistant's. |
| `assistant` `message.stop_reason` | Why this reply ended. The end of the turn has it, from the result. |
| `assistant` `message.usage.output_tokens` | A count that isn't final yet. The end of the turn has the right one. |
| `assistant` `is_api_error_message` | That the message tells of a failed request. The message is a notice then. |
| `assistant` `thinking_display`; `stream_event` `thinking_display` | How Claude Code shows the thinking. |
| `assistant` `thinking_duration_ms` | How long the thinking took. |
| `assistant` `tool_use_meta[].tool_name`, `tool_use_meta[].server_display_name` | Names of a tool for people. The call has the tool's name and its server's. |
| `stream_event` `api_message_id` | The message's id at Anthropic, on each piece. |
| `stream_event` `abandoned_blocks` | Which pieces a new try replaces. |
| `stream_event` `event.message.container`, `event.message.context_management`, `event.message.diagnostics`, `event.message.stop_reason`, `event.message.stop_sequence`, `event.message.stop_details`, `event.message.usage`, `event.delta.container`, `event.delta.stop_reason`, `event.delta.stop_sequence`, `event.delta.stop_details`, `event.context_management`, `event.usage.iterations`, `event.usage.fallback_credit`, `event.usage.server_tool_use` | The same as in the finished message, or not final yet. |
| `stream_event` `event.content_block.text`, `event.content_block.thinking` | Empty by the API's rules. The text comes in the pieces after it. |
| `user/tool_result` `tool_use_result[].text` | A copy of the result, as a list. So is a plain text in this place. |
| `user/tool_result` `tool_use_result.interrupted` | Whether a command was cut off. Its result says it. |
| `user/tool_result` `tool_use_result.isImage`, `tool_use_result.noOutputExpected` | What kind of output a command had. |
| `user/tool_result` `tool_use_result.backgroundTaskId`, `tool_use_result.backgroundOutputPath` | Where a command in the background writes. `task_started` names the task. |
| `system/compact_boundary` `compact_metadata.trigger` | Who asked to sum up the conversation. A client gets a sign that it was. |
| `system/compact_boundary` `compact_metadata.pre_tokens`, `compact_metadata.post_tokens` | How long the conversation was before and after. |
| `system/compact_boundary` `compact_metadata.duration_ms` | How long it took. |
| `system/compact_boundary` `compact_metadata.preserved_segment`, `compact_metadata.preserved_messages` | Which messages stayed. |
| `system/informational` `tag` | Claude Code's own mark on such a line. |
| `system/permission_denied` `tool_name`, `tool_use_id` | Which call was refused. The call itself says it. |

## 3. Sent only if you ask for it

| Option | What | Where it stands then | What stands there otherwise |
| --- | --- | --- | --- |
| `carrySessionSettings` | A change of the permission mode, also with this package's own option `permissionMode` (`system/status` `permissionMode`) | `ext.anthropic.frame` `frame.permissionMode` | nothing |
| `carryDiagnostics` | The path of the file with a task's output (`system/task_notification` `output_file`) The same kind of data can still go out, option or not: the words of a tool's result, which name such a path too. | `ext.anthropic.frame` `frame.output_file` | nothing |
| `carryDiagnostics` | The links of a tool in the background to files on the server (`system/task_notification` `resource_links[].uri`) | `ext.anthropic.frame` `frame.resource_links[].uri` | nothing |
| `carryDiagnostics` | The same path in a subagent's report (`user/tool_result` `tool_use_result.outputFile`) | `tool.done` `_meta["anthropic/agentOutput"].outputFile` | nothing |
| `carryDiagnostics` | Whether that file can be read (`user/tool_result` `tool_use_result.canReadOutputFile`) | `tool.done` `_meta["anthropic/agentOutput"].canReadOutputFile` | nothing |
| `carryDiagnostics` | The path of a memory file (`system/memory_recall` `memories[].path`) | `ext.anthropic.frame` `frame.memories[].path` | nothing |
| `carryDiagnostics` | Where a stored session lies (`system/mirror_error` `key.projectKey`, `key.subpath`) | `ext.anthropic.frame` `frame.key.projectKey`, `frame.key.subpath` | nothing |
| `carryDiagnostics` | Why a prompt cache was missed (`assistant` `message.diagnostics`) | `text.start` `_meta.diagnostics` | nothing |
|  |  | `reasoning.start` `_meta.diagnostics` | nothing |
|  |  | `message.metadata` `metadata.diagnostics` | nothing |
| `carrySessionSettings` | The commands of the session after a change (`system/commands_changed` `commands`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`) | `ext.anthropic.frame` `frame.commands`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at` | no such event |
| `carryAccountState` | The plan's limits and use (`rate_limit_event` `rate_limit_info`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`) | `ext.anthropic.frame` `frame.rate_limit_info`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at` | no such event |
| `progress` | That a request is tried again (`system/api_retry` `error`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`, `attempt`, `max_retries`, `retry_delay_ms`, `error_status`, `no_response`, `usage_limit`) | `ext.anthropic.frame` `frame.error`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at`, `frame.attempt`, `frame.max_retries`, `frame.retry_delay_ms`, `frame.error_status`, `frame.no_response`, `frame.usage_limit` | no such event |
| `progress` | The state of the session (`system/session_state_changed` `state`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`) | `ext.anthropic.frame` `frame.state`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at` | no such event |
| `progress` | That a sign-in on a web page has ended (`system/elicitation_complete` `elicitation_id`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`, `mcp_server_name`) | `ext.anthropic.frame` `frame.elicitation_id`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at`, `frame.mcp_server_name` | no such event |
| `progress` | That a tool still runs (`tool_progress` `tool_use_id`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`, `tool_name`, `elapsed_time_seconds`, `task_id`, `heartbeat`, `subagent_type`, `subagent_retry`, `description`) | `ext.anthropic.frame` `frame.tool_use_id`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at`, `frame.tool_name`, `frame.elapsed_time_seconds`, `frame.task_id`, `frame.heartbeat`, `frame.subagent_type`, `frame.subagent_retry`, `frame.description` | no such event |
| `carrySessionSettings` | What the session starts with (`system/init` `agents`, `apiKeySource`, `betas`, `claude_code_version`, `cwd`, `model`, `slash_commands`, `terminal_slash_commands`, `output_style`, `skills`, `plugins`, `plugin_errors`, `fast_mode_state`, `fast_mode_disabled_reason`, `effort`, `view_mode`, `capabilities`, `additional_directories`, `analytics_disabled`, `memory_paths`, `messaging_socket_path`, `original_cwd`, `per_turn_effort_active`, `product_feedback_disabled`, `sandbox_enabled`, `served_by_anthropic`, `ultrathink_available`, `ultrathink_typed_raises`, `user_message_uuids`, `uuid`, `session_id`, `parent_tool_use_id`, `timestamp`, `written_at`) | `ext.anthropic.frame` `frame.agents`, `frame.apiKeySource`, `frame.betas`, `frame.claude_code_version`, `frame.cwd`, `frame.model`, `frame.slash_commands`, `frame.terminal_slash_commands`, `frame.output_style`, `frame.skills`, `frame.plugins`, `frame.plugin_errors`, `frame.fast_mode_state`, `frame.fast_mode_disabled_reason`, `frame.effort`, `frame.view_mode`, `frame.capabilities`, `frame.additional_directories`, `frame.analytics_disabled`, `frame.memory_paths`, `frame.messaging_socket_path`, `frame.original_cwd`, `frame.per_turn_effort_active`, `frame.product_feedback_disabled`, `frame.sandbox_enabled`, `frame.served_by_anthropic`, `frame.ultrathink_available`, `frame.ultrathink_typed_raises`, `frame.user_message_uuids`, `frame.uuid`, `frame.session_id`, `frame.parent_tool_use_id`, `frame.timestamp`, `frame.written_at` | no such event |
| `carryToolList` | The tools of the session (`system/init` `tools`) | `ext.anthropic.frame` `frame.tools` | no such event |
| `carryToolList` | The connected servers (`system/init` `mcp_servers`) | `ext.anthropic.frame` `frame.mcp_servers` | no such event |
| `carrySessionSettings` | What the session starts with, also with this package's own option `permissionMode` (`system/init` `permissionMode`) | `ext.anthropic.frame` `frame.permissionMode` | no such event |
| `carryToolList` | The MCP tools, by the answer to `/context` (`assistant` `context_usage.mcp_tools`) The same kind of data can still go out, option or not: the answer to `/context` itself, which is a text. | `text.start` `_meta.context_usage.mcp_tools` | nothing |
|  |  | `reasoning.start` `_meta.context_usage.mcp_tools` | nothing |
|  |  | `message.metadata` `metadata.context_usage.mcp_tools` | nothing |
| `carrySessionSettings` | The memory files, by the same answer (`assistant` `context_usage.memory_files`) The same kind of data can still go out, option or not: the answer to `/context` itself, which is a text. | `text.start` `_meta.context_usage.memory_files` | nothing |
|  |  | `reasoning.start` `_meta.context_usage.memory_files` | nothing |
|  |  | `message.metadata` `metadata.context_usage.memory_files` | nothing |
| `carrySessionSettings` | The agents, by the same answer (`assistant` `context_usage.agents`) The same kind of data can still go out, option or not: the answer to `/context` itself, which is a text. | `text.start` `_meta.context_usage.agents` | nothing |
|  |  | `reasoning.start` `_meta.context_usage.agents` | nothing |
|  |  | `message.metadata` `metadata.context_usage.agents` | nothing |
| `carrySessionSettings` | The skills, by the same answer (`assistant` `context_usage.skills`) The same kind of data can still go out, option or not: the answer to `/context` itself, which is a text. | `text.start` `_meta.context_usage.skills` | nothing |
|  |  | `reasoning.start` `_meta.context_usage.skills` | nothing |
|  |  | `message.metadata` `metadata.context_usage.skills` | nothing |
| `carryAccountState` | The answer to `/usage` in numbers (`assistant` `usage_report`) The same kind of data can still go out, option or not: the answer to `/usage` itself, which is a text. | `text.start` `_meta.usage_report` | nothing |
|  |  | `reasoning.start` `_meta.usage_report` | nothing |
|  |  | `message.metadata` `metadata.usage_report` | nothing |
| `carryCost` | What the run cost (`result` `total_cost_usd`) The same kind of data can still go out, option or not: the answer to `/usage`, which is a text. Without it these leave too: `turn.done` `usage.costScope`, `turn.error` `usage.costScope`, `turn.abort` `usage.costScope`. | `turn.done` `usage.costUsd` | nothing |
|  |  | `turn.error` `usage.costUsd` | nothing |
| `carryCost` | What each model cost (`result` `modelUsage.*.costUSD`) | `turn.done` `usage.byModel.*.costUsd` | nothing |
|  |  | `turn.error` `usage.byModel.*.costUsd` | nothing |
| `carryCost` | What each model cost since the result before (`result` `model_usage_since_last_result.*.costUSD`) | `ext.anthropic.result-meta` `modelUsageSinceLastResult.*.costUsd` | nothing |
| `carryCost` | Which prices the cost goes by (`result` `modelUsage.*.costBasis`) | `ext.anthropic.result-meta` `modelUsage.*.costBasis` | nothing |
| `carrySummary` | The summary that stands for earlier messages (`assistant/compaction` `message.content[].content`) | `content.block` `block.text` | a block of the type `compaction` without a text |
| `carryAgentInstructions` | A message that Claude Code writes itself for the model, such as a skill's text (`user` `message.content[].text`) | `ext.anthropic.frame` `frame.message.content[].text` | the frame without its content |
| `carryOriginal` | A frame that this version doesn't know (`SDKMessage`) | `ext.anthropic.unparsed` `native` | only its kind, in `name` |
| `carryOriginal` | A member that this version doesn't know, on any frame that goes out (`system/status` `.*`) | `ext.anthropic.frame` `frame.*` | nothing; a notice tells its name |
| `carryOriginal` | A block that this version doesn't know (`assistant`, everything in `message.content[]`) | `content.block` `block.raw` | a `provider-raw` block with only its kind, and `partial: true` |
| `carryErrorText` | Why a run failed (`result` `errors`) | `turn.error` `message` | “The request failed. Details are not shown.” |

## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `signature` | Anthropic | sent: `reasoning.opaque` `value` | recorded, @anthropic-ai/claude-agent-sdk 0.3.358 |
| `data` | Anthropic | sent: `reasoning.opaque` `value` | source, @anthropic-ai/claude-agent-sdk 0.3.358 |
| `encrypted_content` | Anthropic | sent: `content.block` `block.opaque.value` | source, @anthropic-ai/claude-agent-sdk 0.3.358 |
| `content` | Anthropic | sent: `content.block` `block.raw.content`. Not sent: the words of a failed result, see section 6 | source, @anthropic-ai/claude-agent-sdk 0.3.358 |
| `wire_tool_inputs` | Anthropic | sent: `tool.args.assembled` `providerMetadata.wireInput`. Not sent: an input that is the same as the call's | recorded, @anthropic-ai/claude-agent-sdk 0.3.358 |

## 5. What is taken out or replaced

| What | Rule | Where |
| --- | --- | --- |
| A member named `__proto__` | §13.7 | everywhere |
| Every token for credit in the details of a refusal | §13.10 | `turn.done` `messageMetadata.stop_details` |
| Known forms of keys, tokens and passwords in what Claude Code or a service wrote about a failure | §13.21 | everywhere |
| Of a tool's failed result everything but one sentence, unless the app asks for the words: its other parts, pictures too, and its data | §8.0 item 54 | `tool.done` `content`, `tool.done` `structuredContent` |
| A word-for-word copy of a failure's text that a fixed one stands for, unless the app asks for the words. A single word stays | §8.0 item 54 | everywhere |
| The address of a question, unless it begins with `http:` or `https:` and holds no login | §8.0 host obligation 12 | `hitl.ask` `url`, `turn.done` `outcome.asks[].url` |

## 6. When something fails

What clients read. With `carryErrorText: true` they read the framework's own text instead.

| What fails | The reason stands in | Clients read | In |
| --- | --- | --- | --- |
| A run fails | `result` `errors[]` | “The request failed. Details are not shown.” | `turn.error` `message` |
| A request to the model fails: the frame has an `error` | `assistant` `message.content[].text` | “The request failed. Details are not shown.” | `text.delta` `delta`, `turn.error` `message` |
| The same, by its details | `assistant` `error_details` | “The request failed. Details are not shown.” | `text.start` `_meta.error_details`, `reasoning.start` `_meta.error_details`, `message.metadata` `metadata.error_details` |
| The same, by the run's result | `result` `result` | “The request failed. Details are not shown.” | `turn.error` `message` |
| A tool of your app or of an MCP server fails, or a built-in tool that asks a service: the result has `is_error` | `user/tool_result` `message.content[].content` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| A built-in tool that works on your server fails, such as a command: the result has `is_error`, and the call was one of these tools | `user/tool_result` `message.content[].content` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |
| A person, a rule or a hook refuses a call: the words are of whoever refused | `system/permission_denied` `message` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |
| A subagent in the background fails | `system/task_notification` `failure.message` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.failure.message` |
| The same, by its summary: its `status` is `failed` | `system/task_notification` `summary` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.summary` |
| A compaction fails | `system/status` `compact_error` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.compact_error` |
| A task fails | `system/task_updated` `patch.error` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.patch.error` |
| A file can't be saved | `system/files_persisted` `failed[].error` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.failed[].error` |
| A session can't be stored | `system/mirror_error` `error` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.error` |
| A sign-in fails | `auth_status` `error` | “The request failed. Details are not shown.” | `ext.anthropic.frame` `frame.error` |
| A tool that Anthropic runs fails: its content is an error | `assistant/web_fetch_tool_result` `message.content[].content.error_message` | “The tool call failed. Details are not shown.” | `content.block` `block.raw.content.error_message` |
| A program that Anthropic runs ends with an error: its `return_code` is not 0 | `assistant/code_execution_tool_result` `message.content[].content.stderr` | the words of the tool or the program, without known forms of keys | `content.block` `block.raw.content.stderr` |
| A call to an MCP server that Anthropic reaches fails: the result has `is_error` | `assistant/mcp_tool_result` `message.content[].content` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| Your app reports that `query()` threw | `__host_error__` `message` | your app's own words | `turn.error` `message` |

**This package's own words:**

| Words | When |
| --- | --- |
| `Not all details of this call can be shown. If you say yes, it runs with those too.` | At the end of a question's `message`: the card of its call lacks something or shows it in another way, or this run has no card to compare with. |
| `normalizer error` | This package failed on a frame. The run goes on. |
| `malformed host report` | Your app pushed a report in a wrong form. |
| `subagent failed` | A subagent failed, and nothing says why. |
| `the run threw an error` | Your app reported a failure without a code and a message. |
| `The server closed this call. By its record, it did not run.` | A paused call that your server closed with a new message. |
| `It is not known whether this call ran.` | A call that had its yes when the server stopped. |
| `This was approved before, but the server stopped, and it reports that the call did not run.` | The question for such a call, asked again. |

**Sentences of the framework that go out as they are:** none.

**Removed from a failure's text, also with the option:** known forms of keys, tokens and passwords.

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**

| Where | Why | What you can do |
| --- | --- | --- |
| `tool.done` `content` | What a tool gives back when it works is its answer and goes out as it is, a key in it too. The same holds for a failure that nothing marks as one. Where the result is marked as failed (`is_error`), known forms of keys are taken out, for a built-in tool, an MCP server's, your own and one that Anthropic runs. | Mark a failure with `isError` in your tool, word its text for your clients, and keep keys out of what a tool gives back. |
| `text.delta` `delta` | The model's own answer. It can repeat what it has read. | Keep keys out of what the model or a tool can read. |
| `ext.anthropic.frame` `frame.output` | The text of a sign-in (`auth_status`), which your app turned on in Claude Code. | Empty this event for everyone who must not finish the sign-in. |

## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

| Where | Member | An unknown word gives |
| --- | --- | --- |
| `SDKMessage` | `type` | a notice for the event |
| `system` | `subtype` | a notice for the event |
| `stream_event` | `event.type` | a notice for the event |
| `assistant` | `message.content[].type` | a notice in place of the part |
| `user` | `message.content[].type` | a notice in place of the part |

An unknown word in one of these is a value, and is sent as it came:

| Where | Member | Sent in |
| --- | --- | --- |
| `result` | `stop_reason` | `turn.done` `finishReasonRaw` |
| `result` | `terminal_reason` | `ext.anthropic.result-meta` `terminalReason` |
| `result` | `subtype` | `turn.error` `code` |
| `assistant` | `error` | `turn.error` `code` |
| `system/task_notification` | `status` | `tool.late.result` `statusRaw` |
