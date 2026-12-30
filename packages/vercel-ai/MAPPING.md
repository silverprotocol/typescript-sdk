<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What @silverprotocol/vercel-ai does with what it gets

For the Vercel AI SDK (`ai`), read at version 7.1.21. The [README](./README.md) says what your app has to do;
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
| `steering-message` | `ext.vercel.frame` `frame`. Its `kind` is `steering-message`. Of its members: `type`, `id`, `message`, `stepNumber`. `message` goes out whole, because your app wrote it. |
| `custom` | `ext.vercel.frame` `frame`. Its `kind` is `custom`. Of its members: `type`, `kind`, `providerMetadata` with the set “provider metadata”. Of a provider that this package doesn't know, only a part that holds a member of the set “goes back”. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |
| `reasoning-file` | `ext.vercel.frame` `frame`. Its `kind` is `reasoning-file`. Of its members: `type`, `file`, `providerMetadata` with the set “provider metadata”. A file that belongs to the thinking, with its bytes. |
| `raw` | `ext.vercel.frame` `frame`. Its `kind` is `raw`. Of its members: `type`, `rawValue`. Only with the SDK's own `includeRawChunks`. |
| `tool-approval-request` | `ext.vercel.frame` `frame`. Its `kind` is `tool-approval-request`. Of its members: `type`, `approvalId`, `toolCallId`, `reason`, `isAutomatic`, `providerExecuted`, `inputSchemaInput`, `toolCall.type`, `toolCall.toolCallId`, `toolCall.toolName`, `toolCall.input`, `toolCall.title`, `toolCall.dynamic`, `toolCall.invalid`, `toolCall.error`, `toolCall.providerExecuted`, `toolCall.toolMetadata`, `toolCall.providerMetadata` with the set “provider metadata”. Only a request that your `toolApproval` has already answered, one without a usable id, and a repeated one. Every other one is a question. |
| `tool-approval-response` | `ext.vercel.frame` `frame`. Its `kind` is `tool-approval-response`. Of its members: `type`, `approvalId`, `toolCallId`, `approved`, `reason`, `providerExecuted`, `toolCall.type`, `toolCall.toolCallId`, `toolCall.toolName`, `toolCall.input`, `toolCall.title`, `toolCall.dynamic`, `toolCall.invalid`, `toolCall.error`, `toolCall.providerExecuted`, `toolCall.toolMetadata`, `toolCall.providerMetadata` with the set “provider metadata” |
| `start-step` `warnings` | `ext.vercel.warnings` `warnings`. Of its members: `[].type`, `[].feature`, `[].details`, `[].setting`, `[].message`. Only as a plain value: `[].type`, `[].feature`, `[].details`, `[].setting`, `[].message` |
| `text-end` `citations` | `ext.vercel.citations` `citations`. Of its members: `[].source.type`, `[].source.sourceType`, `[].source.id`, `[].source.url`, `[].source.title`, `[].source.filename`, `[].source.mediaType`, `[].startIndex`, `[].endIndex`, `[].citedText`, `[].source.providerMetadata` with the set “provider metadata”. Only the citations that AgJSON has no form for. The others stand at `text.end` `citations`. |
| `tool-result`, everything in `output` | `tool.done` `_meta["vercel/mcpResult"]`. The tool wrote it, so it goes out whole. Of an MCP tool's result, the members beside `content`, `structuredContent`, `_meta` and `isError`. |
| `tool-result`, everything in `output.content[]` | `tool.done` `content[].raw`. The tool wrote it, so it goes out whole. Of an MCP tool's result: a piece of a kind that AgJSON has no block for, and members that its block can't hold. |
| `finish-step` `providerMetadata.anthropic.stopDetails` | `message.metadata` `metadata.stopDetails`. Of its members: `type`, `category`, `explanation`, `recommendedModel`. Only as a plain value: `type`, `category`, `explanation`, `recommendedModel` |
| `finish-step` `providerMetadata.google.groundingMetadata`, also `providerMetadata.googleVertex.groundingMetadata`, also `providerMetadata.vertex.groundingMetadata` | `message.metadata` `metadata.groundingMetadata`. Of its members: `webSearchQueries`, `imageSearchQueries`, `retrievalQueries`, `groundingSupports[].segment.startIndex`, `groundingSupports[].segment.endIndex`, `groundingSupports[].segment.partIndex`, `groundingSupports[].segment.text`, `groundingSupports[].groundingChunkIndices`, `groundingSupports[].confidenceScores`. Only as a plain value: `webSearchQueries`, `imageSearchQueries`, `retrievalQueries`, `groundingSupports[].segment.startIndex`, `groundingSupports[].segment.endIndex`, `groundingSupports[].segment.partIndex`, `groundingSupports[].segment.text`, `groundingSupports[].groundingChunkIndices`, `groundingSupports[].confidenceScores`. A piece of the answer that rests on a page stands at `text.end` `citations` instead, where its place in the text is right. |
| `finish-step` `response.id` | `message.metadata` `metadata.responseId` |
| `finish-step` `response.modelId` | `message.metadata` `metadata.model` |
| `text-start` `providerMetadata` | `text.start` `providerMetadata`. Of its members: the set “provider metadata”. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |
| `text-delta` `providerMetadata` | `text.delta` `providerMetadata`. Of its members: the set “provider metadata”. Of a piece that has a text, only Google's `thoughtSignature` goes out; no provider that we read puts anything else there. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |
| `text-end` `providerMetadata` | `text.end` `providerMetadata`. Of its members: the set “provider metadata”. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |
| `source` `providerMetadata` | `source` `providerMetadata`. Of its members: the set “provider metadata”. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |
| `file` `providerMetadata` | `content.block` `block.providerMetadata`. Of its members: the set “provider metadata”. What the sets name goes out as a plain value. Only `caller`, `citations`, `from`, `to`, `reasoning_details` and what stands in Cohere's and OpenRouter's documents and files go out whole. |

**The sets:**

| Set | Members |
| --- | --- |
| goes back | `itemId`, `phase`, `reasoningEncryptedContent`, `encryptedContent`, `namespace`, `thoughtSignature`, `signature`, `interactionId`, `processingId`, `processingCallId`, `serverToolCallId`, `serverToolType`, `redactedData`, `redactedContent`, `serverName`, `caller`, `citations`, `from`, `to`, `reasoning_details` |
| openai metadata | `annotations[].type`, `annotations[].file_id`, `annotations[].filename`, `annotations[].index`, `annotations[].container_id`, `annotations[].start_index`, `annotations[].end_index`, `annotations[].url`, `annotations[].title`, `type`, `fileId`, `containerId`, `index` |
| anthropic metadata | `type`, `fileId`, `requestId`, `pageAge`, `citedText`, `encryptedIndex`, `startPageNumber`, `endPageNumber`, `startCharIndex`, `endCharIndex`, `cited_text`, `encrypted_index`, `url`, `title`, `source`, `file_id`, `document_index`, `document_title`, `search_result_index`, `start_char_index`, `end_char_index`, `start_page_number`, `end_page_number`, `start_block_index`, `end_block_index`, `id`, `model`, `usage.input_tokens`, `usage.output_tokens`, `usage.cache_creation_input_tokens`, `usage.cache_read_input_tokens`, `usage.service_tier`, `usage.inference_geo`, `usage.speed`, `usage.output_tokens_details.thinking_tokens`, `usage.iterations[].type`, `usage.iterations[].model`, `usage.iterations[].input_tokens`, `usage.iterations[].output_tokens`, `usage.iterations[].cache_creation_input_tokens`, `usage.iterations[].cache_read_input_tokens`, `usage.iterations[].cache_creation.ephemeral_5m_input_tokens`, `usage.iterations[].cache_creation.ephemeral_1h_input_tokens`, `usage.cache_creation.ephemeral_5m_input_tokens`, `usage.cache_creation.ephemeral_1h_input_tokens`, `usage.server_tool_use.web_search_requests`, `usage.server_tool_use.web_fetch_requests` |
| google metadata | `thought`, `promptFeedback.blockReason` |
| cohere metadata | `start`, `end`, `text`, `sources[].type`, `sources[].id`, `sources[].document`, `sources[].tool_output`, `citationType` |
| perplexity metadata | `resultId`, `snippet`, `date`, `lastUpdated`, `source` |
| openrouter metadata | `content`, `startIndex`, `endIndex`, `annotations[].type`, `annotations[].file.hash`, `annotations[].file.name`, `annotations[].file.content` |
| provider metadata | `.*` with the set “goes back”, `openai` with the set “openai metadata”, `azure` with the set “openai metadata”, `anthropic` with the set “anthropic metadata”, `google` with the set “google metadata”, `googleVertex` with the set “google metadata”, `vertex` with the set “google metadata”, `cohere` with the set “cohere metadata”, `perplexity` with the set “perplexity metadata”, `openrouter` with the set “openrouter metadata” |

## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

| What comes in | Why it stays out |
| --- | --- |
| `ping` | Says only that the connection is alive. |
| `start-step` `request` | The request to the provider, with its messages and headers. |
| `finish-step` `performance` | Speed figures of a step. |
| `finish-step` `usage.raw` | The provider's own form of the token counts. |
| `finish` `totalUsage.raw` | The same for the whole run. |
| `finish-step` `response.headers` | The provider's answer: its headers. |
| `finish-step` `response.timestamp` | When the answer began. |
| `finish-step` `usage.inputTokenDetails.noCacheTokens`; `finish` `totalUsage.inputTokenDetails.noCacheTokens` | Tokens that no cache was used for: the count less the cached ones. |
| `finish-step` `usage.outputTokenDetails.textTokens`; `finish` `totalUsage.outputTokenDetails.textTokens` | Tokens of the text: the count less those of the thinking. |
| `file` `file.uint8Array`; `reasoning-file` `file.uint8Array` | The same bytes in another form. |
| `file` `file.text`; `reasoning-file` `file.text` | The same bytes as text. |
| `file` `file.providerMetadata`; `reasoning-file` `file.providerMetadata` | In a stream the SDK never fills it. The part's own metadata goes out. |
| `reasoning-start` `providerMetadata.*.itemId`; `reasoning-delta` `providerMetadata.*.itemId` | The end of the thinking has it, too. With `carryOriginal: true` it goes out all the same. |
| `tool-result` `toolName`, `title`, `toolMetadata.clientName`, `providerExecuted`; `tool-error` `toolName`, `title`, `toolMetadata.clientName`, `providerExecuted`; `tool-output-denied` `toolName`, `dynamic`, `providerExecuted` | The call has it, too. |
| `tool-result` `providerMetadata.*.itemId`; `tool-error` `providerMetadata.*.itemId` | No provider that we read takes it back from a result. With `carryOriginal: true` it goes out all the same. |
| `finish-step` `providerMetadata.openai.logprobs` | Word probabilities. |
| `finish-step` `providerMetadata.openai.serviceTier` | The provider's price class. |
| `finish-step`, everything in `providerMetadata` | What a provider says of a whole step, such as its safety ratings, its own token counts, or what it did with the context. All of it stays here, but for Anthropic's reason to stop and what Google says of its search (section 1, and the pages as sources and citations). No notice tells of a new member either. |
| `finish-step` `providerMetadata.anthropic.container` | The container in which its code ran. Your app can take it from the SDK's own steps and give it to the next request as a setting; the SDK doesn't do that by itself. **A later request may need it back;** see section 4. |
| `finish-step` `providerMetadata.openai.responseId` | The provider's id of the reply, for `previousResponseId`. Your app can take it from the SDK's own steps and give it to the next request as a setting; the SDK doesn't do that by itself. **A later request may need it back;** see section 4. |
| `finish-step` `providerMetadata.google.interactionId` | The id of the interaction, for `previousInteractionId`. Your app can take it from the SDK's own steps and give it to the next request as a setting; the SDK doesn't do that by itself. **A later request may need it back;** see section 4. |
| `finish-step` `providerMetadata.google.groundingMetadata.groundingChunks[].retrievedContext.text` | The text of a document that Google found. |
| `finish-step` `runningToolResults` | What the model is told of a tool that goes on in the background: that it still runs. The SDK puts it into the messages itself. **A later request may need it back;** see section 4. |
| `finish-step` `lateToolCallIds` | Which calls of earlier steps, whose tools went on in the background, had their result ready in this step. |
| `tool-input-start` `providerMetadata`; `tool-input-delta` `providerMetadata`; `tool-input-end` `providerMetadata` | The finished call has it, too. |
| `tool-call` `toolMetadata.toolName` | The tool's name at its server. The call has the tool's name for your app. |
| `tool-call` `toolMetadata.annotations` | What an MCP server says of its tool. Hints from outside, not to be trusted. |
| `error` `error.url` | The address that was asked. |
| `error` `error.requestBodyValues` | The request to the provider. |
| `error` `error.responseHeaders`, `error.responseBody`, `error.data` | The provider's answer. |
| `error` `error.cause` | The error behind it. |
| `tool-result` `providerMetadata.*.caller` | Says which program made the call. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `tool-call` `providerMetadata.*.signature` | Google's signature on a call in its Interactions API. A request goes without it. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `tool-result` `providerMetadata.*.signature` | The same on a result. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `reasoning-end` `providerMetadata.*.interactionId` | The id of the interaction. A text has it, too. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `tool-call` `providerMetadata.*.interactionId`; `tool-result` `providerMetadata.*.interactionId` | The id of the interaction. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `tool-call` `providerMetadata.*.serverName` | The MCP server that Anthropic reached. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `reasoning-end` `providerMetadata.*.reasoning_details` | OpenRouter's own form of the thinking. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `tool-call` `providerMetadata.*.reasoning_details` | The same on a call. **A later request may need it back;** see section 4. With `carryOriginal: true` it goes out all the same. |
| `finish-step` `providerMetadata.*.reasoning_details` | The same at the end of a step. **A later request may need it back;** see section 4. |
| `finish-step` `providerMetadata.*.annotations` | What OpenRouter read out of a file. **A later request may need it back;** see section 4. |

## 3. Sent only if you ask for it

| Option | What | Where it stands then | What stands there otherwise |
| --- | --- | --- | --- |
| `carryErrorText` | Why a run or a reply failed (`error` `error`) | `error` `message` | “The request failed. Details are not shown.” |
|  |  | `turn.error` `message` | “The request failed. Details are not shown.” |
| `carryErrorText` | Why a tool failed (`tool-error` `error`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `content[].text` | “The tool call failed. Details are not shown.” |
| `carryErrorText` | Why a call can't be read (`tool-call` `error`) | `ext.vercel.invalid-tool-call` `error` | “The request failed. Details are not shown.” |
| `carryErrorText` | Why a tool that the provider runs failed, by its result (`tool-result` `output.error`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `structuredContent.error` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `content[].text` | the result as text, with the fixed text in it |
| `carryCost` | What a reply cost, by a member that is named as a cost (`text-start` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `text.start` `providerMetadata.*.*` | nothing |
| `carryCost` | What a reply cost, by a member that is named as a cost (`text-delta` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `text.delta` `providerMetadata.*.*` | nothing |
| `carryCost` | What a reply cost, by a member that is named as a cost (`text-end` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `text.end` `providerMetadata.*.*` | nothing |
| `carryCost` | What a reply cost, by a member that is named as a cost (`source` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `source` `providerMetadata.*.*` | nothing |
| `carryCost` | What a reply cost, by a member that is named as a cost (`file` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `content.block` `block.providerMetadata.*.*` | nothing |
| `carryCost` | What a reply cost, by a member that is named as a cost (`custom` `providerMetadata.*`) The same kind of data can still go out, option or not: the provider's own answer, with the SDK's `includeRawChunks`. | `ext.vercel.frame` `frame.providerMetadata.*.*` | nothing |
| `carrySummary` | The summary that stands for earlier messages (Anthropic) (`text-delta` `text`) Without it these leave too: `content.block` `block.opaque.value`. | `content.block` `block.text` | a block of the type `compaction` without a text |
| `carryToolList` | Every tool that a connected server offers, with its description (`custom` `providerMetadata.anthropic.tools`) | `ext.vercel.frame` `frame.providerMetadata.anthropic.tools` | the list's sign, with the server's name |
| `carryOriginal` | A part that this version doesn't know (`TextStreamPart`) The same kind of data can still go out, option or not: what else you turn on: an original can hold a provider's own words. | `ext.vercel.unparsed` `native` | only its name, in `name` |
| `carryOriginal` | A member that a provider added, and of a thinking, a call or a result everything in the metadata (`TextStreamPart` `providerMetadata.*`) | `text.start` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `text.delta` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `text.end` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `reasoning.start` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `reasoning.delta` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `reasoning.end` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `tool.args.assembled` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `tool.done` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `source` `providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `content.block` `block.providerMetadata.*.*` | nothing there; a notice tells the member's name |
|  |  | `ext.vercel.frame` `frame.providerMetadata.*.*` | nothing there; a notice tells the member's name |

## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `itemId` | OpenAI, Azure, xAI; it counts under any provider's name | sent: `text.start` `providerMetadata.*.itemId`, `text.delta` `providerMetadata.*.itemId`, `text.end` `providerMetadata.*.itemId`, `reasoning.end` `providerMetadata.*.itemId`, `tool.args.assembled` `providerMetadata.*.itemId`, `content.block` `block._meta["vercel/itemId"]` | recorded, @ai-sdk/openai 4.0.145, @ai-sdk/xai 5.0.70 |
| `phase` | OpenAI, Azure; it counts under any provider's name | sent: `text.start` `providerMetadata.*.phase`, `text.delta` `providerMetadata.*.phase`, `text.end` `providerMetadata.*.phase` | recorded, @ai-sdk/openai 4.0.145 |
| `reasoningEncryptedContent` | OpenAI, Azure, xAI; it counts under any provider's name | sent: `reasoning.opaque` `value` | recorded, @ai-sdk/openai 4.0.145, @ai-sdk/xai 5.0.70 |
| `encryptedContent` | OpenAI, Azure; it counts under any provider's name | sent: `content.block` `block.opaque.value` | source, @ai-sdk/openai 4.0.145 |
| `namespace` | OpenAI, Azure; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.namespace` | source, @ai-sdk/openai 4.0.145 |
| `caller` | OpenAI, Azure, Anthropic; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.caller` | source, @ai-sdk/openai 4.0.145, @ai-sdk/anthropic 4.0.129 |
| `signature` | Anthropic; it counts under any provider's name | sent: `reasoning.opaque` `value` | recorded, @ai-sdk/anthropic 4.0.129 |
| `signature` | Google, Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/google 4.0.149 |
| `redactedData` | Anthropic, Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/anthropic 4.0.129 |
| `redactedContent` | Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/amazon-bedrock |
| `thoughtSignature` | Google, Perplexity; it counts under any provider's name | sent: `text.start` `providerMetadata.*.thoughtSignature`, `text.delta` `providerMetadata.*.thoughtSignature`, `text.end` `providerMetadata.*.thoughtSignature`, `reasoning.opaque` `value`, `tool.args.assembled` `signature`, `tool.done` `providerMetadata.*.thoughtSignature` | recorded, @ai-sdk/google 4.0.149 |
| `interactionId` | Google; it counts under any provider's name | sent: `text.start` `providerMetadata.*.interactionId`, `text.delta` `providerMetadata.*.interactionId`, `text.end` `providerMetadata.*.interactionId` | source, @ai-sdk/google 4.0.149 |
| `processingId` | Google; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.processingId` | source, @ai-sdk/google 4.0.149 |
| `processingCallId` | Google; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.processingCallId` | source, @ai-sdk/google 4.0.149 |
| `serverToolCallId` | Google; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.serverToolCallId`, `tool.done` `providerMetadata.*.serverToolCallId` | source, @ai-sdk/google 4.0.149 |
| `serverToolType` | Google; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.serverToolType`, `tool.done` `providerMetadata.*.serverToolType` | source, @ai-sdk/google 4.0.149 |
| `citations` | Anthropic; it counts under any provider's name | sent: `text.start` `providerMetadata.*.citations`, `text.delta` `providerMetadata.*.citations`, `text.end` `providerMetadata.*.citations` | source, @ai-sdk/anthropic 4.0.129 |
| `from` | Anthropic; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.from` | source, @ai-sdk/anthropic 4.0.129 |
| `to` | Anthropic; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.to` | source, @ai-sdk/anthropic 4.0.129 |
| `reasoning_details` | OpenRouter; it counts under any provider's name | sent: `text.start` `providerMetadata.*.reasoning_details`, `text.delta` `providerMetadata.*.reasoning_details`, `text.end` `providerMetadata.*.reasoning_details` | source, @openrouter/ai-sdk-provider |
| `providerMetadata.anthropic.container` | Anthropic | **not sent** (on `finish-step`) | source, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.openai.responseId` | OpenAI | **not sent** (on `finish-step`) | source, @ai-sdk/openai 4.0.145 |
| `providerMetadata.google.interactionId` | Google | **not sent** (on `finish-step`) | source, @ai-sdk/google 4.0.149 |
| `runningToolResults` | every provider | **not sent** (on `finish-step`) | source, ai 7.1.21 |
| `providerMetadata.*.caller` | OpenAI, Anthropic | **not sent** (on `tool-result`) | source, @ai-sdk/openai 4.0.145, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.*.signature` | Google | **not sent** (on `tool-call`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.signature` | Google | **not sent** (on `tool-result`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `reasoning-end`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `tool-call`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `tool-result`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.serverName` | Anthropic | **not sent** (on `tool-call`) | source, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `reasoning-end`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `tool-call`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `finish-step`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.annotations` | OpenRouter | **not sent** (on `finish-step`) | source, @openrouter/ai-sdk-provider |

## 5. What is taken out or replaced

| What | Rule | Where |
| --- | --- | --- |
| The signature of a request for approval | §8.0 item 53 | everywhere |
| The exact words of a failure, where a later part that is only passed on repeats them. The fixed text stands there. A message that your app adds during the run is not touched, nor a text like a code, up to 24 letters, digits, `_` and `-` | §8.0 item 54 | everywhere |
| A member named `__proto__` | §13.7 | everywhere |
| A token for credit that Anthropic gives with a refusal | §13.10 | everywhere |
| Known forms of keys, tokens and passwords in what a provider or the SDK wrote beside the answer. The ids by which calls, texts and messages are found stay as they are | §13.21 | everywhere |
| A value that its name says to be a credential, inside an object that goes back to a provider under any name | §13.21 | everywhere |
| An item id, or a reply's id, that is very long, or that a cleaner would change. It's left out whole, because a wrong id is worse than none | §13.21 | `message.metadata` `metadata.responseId`, `ext.vercel.frame` `frame.providerMetadata.*.id`, `text.start` `providerMetadata.*.itemId`, `tool.args.assembled` `providerMetadata.*.itemId`, `reasoning.end` `providerMetadata.*.itemId` |
| In the provider's own answer: the credentials that a request gave it for an MCP server | §13.21 | `ext.vercel.frame` `frame.rawValue` |
| On a call: a `caller` of the type `direct`. It says only that the model made the call itself. With `carryOriginal: true` it goes out | §8.0, On request | `tool.args.assembled` `providerMetadata.*.caller` |
| A member that this version doesn't know, in a place that isn't passed on itself: the `providerMetadata` of a step's end, a tool's `toolMetadata`, a `usage`, and beside the known members of a part. No notice tells of it | §8.0, Members | everywhere |
| The token counts of a turn that ended well, if one of its steps reported no count at all. The SDK counts that step as 0, and its total would look whole. Add up the `usage` of the messages instead: that is the least it was | §8.0 item 4 | `turn.done` `usage` |
| After your app has reported that it stopped the run: the text, the thinking, the pieces of a call's input and the ends of the steps that the SDK still gives. Of anything else that comes then, such as the result of a tool that ran on, clients get a notice (`ext.vercel.unparsed`, `unplaced`) with its name, not its content | §8, Host obligation 9 | everywhere |
| A text that a tool returned, a second time as data. It stands once, in `content`. Every other value stands there as JSON and in `structuredContent` as it is. If the app names a view for the tool, the text is in `uiData` as well. An MCP tool's result stays as its server sent it | §2.1 | `tool.done` `structuredContent` |

## 6. When something fails

What clients read. With `carryErrorText: true` they read the framework's own text instead.

| What fails | The reason stands in | Clients read | In |
| --- | --- | --- | --- |
| A run or a reply fails | `error` `error` | “The request failed. Details are not shown.” | `error` `message`, `turn.error` `message` |
| A tool throws, or its MCP server can't be reached | `tool-error` `error` | “The tool call failed. Details are not shown.” | `tool.done` `errorText`, `tool.done` `content[].text` |
| The model calls a tool in a way that can't be read | `tool-call` `error` | “The request failed. Details are not shown.” | `ext.vercel.invalid-tool-call` `error` |
| A call to an MCP server that OpenAI runs: its result has the type `call`, a `serverLabel` and an `error` that is not `null`; the call counts as failed. An `error` without a `message`, such as one that holds the tool's own answer, gives the fixed text on request, too (read at @ai-sdk/openai 4.0.145) | `tool-result` `output.error` | “The tool call failed. Details are not shown.” | `tool.done` `errorText`, `tool.done` `structuredContent.error`, `tool.done` `content[].text` |
| Another tool that the provider runs: its result has `isError` or `is_error` as `true`, or a `type` that ends in `error`; if it only has an `error`, only the texts in that member (read at @ai-sdk/anthropic 4.0.129) | `tool-result` `output` | “The tool call failed. Details are not shown.” | `tool.done` `structuredContent.*`, `tool.done` `content[].text` |
| A program that the provider runs: what it printed; its exit code or outcome says that it ended badly, and the call counts as a success (read at @ai-sdk/anthropic 4.0.129) | `tool-result` `output.stderr` | the words of the tool or the program, without known forms of keys | `tool.done` `structuredContent.stderr`, `tool.done` `content[].text` |
| Your app reports a failure: `message` is a text. A thrown error there gets the fixed text | `__host_error__` `message` | your app's own words | `error` `message`, `turn.error` `message` |
| A subagent fails | none |  |  |

**This package's own words:**

| Words | When |
| --- | --- |
| `Not all details of this call can be shown. If you say yes, it runs with those too.` | At the end of a question's `message`: its call has arguments that no event can hold. |
| `Failed to download a file: HTTP <status>` | A file for the model could not be loaded. Without a status, only the first part. |
| `The agent reached its step limit.` | The run ended at the limit you made with `stepLimit()`. |
| `provider error` | The run ended with an error, and the SDK gave none. |
| `normalizer error` | This package failed on a part. The run goes on. |
| `A report of the app can't be read.` | Your app pushed a report in a wrong form. |
| `Unknown error` | With the option on: an error that nobody can read. |
| `host iteration error` | Your app reported a failure without a text. |

**Sentences of the framework that go out as they are:** none.

**Removed from a failure's text, also with the option:** known forms of keys, tokens and passwords.

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**

| Where | Why | What you can do |
| --- | --- | --- |
| `ext.vercel.frame` `frame.rawValue` | The provider's own answer, which your app turned on. | Leave `includeRawChunks` off if a client may not read all of it. |
| `tool.done` `content` | What a tool itself returns as its failure is the tool's answer. Out of a failed result of an MCP server or of a provider's tool, known forms of keys are taken. What your own tool returns goes out as it is, a key in it too. | Word that text for your clients in your tool, and keep keys out of it. |

## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

| Where | Member | An unknown word gives |
| --- | --- | --- |
| `TextStreamPart` | `type` | a notice for the event |
| `custom` | `kind` | a notice for the event |
| `source` | `sourceType` | a notice for the event |

An unknown word in one of these is a value, and is sent as it came:

| Where | Member | Sent in |
| --- | --- | --- |
| `finish-step` | `rawFinishReason` | `message.metadata` `metadata.rawFinishReason` |
| `finish` | `rawFinishReason` | `turn.done` `finishReasonRaw` |
| `finish` | `stoppedBy` | `ext.vercel.stopped-by` `stoppedBy` |
| `tool-input-start` | `inputEncoding` | `ext.vercel.input-encoding` `inputEncoding` |
