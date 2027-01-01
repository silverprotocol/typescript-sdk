<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What @silverprotocol/pi does with what it gets

For Pi's `Agent` (`@earendil-works/pi-agent-core`), read at version 1.12.0. The [README](./README.md) says what your app has to do;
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
| `message_end/assistant` `message` | `message.metadata` `metadata`. Of its members: `responseModel`, `responseId`, `endTurn`, `timestamp`, `durationMs`. What the provider or Pi says of one reply. The ids are sent as they are. |
| `message_end/assistant` `message.stopReason` | `message.metadata` `metadata.stopReason`, `turn.done` `finishReasonRaw`. In `turn.done` only for the last reply, and only `deferred` or a word that this package doesn't know. |
| `message_end/assistant` `message.rawStopReason` | `message.metadata` `metadata.rawStopReason`. The provider's own word. A known one of the last reply also decides the `finishReason` of `turn.done`. |
| `message_end/assistant` `message.usage.cacheWrite1h` | `message.metadata` `metadata.cacheWrite1h` |
| `message_end/assistant` `message.usage.imageOutput` | `message.metadata` `metadata.imageOutput` |
| `message_end/assistant` `message.usage.totalTokens` | `message.metadata` `metadata.providerTotalTokens`. Only where it isn't the sum of the counts beside it. |
| `message_end/assistant` `message.deferred` | `message.metadata` `metadata.deferred`. Of its members: `provider`, `modelId`, `api`, `id`, `expiresAt`, `pollAfterMs`. A reply that the provider only promised. |
| `message_end/assistant` `message.content[].id` | `tool.start` `toolMetadata.piToolCallId`, `tool.start` `toolCallId`, `tool.args.delta` `toolCallId`, `tool.args.assembled` `toolCallId`. Only where Pi uses an id a second time in a run. The second call then has an id of its own in our events, and `toolCallId` is the first call's. |
| `tool_execution_end` `result.usage`, also `message_end/toolResult` `message.usage`, also `tool_execution_update` `partialResult.usage` | `tool.done` `_meta["silverprotocol/piToolRun"].usage`. Of its members: `input`, `output`, `cacheRead`, `cacheWrite`, `cacheWrite1h`, `reasoning`, `imageOutput`, `totalTokens`. The tokens that a tool used itself. They are in no other count. |
| `tool_execution_end` `durationMs`, also `message_end/toolResult` `message.durationMs` | `tool.done` `_meta["silverprotocol/piToolRun"].durationMs` |
| `tool_execution_end` `result.terminate` | `tool.done` `_meta["silverprotocol/piToolRun"].terminate`. Whether the tool, or your hook, asked Pi to stop. |
| `message_end/toolResult` `message.toolName` | `tool.done` `_meta["silverprotocol/piToolRun"].toolName`. Only for a result that your app brings in a later run, where the call itself isn't in the stream. |
| `tool_execution_end` `result.content[].resource`, also `message_end/toolResult` `message.content[].resource` | `tool.done` `content[].raw.resource`. The tool wrote it, so it goes out whole. A part of the type `resource`, from an MCP server. The whole part goes out in the block's `raw`. |
| `tool_execution_end` `result.content[].uri`, also `message_end/toolResult` `message.content[].uri` | `tool.done` `content[].uri`. The tool wrote it, so it goes out whole. A part of the type `resource_link`, from an MCP server. It goes out as a `resource-link` block. Members that the block doesn't have, or of another type, stand in the `raw` of one right behind it. One without a text as its `uri` goes out whole, in `raw`. |
| `tool_execution_end` `result.content[].textSignature`, also `message_end/toolResult` `message.content[].textSignature`, also `tool_execution_update` `partialResult.content[].textSignature` | `tool.done` `content[].providerMetadata.textSignature`. The tool wrote it, so it goes out whole. Pi's types allow a signature on a text in a tool's result. No provider gets it back from there. |
| `tool_execution_end`, everything in `result.content[]`, also `message_end/toolResult`, also `tool_execution_update` | `tool.done` `content[].raw`. The tool wrote it, so it goes out whole. A part of a kind that this version doesn't know, or a broken one, in the block's `raw`. Also from a tool server that you connected. |
| `tool_execution_end` `result.content[].thinking`, also `message_end/toolResult` `message.content[].thinking`, also `tool_execution_update` `partialResult.content[].thinking` | `tool.done` `content[].raw.thinking`. The tool wrote it, so it goes out whole. A part of the type `thinking` belongs to a reply. In a tool's result it goes out whole, in the block's `raw`. |
| `tool_execution_end` `result.content[].arguments`, also `message_end/toolResult` `message.content[].arguments`, also `tool_execution_update` `partialResult.content[].arguments` | `tool.done` `content[].raw.arguments`. The tool wrote it, so it goes out whole. The same for a part of the type `toolCall`. |
| `message_end/assistant` `message.content[].data` | `content.block` `block.raw.data`. A picture that the model wrote. The whole part goes out in the block's `raw`: `type`, `data` and `mimeType`. |
| `message_start/system` `message.toolsAdded` | `ext.silverprotocol.system-message-omitted` `toolsAdded`. Only how many tools there are, not which. |
| `message_start/system` `message.toolsRemoved` | `ext.silverprotocol.system-message-omitted` `toolsRemoved`. Only how many tools there are, not which. |
| `CustomAgentMessages`, everything in `message` | `ext.silverprotocol.frame` `frame`. Your app wrote it, so it goes out whole. Its role stands in `kind`. Put nothing private there. Live only: it is not in the record. With the option `savedMessages`, only the role stands here, and `ext.agjson.left-out` follows; of a type that you name there, the members that you list go out in a stored notice instead, and nothing here. |
| `message_start/user` `message.role` | `ext.silverprotocol.frame` `frame.role`. Your app wrote it, so it goes out whole. Of the kind `user`: a mark for a message that a person sent into the run, and no word of it. Only for one that Pi delivers after the run's first reply is complete, so never for the prompt. Live only. |
| `response.output_item.done` in `__host_provider_event__` `data.item.phase`, also `response.output_item.added` | `text.end` `providerMetadata.phase`. `commentary` also gives the text's `phase` `interim`. |

## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

| What comes in | Why it stays out |
| --- | --- |
| `message_end/assistant` `message.diagnostics[].error.message` | Pi's own words about a failure inside it. |
| `message_end/assistant` `message.diagnostics[].error.name` | As the message. |
| `message_end/assistant` `message.diagnostics[].error.stack` | Paths on your server. |
| `message_end/assistant` `message.diagnostics[].timestamp` | The reply has a time of its own. |
| `message_end/assistant` `message.deferred.data` | Pi's own state for fetching the reply later. |
| `tool_execution_end` `result.details`, also `message_end/toolResult` `message.details`, also `tool_execution_update` `partialResult.details` | The tool's own record: it can hold local paths, and the model never reads it. Where it held something, `detailsOmitted: true` stands in `_meta["silverprotocol/piToolRun"]` of the result, and nothing else of it. |
| `tool_execution_end` `result.nestedCalls`, also `message_end/toolResult` `message.nestedCalls`, also `tool_execution_update` `partialResult.nestedCalls` | Calls that the tool made itself, with their arguments. Where it held something, `nestedCallsOmitted: true` stands in `_meta["silverprotocol/piToolRun"]` of the result, and nothing else of it. |
| `message_end/assistant` `message.diagnostics[].details` | Pi's own record of a failure inside it. With `carryDiagnostics`: where it held something, `detailsOmitted: true` stands in the entry of `metadata.diagnostics`, and nothing else of it. |
| `message_end/assistant` `message.content[].thinkingSignature.content` | Of a reasoning item of OpenAI's Responses API that goes out in its parts: an empty `content`, and with it the item's `type`, a `status` of `completed`, and where one part of its summary ends and the next begins. Its words, its id and its sealed part go out, each in its own place. An item that holds anything else, or no sealed part, goes out whole. **A later request may need it back;** see section 4. The README says how to make the item again. |
| `message_end/assistant` `message.providerThinkingLevel` | The provider's name for the thinking level. **A later request may need it back;** see section 4. Pi has it in its own messages: keep those for the next request. |
| `message_end/toolResult` `message.timestamp`; `message_end/system` `message.timestamp` | Says only when Pi wrote the message. |
| `tool_execution_update` `partialResult.terminate` | Counts only on the last result. |
| `tool_execution_update` `partialResult.isError` | A call that still runs hasn't failed. |
| `message_end/assistant` `message.errorMessage` | Of a reply that was stopped: that it was stopped is what the turn's end says. |
| `tool_execution_end` `result.isError` | Pi puts its answer into the event's own `isError`, which goes out. |
| `tool_execution_start` `args`, also `tool_execution_update` | What the tool gets. The arguments go out as the model wrote them, with the call. |
| `message_end/system` `message.content`, also `message.sections`, also `message_start/system` | Your prompt. |
| `message_end/user` `message`, also `message_start/user` | Pi repeats what your app sent. No word of it goes out; one that came into the run has a mark, see the first list. |
| `message_update` `assistantMessageEvent.partial` | Repeats the reply so far. |
| `agent_end` `messages` | Repeats every message of the run. |
| `turn_end` `toolResults` | Repeats the results of the step. |
| `__host_provider_event__`, everything in `data` | Everything else in a provider's own event. Sources, citations, a refusal, a phase and a blocked prompt do go out. |
| `__host_provider_event__` `data.candidates[].groundingMetadata.groundingChunks[].retrievedContext.uri` | Where a document of yours is kept. |
| `__host_provider_event__` `data.candidates[].groundingMetadata.groundingChunks[].retrievedContext.text` | What the search read can be more than the answer shows. |

## 3. Sent only if you ask for it

| Option | What | Where it stands then | What stands there otherwise |
| --- | --- | --- | --- |
| `carryCost` | What a reply cost (`message_end/assistant` `message.usage.cost.total`) | `message.metadata` `metadata.cost.total` | nothing |
|  |  | `message.end` `usage.costUsd` | nothing |
|  |  | `step.done` `usage.costUsd` | nothing |
|  |  | `turn.done` `usage.costUsd` | nothing |
|  |  | `turn.error` `usage.costUsd`, if the run fails | nothing |
| `carryCost` | Of that, the cost of the input (`message_end/assistant` `message.usage.cost.input`) | `message.metadata` `metadata.cost.input` | nothing |
| `carryCost` | Of that, the cost of the output (`message_end/assistant` `message.usage.cost.output`) | `message.metadata` `metadata.cost.output` | nothing |
| `carryCost` | Of that, the cost of reading the cache (`message_end/assistant` `message.usage.cost.cacheRead`) | `message.metadata` `metadata.cost.cacheRead` | nothing |
| `carryCost` | Of that, the cost of writing the cache (`message_end/assistant` `message.usage.cost.cacheWrite`) | `message.metadata` `metadata.cost.cacheWrite` | nothing |
| `carryCost` | Whether the provider reported the cost, or Pi worked it out (`message_end/assistant` `message.usage.cost.totalFromProvider`) | `message.metadata` `metadata.cost.totalFromProvider` | nothing |
| `carryCost` | The same for a tool's cost (`tool_execution_end` `result.usage.cost.totalFromProvider`, also `message_end/toolResult` `message.usage.cost.totalFromProvider`, also `tool_execution_update` `partialResult.usage.cost.totalFromProvider`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.totalFromProvider` | nothing |
| `carryCost` | What a tool cost by itself: the input (`tool_execution_end` `result.usage.cost.input`, also `message_end/toolResult` `message.usage.cost.input`, also `tool_execution_update` `partialResult.usage.cost.input`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.input` | nothing |
| `carryCost` | What a tool cost by itself: the output (`tool_execution_end` `result.usage.cost.output`, also `message_end/toolResult` `message.usage.cost.output`, also `tool_execution_update` `partialResult.usage.cost.output`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.output` | nothing |
| `carryCost` | What a tool cost by itself: reading the cache (`tool_execution_end` `result.usage.cost.cacheRead`, also `message_end/toolResult` `message.usage.cost.cacheRead`, also `tool_execution_update` `partialResult.usage.cost.cacheRead`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.cacheRead` | nothing |
| `carryCost` | What a tool cost by itself: writing the cache (`tool_execution_end` `result.usage.cost.cacheWrite`, also `message_end/toolResult` `message.usage.cost.cacheWrite`, also `tool_execution_update` `partialResult.usage.cost.cacheWrite`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.cacheWrite` | nothing |
| `carryCost` | What a tool cost by itself, all of it (`tool_execution_end` `result.usage.cost.total`, also `message_end/toolResult` `message.usage.cost.total`, also `tool_execution_update` `partialResult.usage.cost.total`) | `tool.done` `_meta["silverprotocol/piToolRun"].usage.cost.total` | nothing |
| `carrySessionSettings` | The thinking level that you set (`message_end/assistant` `message.thinkingLevel`) | `message.metadata` `metadata.thinkingLevel` | nothing |
| `carryDiagnostics` | What went wrong inside Pi without ending the reply (`message_end/assistant` `message.diagnostics[].type`) | `message.metadata` `metadata.diagnostics[].type` | nothing |
| `carryDiagnostics` | Its error code (`message_end/assistant` `message.diagnostics[].error.code`) | `message.metadata` `metadata.diagnostics[].code` | nothing |
| `carryErrorText` | Why the run failed (`message_end/assistant` `message.errorMessage`) | `turn.error` `message` | “The request failed. Details are not shown.” |
|  |  | `turn.done` `outcome.message`, if the model refused, or the reply was blocked | “The request failed. Details are not shown.” |
| `carryErrorText` | Why a tool failed, where Pi doesn't say whose words these are (`tool_execution_end` `result.content[].text`, also `message_end/toolResult` `message.content[].text`) | `tool.done` `content[].text` | “The tool call failed. Details are not shown.” |
| `carryErrorText` | Why Pi couldn't read a call's arguments (`message_end/assistant` `message.content[].argumentsError`) | `tool.args.assembled` `toolMetadata.argumentsError` | “The request failed. Details are not shown.” |
| `carryOriginal` | An event that this version doesn't know (`AgentEvent`) | `ext.silverprotocol.unparsed` `native` | only its name, in `name` |
| `carryOriginal` | A part that this version doesn't know (`message_end/assistant`, everything in `message.content[]`) | `content.block` `block.raw`, in a reply | only its name |
| `carryOriginal` | A member that Pi's types don't declare, for example a new one in `usage` (`message_end/assistant`, everything in `message`) | `ext.silverprotocol.unparsed` `native` | only its name, in `name` |

## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `thinkingSignature` | OpenAI, OpenAI-compatible servers | sent: `reasoning.end` `providerMetadata.thinkingSignature`. Not sent: a reasoning item of OpenAI's Responses API whose words, id and sealed part all have a place of their own | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js |
| `encrypted_content` | OpenAI | sent: `reasoning.opaque` `value` | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js |
| `id` | OpenAI | sent: `reasoning.opaque` `itemId` | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js |
| `thinkingSignature` | Anthropic, Google, Amazon Bedrock | sent: `reasoning.opaque` `value` | source, @earendil-works/pi-ai 1.12.0, api/anthropic-messages.js, api/google-shared.js, api/bedrock-converse-stream.js |
| `textSignature` | OpenAI, Google | sent: `text.end` `providerMetadata.textSignature` | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js, api/google-shared.js |
| `thoughtSignature` | Google, OpenAI-compatible servers | sent: `tool.args.assembled` `signature` | source, @earendil-works/pi-ai 1.12.0, api/google-shared.js, api/openai-completions-reasoning.js |
| `namespace` | OpenAI | sent: `tool.args.assembled` `providerMetadata.namespace` | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js |
| `api` | every provider | sent: `message.metadata` `metadata.api`. Not sent: a known form of a key in it | source, @earendil-works/pi-ai 1.12.0, api/transform-messages.js |
| `provider` | every provider | sent: `message.metadata` `metadata.provider`. Not sent: a known form of a key in it | source, @earendil-works/pi-ai 1.12.0, api/transform-messages.js |
| `model` | every provider | sent: `message.start` `model`. Not sent: a known form of a key in it | source, @earendil-works/pi-ai 1.12.0, api/transform-messages.js |
| `message.content[].thinkingSignature.content` | OpenAI | **not sent** (on `message_end/assistant`) | source, @earendil-works/pi-ai 1.12.0, api/openai-responses-shared.js |
| `message.providerThinkingLevel` | Anthropic, OpenAI | **not sent** (on `message_end/assistant`) | source, Pi 1.12.0 |

## 5. What is taken out or replaced

| What | Rule | Where |
| --- | --- | --- |
| A member named `__proto__`. | §13.7 | everywhere |
| Known forms of keys inside a name or a stop reason of a reply. | §12, withholding | `message.start` `model`, `message.metadata` `metadata`, `turn.done` `finishReasonRaw` |
| The id of a reply, or of a deferred one, whole, if it has a known form of a key in it: with a piece replaced it would lead nowhere. | §12, withholding | `message.metadata` `metadata.responseId`, `message.metadata` `metadata.deferred.id` |
| The `url` of a question, if it is no web address or has a user name or password in it; and any other address of the question that has one in it. | §12, withholding | `hitl.ask` `url`, `turn.done` `outcome.asks[].url` |
| Members named for a credential, in the original of something that this version doesn't know. | §12, withholding | `ext.silverprotocol.unparsed` `native`, `content.block` `block.raw` |
| The thinking tokens of a turn, if one of its replies doesn't report them: Pi leaves the count out where a provider gives none, and the sum would be too low. The output tokens hold them too. | §8.0 item 4 | `turn.done` `usage.reasoningTokens`, `turn.error` `usage.reasoningTokens` |
| The words of a failure where they stand a second time, whole, in something that goes out unread; the fixed text takes their place, unless `carryErrorText` is on. A single word of up to 24 letters, digits, `_` and `-` stays, and so does what your app or a tool wrote. | §8.0 item 54 | `message.metadata` `metadata`, `tool.done` `_meta["silverprotocol/piToolRun"]`, `text.end` `providerMetadata`, `ext.silverprotocol.unparsed` `native`, `content.block` `block.raw`, but not `message.metadata` `metadata.rawStopReason` |

## 6. When something fails

What clients read. With `carryErrorText: true` they read the framework's own text instead.

| What fails | The reason stands in | Clients read | In |
| --- | --- | --- | --- |
| A request to the model fails | `message_end/assistant` `message.errorMessage` | “The request failed. Details are not shown.” | `turn.error` `message` |
| The model refuses, or its reply is blocked: `message.rawStopReason` says so (read at @earendil-works/pi-ai 1.12.0) | `message_end/assistant` `message.errorMessage` | “The request failed. Details are not shown.” | `turn.done` `outcome.message` |
| A tool or a hook throws, Pi can't run a call, or your hook blocks one without `terminate: true`: `isError` is true, and the result has no `isError` of its own (read at @earendil-works/pi-agent-core 1.12.0, agent-loop.js) | `tool_execution_end` `result.content[].text` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| A failed result that your app brings after an approval | `message_end/toolResult` `message.content[].text` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| Pi can't read a call's arguments | `message_end/assistant` `message.content[].argumentsError` | “The request failed. Details are not shown.” | `tool.args.assembled` `toolMetadata.argumentsError` |
| Your hook blocks a call with `terminate: true` | `tool_execution_end` `result.content[].text` | your app's own words | `tool.done` `content[].text` |
| Your hook blocks a call for which you reported a refusal | `tool_execution_end` `result.content[].text` | your app's own words | `tool.done` `content[].text` |
| Your app reports that the run failed | `__host_error__` `message` | your app's own words | `turn.error` `message` |
| A tool returns its failure itself, with `isError: true` in its result | `tool_execution_end` `result.content[].text` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |

**This package's own words:**

| Words | When |
| --- | --- |
| `Not all details of this call can be shown. If you say yes, it runs with those too.` | At the end of a question's `message`: its call has arguments that no event can hold, or your app handed on others than the card shows. |
| `Not all details of this call can be shown, so it shouldn't run. Please say no.` | The same, for a call that your client runs. |
| `This call was not run: its arguments are not the ones that were approved.` | As the result of a call: the package's check refused it before the tool. |
| `The run ended with an error` | The run failed, and neither Pi nor your app gave a reason. |
| `It is not known whether this call ran.` | Your app brings a failed result for a call that may have run before your server stopped. |
| `The app's report <name> could not be read.` | Your app reported something in a form that this package can't read. The event is an `error` that ends no turn. |

**Sentences of the framework that go out as they are:** 

| Sentence | Read at | In |
| --- | --- | --- |
| `Operation aborted` | @earendil-works/pi-agent-core 1.12.0, agent-loop.js | `tool.done` `content[].text` |
| `Tool execution was blocked` | @earendil-works/pi-agent-core 1.12.0, agent-loop.js | `tool.done` `content[].text` |

**Removed from a failure's text, also with the option:** known forms of keys, tokens and passwords.

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**

| Where | Why | What you can do |
| --- | --- | --- |
| `tool.done` `content` | What a tool returns is its own answer, also with `isError: true` in the tool's result. Known forms of keys are removed from a result that is marked as failed, whether it is your own tool's or an MCP server's. A failure that a tool reports without `isError: true` is an ordinary result and goes out as it is. | Return a failure with `isError: true`, and word it for your clients in the tool or in Pi's `afterToolCall` hook. |
| `tool.done` `structuredContent` | As the content, and known forms of keys are removed here too if the result is marked as failed. | Put what a client must not see into `details`, which this version doesn't send. |
| `hitl.ask` `message` | Your app's own question. | Never put an error object or its message into a question. |

## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

| Where | Member | An unknown word gives |
| --- | --- | --- |
| `AgentEvent` | `type` | a notice for the event |
| `message_update` | `assistantMessageEvent.type` | a notice in place of the part |
| `message_end/assistant` | `message.content[].type` | a notice in place of the part |

An unknown word in one of these is a value, and is sent as it came:

| Where | Member | Sent in |
| --- | --- | --- |
| `message_end/assistant` | `message.stopReason` | `turn.done` `finishReasonRaw` |
