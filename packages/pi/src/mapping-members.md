# Where each member of Pi's types goes

For the tests: `mapping.test.ts` plants a value in each member and compares this file with what comes out
(`UPDATE_PI_MAPPING=1` rewrites the table). What an app has to know stands in MAPPING.md and in the README.

<!-- members:begin -->
| In Pi | Member | What clients get |
| --- | --- | --- |
| assistant | `api` | `message.metadata` `metadata.api` |
| assistant | `provider` | `message.metadata` `metadata.provider` |
| assistant | `model` | `message.start` `model` |
| assistant | `responseModel` | `message.metadata` `metadata.responseModel` |
| assistant | `responseId` | `message.metadata` `metadata.responseId` |
| assistant | `providerThinkingLevel` | **not sent** |
| assistant | `thinkingLevel` | with `carrySessionSettings`: `message.metadata` `metadata.thinkingLevel` |
| assistant | `diagnostics[].type` | with `carryDiagnostics`: `message.metadata` `metadata.diagnostics[].type` |
| assistant | `diagnostics[].timestamp` | **not sent** |
| assistant | `diagnostics[].error.name` | **not sent** |
| assistant | `diagnostics[].error.message` | **not sent** |
| assistant | `diagnostics[].error.stack` | **not sent** |
| assistant | `diagnostics[].error.code` | with `carryDiagnostics`: `message.metadata` `metadata.diagnostics[].code` |
| assistant | `diagnostics[].details` | **not sent** |
| assistant | `usage.input` | in the sum `message.end` `usage.inputTokens`, in the sum `step.done` `usage.inputTokens` |
| assistant | `usage.output` | `message.end` `usage.outputTokens`, `step.done` `usage.outputTokens` |
| assistant | `usage.cacheRead` | `message.end` `usage.cacheReadTokens`, `step.done` `usage.cacheReadTokens` |
| assistant | `usage.cacheWrite` | `message.end` `usage.cacheWriteTokens`, `step.done` `usage.cacheWriteTokens` |
| assistant | `usage.cacheWrite1h` | `message.metadata` `metadata.cacheWrite1h` |
| assistant | `usage.reasoning` | `message.end` `usage.reasoningTokens`, `step.done` `usage.reasoningTokens` |
| assistant | `usage.imageOutput` | `message.metadata` `metadata.imageOutput` |
| assistant | `usage.totalTokens` | `message.metadata` `metadata.providerTotalTokens` |
| assistant | `usage.cost.input` | with `carryCost`: `message.metadata` `metadata.cost.input` |
| assistant | `usage.cost.output` | with `carryCost`: `message.metadata` `metadata.cost.output` |
| assistant | `usage.cost.cacheRead` | with `carryCost`: `message.metadata` `metadata.cost.cacheRead` |
| assistant | `usage.cost.cacheWrite` | with `carryCost`: `message.metadata` `metadata.cost.cacheWrite` |
| assistant | `usage.cost.total` | with `carryCost`: `message.metadata` `metadata.cost.total`, with `carryCost`: `message.end` `usage.costUsd`, with `carryCost`: `step.done` `usage.costUsd` |
| assistant | `stopReason` | `message.metadata` `metadata.stopReason` |
| assistant | `rawStopReason` | `message.metadata` `metadata.rawStopReason` |
| assistant | `timestamp` | `message.metadata` `metadata.timestamp` |
| assistant | `durationMs` | `message.metadata` `metadata.durationMs` |
| assistant | `content[].thinking` | `reasoning.delta` `delta` |
| assistant | `content[].thinkingSignature` | `reasoning.end` `providerMetadata.thinkingSignature` |
| assistant | `content[].text` | `text.delta` `delta` |
| assistant | `content[].textSignature` | `text.end` `providerMetadata.textSignature` |
| assistant | `content[].id` | `tool.start` `toolCallId`, `tool.args.delta` `toolCallId`, `tool.args.assembled` `toolCallId`, `tool.done` `toolCallId`, `tool.done` `messageId` |
| assistant | `content[].name` | `tool.start` `name` |
| assistant | `content[].arguments` | `tool.args.delta` `delta`, `tool.args.assembled` `input.any` |
| assistant | `content[].thoughtSignature` | `tool.args.assembled` `signature` |
| assistant | `content[].namespace` | `tool.args.assembled` `providerMetadata.namespace` |
| assistant | `content[].argumentsError` | with `carryErrorText`: `tool.args.assembled` `toolMetadata.argumentsError` |
| assistant | `deferred.provider` | `message.metadata` `metadata.deferred.provider` |
| assistant | `deferred.modelId` | `message.metadata` `metadata.deferred.modelId` |
| assistant | `deferred.api` | `message.metadata` `metadata.deferred.api` |
| assistant | `deferred.id` | `message.metadata` `metadata.deferred.id` |
| assistant | `deferred.expiresAt` | `message.metadata` `metadata.deferred.expiresAt` |
| assistant | `deferred.pollAfterMs` | `message.metadata` `metadata.deferred.pollAfterMs` |
| assistant | `deferred.data` | **not sent** |
| assistant | `errorMessage` | with `carryErrorText`: `turn.error` `message` |
| toolResult | `toolCallId` | `tool.done` `toolCallId`, `tool.done` `messageId` |
| toolResult | `toolName` | `tool.done` `_meta.silverprotocol/piToolRun.toolName` |
| toolResult | `content[].text` | `tool.done` `content[].text` |
| toolResult | `content[].textSignature` | `tool.done` `content[].providerMetadata.textSignature` |
| toolResult | `content[].data` | `tool.done` `content[].source.data` |
| toolResult | `content[].mimeType` | `tool.done` `content[].source.mediaType` |
| toolResult | `details` | **not sent** |
| toolResult | `usage.input` | `tool.done` `_meta.silverprotocol/piToolRun.usage.input` |
| toolResult | `usage.output` | `tool.done` `_meta.silverprotocol/piToolRun.usage.output` |
| toolResult | `usage.cacheRead` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheRead` |
| toolResult | `usage.cacheWrite` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite` |
| toolResult | `usage.cacheWrite1h` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite1h` |
| toolResult | `usage.reasoning` | `tool.done` `_meta.silverprotocol/piToolRun.usage.reasoning` |
| toolResult | `usage.imageOutput` | `tool.done` `_meta.silverprotocol/piToolRun.usage.imageOutput` |
| toolResult | `usage.totalTokens` | `tool.done` `_meta.silverprotocol/piToolRun.usage.totalTokens` |
| toolResult | `usage.cost.input` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.input` |
| toolResult | `usage.cost.output` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.output` |
| toolResult | `usage.cost.cacheRead` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheRead` |
| toolResult | `usage.cost.cacheWrite` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheWrite` |
| toolResult | `usage.cost.total` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.total` |
| toolResult | `nestedCalls` | **not sent** |
| toolResult | `timestamp` | **not sent** |
| toolResult | `durationMs` | `tool.done` `_meta.silverprotocol/piToolRun.durationMs` |
| toolResult | `structuredContent` | `tool.done` `structuredContent.any` |
| system | `content` | **not sent** |
| system | `sections[]` | **not sent** |
| system | `toolsAdded[]` | **not sent** |
| system | `toolsRemoved[]` | **not sent** |
| system | `timestamp` | **not sent** |
| user | `content[].text` | **not sent** |
| user | `content[].data` | **not sent** |
| user | `content[].mimeType` | **not sent** |
| user | `timestamp` | **not sent** |
| tool_execution_start | `toolCallId` | **not sent** |
| tool_execution_start | `toolName` | **not sent** |
| tool_execution_start | `args` | **not sent** |
| tool_execution_update | `toolCallId` | **not sent** |
| tool_execution_update | `toolName` | **not sent** |
| tool_execution_update | `args` | **not sent** |
| tool_execution_update | `partialResult.content[].text` | `tool.done` `content[].text` |
| tool_execution_update | `partialResult.content[].textSignature` | `tool.done` `content[].providerMetadata.textSignature` |
| tool_execution_update | `partialResult.details` | **not sent** |
| tool_execution_update | `partialResult.structuredContent` | `tool.done` `structuredContent.any` |
| tool_execution_update | `partialResult.usage.input` | `tool.done` `_meta.silverprotocol/piToolRun.usage.input` |
| tool_execution_update | `partialResult.usage.output` | `tool.done` `_meta.silverprotocol/piToolRun.usage.output` |
| tool_execution_update | `partialResult.usage.cacheRead` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheRead` |
| tool_execution_update | `partialResult.usage.cacheWrite` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite` |
| tool_execution_update | `partialResult.usage.cacheWrite1h` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite1h` |
| tool_execution_update | `partialResult.usage.reasoning` | `tool.done` `_meta.silverprotocol/piToolRun.usage.reasoning` |
| tool_execution_update | `partialResult.usage.imageOutput` | `tool.done` `_meta.silverprotocol/piToolRun.usage.imageOutput` |
| tool_execution_update | `partialResult.usage.totalTokens` | `tool.done` `_meta.silverprotocol/piToolRun.usage.totalTokens` |
| tool_execution_update | `partialResult.usage.cost.input` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.input` |
| tool_execution_update | `partialResult.usage.cost.output` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.output` |
| tool_execution_update | `partialResult.usage.cost.cacheRead` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheRead` |
| tool_execution_update | `partialResult.usage.cost.cacheWrite` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheWrite` |
| tool_execution_update | `partialResult.usage.cost.total` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.total` |
| tool_execution_end | `toolCallId` | **not sent** |
| tool_execution_end | `toolName` | **not sent** |
| tool_execution_end | `result.content[].text` | `tool.done` `content[].text` |
| tool_execution_end | `result.content[].textSignature` | `tool.done` `content[].providerMetadata.textSignature` |
| tool_execution_end | `result.content[].data` | `tool.done` `content[].source.data` |
| tool_execution_end | `result.content[].mimeType` | `tool.done` `content[].source.mediaType` |
| tool_execution_end | `result.details` | **not sent** |
| tool_execution_end | `result.structuredContent` | `tool.done` `structuredContent.any` |
| tool_execution_end | `result.usage.input` | `tool.done` `_meta.silverprotocol/piToolRun.usage.input` |
| tool_execution_end | `result.usage.output` | `tool.done` `_meta.silverprotocol/piToolRun.usage.output` |
| tool_execution_end | `result.usage.cacheRead` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheRead` |
| tool_execution_end | `result.usage.cacheWrite` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite` |
| tool_execution_end | `result.usage.cacheWrite1h` | `tool.done` `_meta.silverprotocol/piToolRun.usage.cacheWrite1h` |
| tool_execution_end | `result.usage.reasoning` | `tool.done` `_meta.silverprotocol/piToolRun.usage.reasoning` |
| tool_execution_end | `result.usage.imageOutput` | `tool.done` `_meta.silverprotocol/piToolRun.usage.imageOutput` |
| tool_execution_end | `result.usage.totalTokens` | `tool.done` `_meta.silverprotocol/piToolRun.usage.totalTokens` |
| tool_execution_end | `result.usage.cost.input` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.input` |
| tool_execution_end | `result.usage.cost.output` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.output` |
| tool_execution_end | `result.usage.cost.cacheRead` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheRead` |
| tool_execution_end | `result.usage.cost.cacheWrite` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.cacheWrite` |
| tool_execution_end | `result.usage.cost.total` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.total` |
| tool_execution_end | `durationMs` | `tool.done` `_meta.silverprotocol/piToolRun.durationMs` |
<!-- members:end -->

## Members that are true or false

| In Pi | Member | What clients get |
| --- | --- | --- |
| assistant | `endTurn` | `message.metadata` `metadata.endTurn` |
| assistant | `content[].redacted` | with `true`, the part is sent as `reasoning.opaque`, without a text |
| assistant | `usage.cost.totalFromProvider` | with `carryCost`: `message.metadata` `metadata.cost.totalFromProvider` |
| toolResult | `isError` | `tool.done` `isError`, `outcome` |
| toolResult | `usage.cost.totalFromProvider` | with `carryCost`: `tool.done` `_meta.silverprotocol/piToolRun.usage.cost.totalFromProvider` |
| tool_execution_end | `isError` | `tool.done` `isError`, `outcome` |
| tool_execution_end | `result.isError` | **not sent**: Pi puts its answer into the event's own `isError` |
| tool_execution_end | `result.terminate` | `tool.done` `_meta.silverprotocol/piToolRun.terminate` |
| tool_execution_end | `result.usage.cost.totalFromProvider` | as on `toolResult` |
| tool_execution_update | `partialResult.usage.cost.totalFromProvider` | as on `toolResult` |
| tool_execution_update | `partialResult.isError` | **not sent**: a call that still runs hasn't failed |
| tool_execution_update | `partialResult.terminate` | **not sent**: it counts on the last result only |
