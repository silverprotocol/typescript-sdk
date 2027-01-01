<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What @silverprotocol/openai-agents does with what it gets

For the OpenAI Agents SDK (`@openai/agents`), read at version 0.25.0. The [README](./README.md) says what your app has to do;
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
| `file_citation` | `ext.openai.late-citations` `annotations[]`, `source` `sourceId`, `source` `source.filename`. Of its members: `type`, `file_id`, `filename`, `index`. Its file is a `source` of the turn, with name and id. |
| `container_file_citation` | `ext.openai.late-citations` `annotations[]`, `source` `sourceId`, `source` `source.filename`, `text.end` `citations[]`. Of its members: `type`, `container_id`, `file_id`, `filename`, `start_index`, `end_index`. Its file is a `source` of the turn, and its place in the text a citation, if it comes before the text has ended. |
| `file_path` | `ext.openai.late-citations` `annotations[]`, `source` `sourceId`. Of its members: `type`, `file_id`, `index` |
| `url_citation` | `ext.openai.late-citations` `annotations[]`. Of its members: `type`, `url`, `title`, `start_index`, `end_index`. Only one that comes after its text has ended. In time, it is a citation of the text. |
| `web_search_call` `action.sources` | `tool.done` `content[].data`. Of its members: `[].type`, `[].url`, `[].name` |
| `file_search_call` `results` | `tool.done` `content[].data`. Of its members: `[].file_id`, `[].filename`, `[].score`, `[].text`, `[].attributes`. Only as a plain value: `[].file_id`, `[].filename`, `[].score`, `[].text`. `attributes` go out whole: they are your own, from when you stored the file. |
| `code_interpreter_call` `outputs[].logs` | `tool.done` `content[].text` |
| `code_interpreter_call` `outputs[].url` | `tool.done` `content[].source.url` |
| `image_generation_call` `revised_prompt` | `tool.done` `providerMetadata.revised_prompt` |
| `image_generation_call` `size` | `tool.done` `providerMetadata.size` |
| `image_generation_call` `quality` | `tool.done` `providerMetadata.quality` |
| `image_generation_call` `background` | `tool.done` `providerMetadata.background` |
| `image_generation_call` `action` | `tool.done` `providerMetadata.action` |
| `image_generation_call` `output_format` | `tool.done` `providerMetadata.output_format` |
| `mcp_call` `status` | `tool.done` `providerMetadata.status`. Any but `completed`. |
| `computer_call` `pending_safety_checks` | `tool.start` `providerMetadata.pendingSafetyChecks`, `hitl.ask` `message`, `turn.done` `outcome.asks[].message`. Of its members: `[].id`, `[].code`, `[].message`. Only as a plain value: `[].id`, `[].code`, `[].message`. The question has the messages, or the codes where there is no message: up to ten, each on one line of up to 500 characters. Known forms of keys are taken out. |
| `computer_call_result` `output.providerData.approvalStatus` | `tool.done` `providerMetadata.approvalStatus`. Of a refused action. |
| `computer_call_result` `output.providerData.message` | `tool.done` `providerMetadata.message`, `tool.done` `content[].text`. Your app wrote it, so it goes out whole. The reason of a no, unless it's a sentence of this package's converter. Known forms of keys are taken out. |
| `mcp_approval_response` `reason` | `tool.done` `providerMetadata.reason`. Your app wrote it, so it goes out whole. The reason of a no, unless it's a sentence of this package's converter. Known forms of keys are taken out. |
| `mcp_call` `approval_request_id` | `tool.start` `providerMetadata.approval_request_id`, `tool.start` `approvalCallId`. The request that this call was approved with. |
| `tool_search_output` `toolSearchAgentName` | `tool.done` `providerMetadata.toolSearchAgentName`. The agent whose tools were searched. |
| `program` `code` | `tool.args.assembled` `input.code`, `tool.args.delta` `delta`. What the model wrote. |
| `program` `fingerprint` | `tool.args.assembled` `input.fingerprint`, `tool.args.delta` `delta` |
| `computer_call_result` `providerData.acknowledgedSafetyChecks` | `tool.done` `providerMetadata.acknowledgedSafetyChecks`. Of its members: `[].id`, `[].code`, `[].message`. Only as a plain value: `[].id`, `[].code`, `[].message` |
| `shell_call_output` `output` | `tool.done` `structuredContent`, `tool.done` `content[].text`. Of its members: `[].stdout`, `[].stderr`, `[].outcome.type`, `[].outcome.exitCode` |
| `function_call` `caller` | `tool.start` `providerMetadata.caller`. Of its members: `type`, `callerId`. Which program made the call. It goes out in the SDK's spelling. |
| `function_call_result` `caller` | `tool.done` `providerMetadata.caller`. Of its members: `type`, `callerId` |
| `function_call_result`, everything in `output[]` | `tool.done` `content[].raw`. The tool wrote it, so it goes out whole. A part of a kind that this version doesn't know, also from a tool server that you connected. If the tool failed: less credentials, known forms of keys and a failure's reason. |
| `function_call_result` | `ext.openai.dropped-call` `result`. Of its members: `type`, `id`, `name`, `namespace`, `callId`, `status`, `caller.type`, `caller.callerId`, `output`. Only a result that comes after its run has ended, or for a call that a handoff gave up. |
| `response.completed` `response.usage` | `ext.openai.usage-details` `raw`. Of its members: `input_tokens_details.audio_tokens`, `input_tokens_details.text_tokens`, `input_tokens_details.image_tokens`, `input_tokens_details.cache_write_tokens_details.ttl_30m_tokens`, `input_tokens_details.cache_write_tokens_details.ttl_12h_tokens`, `output_tokens_details.audio_tokens`, `output_tokens_details.text_tokens`, `output_tokens_details.image_tokens`, `output_tokens_details.accepted_prediction_tokens`, `output_tokens_details.rejected_prediction_tokens`. Counts that have no field of ours. |
| `response.completed` `response.tool_usage` | `ext.openai.usage-details` `raw.tool_usage`. Of its members: `image_gen.input_tokens`, `image_gen.output_tokens`, `image_gen.total_tokens`, `image_gen.cached_tokens`, `image_gen.input_tokens_details.image_tokens`, `image_gen.input_tokens_details.text_tokens`, `image_gen.output_tokens_details.image_tokens`, `image_gen.output_tokens_details.text_tokens`, `image_gen.cached_tokens_details.cached_image_tokens`, `image_gen.cached_tokens_details.cached_text_tokens`, `web_search.num_requests`. Only of a tool that used something. |
| `image_generation_call` `svg_usage` | `tool.done` `providerMetadata.svg_usage`. Of its members: `input_tokens`, `output_tokens`, `total_tokens`, `model`, `reasoning_tokens`. Only if it isn't all zeros. |
| `response.failed` `response.error.misalignment` | `text.start` `_meta["openai/misalignment"]`, `text.delta` `delta`. Of its members: `detailed_explanation`, `error_type`, `review_target`, `steer.message`. The explanation is the text of the notice. |
| `tool_output`, everything in `customData.structuredContent` | `tool.done` `structuredContent`. Your app wrote it, so it goes out whole. What your `customDataExtractor` puts there. |
| `tool_output`, everything in `customData._meta` | `tool.done` `_meta`. Your app wrote it, so it goes out whole. What your `customDataExtractor` puts there. |
| `error` `code` | `ext.openai.error` `code`. Only a short name without spaces. |
| `web_search_call` `action` | `tool.args.assembled` `input`, `tool.args.delta` `delta`. Of its members: `type`, `query`, `queries`, `url`, `pattern` |
| `shell_call` `action` | `tool.args.assembled` `input`, `tool.args.delta` `delta`. Of its members: `type`, `commands`, `timeoutMs`, `timeout_ms`, `maxOutputLength`, `max_output_length` |
| `apply_patch_call` `operation` | `tool.args.assembled` `input`, `tool.args.delta` `delta`. Of its members: `type`, `path`, `diff`, `moveTo`, `move_to` |
| `computer_call` `action` | `tool.args.assembled` `input`, `tool.args.delta` `delta`. Of its members: `type`, `button`, `x`, `y`, `text`, `keys`, `path[].x`, `path[].y`, `scroll_x`, `scroll_y` |

## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

| What comes in | Why it stays out |
| --- | --- |
| `keepalive` | Says only that the connection is alive. |
| `response.queued`; `response.in_progress`; `response.compaction.compacting`; `response.file_search_call.in_progress`; `response.file_search_call.searching`; `response.file_search_call.completed`; `response.web_search_call.in_progress`; `response.web_search_call.searching`; `response.web_search_call.completed`; `response.code_interpreter_call.in_progress`; `response.code_interpreter_call.interpreting`; `response.code_interpreter_call.completed`; `response.image_generation_call.in_progress`; `response.image_generation_call.generating`; `response.image_generation_call.completed`; `response.mcp_call.in_progress`; `response.mcp_call.completed`; `response.mcp_call.failed`; `response.mcp_list_tools.in_progress`; `response.mcp_list_tools.completed`; `response.mcp_list_tools.failed` | A step on the way. The finished item says how it ended. |
| `response.content_part.added`; `response.content_part.done`; `response.reasoning_summary_part.added`; `response.reasoning_summary_part.done`; `response.reasoning_summary_text.done`; `response.reasoning_text.delta`; `response.reasoning_text.done`; `response.code_interpreter_call_code.delta`; `response.code_interpreter_call_code.done`; `response.mcp_call_arguments.delta`; `response.mcp_call_arguments.done`; `response.shell_call_command.added`; `response.shell_call_command.delta`; `response.shell_call_command.done`; `response.shell_call_output_content.delta`; `response.shell_call_output_content.done` | The finished item has it, too. |
| `response.output_text.annotation.added` | The finished text has it, too. |
| `response.custom_tool_call_input.delta`; `response.custom_tool_call_input.done` | The finished call is named in a notice; its input is not sent. |
| `response.audio.delta`; `response.audio.done`; `response.audio.transcript.delta`; `response.audio.transcript.done` | This package doesn't pass on sound or its transcript. Nothing says that they are missing. |
| `stream-start`; `response-metadata`; `text-start`; `text-delta`; `text-end`; `reasoning-end`; `reasoning-file`; `tool-input-start`; `tool-input-delta`; `tool-input-end`; `tool-result`; `tool-approval-request`; `file`; `source`; `custom`; `finish`; `raw` | A part of an AI SDK model. What the SDK makes of it comes in the SDK's own events. Only with a model of the AI SDK adapter. |
| `ChatCompletionChunk` | What the SDK makes of it comes in the SDK's own events. Its reasoning, its finish reason and its model's name are read. |
| `response.output_text.delta` `logprobs` | Word probabilities. |
| `error` `param`; `response.failed` `response.error.param` | Which part of your request was wrong. It is for your log. |
| `image_generation_call` `error.moderation_details` | Why OpenAI's own check held a picture back. |
| `response_done` `response.requestId` | OpenAI's id of the request, for a question to its support. Your server has it in the SDK's event. |
| `response_done` `response.usage.requestUsageEntries[].endpoint` | Which of OpenAI's addresses was called. |
| `response.output_text.delta` `obfuscation` | Random characters of OpenAI's, so that nobody can tell a text by the length of its pieces. |
| `raw_model_stream_event` `data.providerData.rawModelEventSource` | Which of OpenAI's interfaces the SDK used. |
| `message` `providerData.responseId` | The reply's id, which the SDK notes on the items of some models. |
| `tool_approval_requested` `functionToolStateKey` | A note of the SDK's for itself. |
| `response.output_text.delta` `sequence_number` | OpenAI's own count of its events. Ours is `seq`. |
| `response.output_text.delta` `content_index` | The place of a part in OpenAI's message. |
| `response.output_text.delta` `output_index` | The place of an item in OpenAI's reply. |
| `function_call_result` `namespace` | The group of a tool. The call has the tool's name. |
| `shell_call_output` `maxOutputLength` | The limit that the model had asked for. The call has it, too. |
| `tool_search_output` `execution` | Who ran the search. |
| `response.completed` `response.usage.cost_details` | How a cost is made up. `carryCost` gives the sum. |
| `reasoning` `status` | A reasoning item that is there is finished. |
| `tool_search_call` `execution` | Who runs the search. If it is OpenAI, the call has `providerExecuted`. |
| `function_call` `async` | Whether the call may go on in the background. |
| `shell_call` `environment` | Where a shell call runs. |
| `shell_call` `created_by`; `apply_patch_call` `created_by`; `compaction` `created_by`; `tool_search_call` `created_by` | Which part of OpenAI made the item. |
| `response.completed` `response.instructions`, `response.metadata`, `response.frequency_penalty`, `response.presence_penalty`, `response.parallel_tool_calls`, `response.temperature`, `response.tool_choice`, `response.tools`, `response.top_p`, `response.background`, `response.conversation`, `response.max_output_tokens`, `response.max_tool_calls`, `response.previous_response_id`, `response.prompt`, `response.prompt_cache_key`, `response.prompt_cache_options`, `response.prompt_cache_retention`, `response.reasoning`, `response.safety_identifier`, `response.text`, `response.top_logprobs`, `response.truncation`, `response.user` | OpenAI repeats your request here. |
| `response.completed` `response.access_programs` | Programs of OpenAI that your account takes part in. |
| `response.completed` `response.created_at` | When the reply began. |
| `response.completed` `response.completed_at` | When the reply ended. |
| `response.completed` `response.image` | Settings of pictures. |
| `response.completed` `response.input_transformations` | How OpenAI changed the input. |
| `response.completed` `response.moderation` | OpenAI's own check of the text. |
| `response.completed` `response.prompt_cache_diagnostics` | How the prompt's cache was used. |
| `response.completed` `response.service_tier` | OpenAI's price class. |
| `function_call` `namespace` | The group of a tool, for an app that sorts its tools into groups. To continue a conversation, use the SDK's `history`: it has this. **A later request may need it back;** see section 4. |
| `compaction` `id` | The id of the sealed summary. To continue a conversation, use the SDK's `history`: it has this. **A later request may need it back;** see section 4. |
| `function_call_result` `id` | The id of a result. To continue a conversation, use the SDK's `history`: it has this. **A later request may need it back;** see section 4. |

## 3. Sent only if you ask for it

| Option | What | Where it stands then | What stands there otherwise |
| --- | --- | --- | --- |
| `carryCost` | What a reply cost, if a provider reports it (`response.completed` `response.usage.cost`) | `message.end` `usage.costUsd` | nothing |
| `carryToolList` | The tools that a hosted MCP server lists, with their descriptions (`mcp_list_tools` `tools`) | `tool.done` `content[]` | nothing |
| `carryToolList` | The tools that a search found, with their descriptions (`tool_search_output` `tools`) | `tool.done` `content[].data` | the names of the tools, as a list of texts |
| `carryToolList` | The names of the tools that a search found at an MCP server (`tool_search_output` `toolSearchMcpToolNames`) | `tool.done` `providerMetadata.toolSearchMcpToolNames` | nothing |
| `carryErrorText` | Why a reply failed (`response.failed` `response.error.message`) | `turn.error` `message` | “The request failed. Details are not shown.” |
| `carryErrorText` | What an error event of the stream says (`error` `message`) | `ext.openai.error` `message` | “The request failed. Details are not shown.” |
| `carryErrorText` | Why a call to a hosted MCP server failed (`mcp_call` `error`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `providerMetadata.error.message`, the error is an object | “The tool call failed. Details are not shown.” |
| `carryErrorText` | Why a hosted MCP server gave no list (`mcp_list_tools` `error`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
| `carryErrorText` | What a call to a hosted MCP server gave back although it failed or was cut short (`mcp_call` `output`) | `tool.done` `content[].text`, the call failed or was cut short | “The tool call failed. Details are not shown.” |
| `carryErrorText` | Why no picture was made (`image_generation_call` `error.message`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `providerMetadata.error.message` | “The tool call failed. Details are not shown.” |
| `carryErrorText` | What a tool of yours threw (`function_call_result` `output.text`) | `tool.done` `content[].text`, the text is the SDK's own sentence for a tool that threw | “The tool call failed. Details are not shown.” |
| `carryErrorText` | What a shell tool of yours threw (`shell_call_output` `output[].stderr`) | `tool.done` `content[].text`, the result is one entry without output and exit code | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `structuredContent[].stderr`, the same | “The tool call failed. Details are not shown.” |
| `carryErrorText` | What a patch tool of yours threw or gave back as a failure (`apply_patch_call_output` `output`) | `tool.done` `content[].text`, the result's status is `failed` | “The tool call failed. Details are not shown.” |
| `carryOriginal` | An event that this version doesn't know or can't use (`ResponseStreamEvent`) | `ext.openai.unparsed` `native` | only its name, in `name` |
| `carryOriginal` | An output item that this version doesn't know or can't use (`ResponseOutputItem`) | `ext.openai.unparsed` `native` | only its name, in `name` |
| `carryOriginal` | What a web search found, if your app asks the API for it (`web_search_call` `results`) | `ext.openai.unparsed` `native` | only the name `results` |

## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `encrypted_content` | OpenAI | sent: `reasoning.opaque` `value` | recorded, openai 7.82.1 |
| `encrypted_content` | OpenAI | sent: `ext.openai.late-reasoning` `encryptedContent` | source, openai 7.82.1 |
| `encrypted_content` | OpenAI | sent: `content.block` `block.opaque.value` | source, openai 7.82.1 |
| `id` | OpenAI | sent: `reasoning.start` `itemId`, `reasoning.opaque` `itemId` | recorded, openai 7.82.1 |
| `fingerprint` | OpenAI | sent: `tool.args.assembled` `input.fingerprint` | source, openai 7.82.1 |
| `id` | OpenAI | sent: `tool.start` `itemId` | recorded, openai 7.82.1 |
| `phase` | OpenAI | sent: `text.start` `providerMetadata.phase` | recorded, openai 7.82.1 |
| `namespace` | OpenAI | **not sent** (on `function_call`) | source, openai 7.82.1 |
| `id` | OpenAI | **not sent** (on `compaction`) | source, openai 7.82.1 |
| `id` | OpenAI | **not sent** (on `function_call_result`) | source, @openai/agents 0.25.0 |

## 5. What is taken out or replaced

| What | Rule | Where |
| --- | --- | --- |
| A member named `__proto__` | §13.7 | everywhere |
| Known forms of keys, tokens and passwords in what OpenAI, the SDK or a failed tool wrote, and in the reason for a refused call. Not in the ids by which calls, messages and questions find each other, nor in a message's `phase`, which OpenAI needs back as it was | §13.21 | everywhere |
| A value that its name says to be a credential, in every object that goes out as it came, but not in what your tools and the servers in `mcpServers` returned, unless they failed | §13.21 | everywhere |
| The settings of an MCP server: its address, its headers and how it is reached | §13.21 | everywhere |
| A copy of a failure's text that a fixed one stands for, in the same event or a later one of the run: a text that is equal to it and hasn't the form of a code (up to 24 letters, digits, `_` and `-`) | §8.0 item 54 | `tool.done` `_meta`, `tool.done` `providerMetadata`, `ext.openai.unparsed` `native`, `ext.openai.dropped-call` `result.caller`, `ext.openai.late-citations` `annotations[]` |

## 6. When something fails

What clients read. With `carryErrorText: true` they read the framework's own text instead.

| What fails | The reason stands in | Clients read | In |
| --- | --- | --- | --- |
| A reply fails | `response.failed` `response.error.message` | “The request failed. Details are not shown.” | `turn.error` `message` |
| The stream reports an error | `error` `message` | “The request failed. Details are not shown.” | `ext.openai.error` `message` |
| A hosted MCP server can't be reached, or refuses | `mcp_call` `error.message` | “The tool call failed. Details are not shown.” | `tool.done` `errorText`, `tool.done` `providerMetadata.error.message` |
| The hosted server's own tool answers with a failure: the error's `type` is `mcp_tool_execution_error` (read at openai 7.82.1) | `mcp_call` `error.content[].text` | the words of the tool or the program, without known forms of keys | `tool.done` `errorText` |
| A hosted MCP server gives no list of its tools | `mcp_list_tools` `error` | “The tool call failed. Details are not shown.” | `tool.done` `errorText` |
| A call to a hosted MCP server is cut short and gives something back: its `status` is `failed` or `incomplete` (read at openai 7.82.1) | `mcp_call` `output` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| No picture is made | `image_generation_call` `error.message` | “The tool call failed. Details are not shown.” | `tool.done` `errorText`, `tool.done` `providerMetadata.error.message` |
| A program that OpenAI runs fails: its `status` is `failed` or `incomplete` (read at openai 7.82.1) | `code_interpreter_call` `outputs[].logs` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |
| A tool of yours throws: the text begins with the SDK's sentence for a tool that threw (read at @openai/agents 0.25.0) | `function_call_result` `output.text` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| A tool of yours is stopped before its end: its `status` is `incomplete` (read at @openai/agents 0.25.0) | `function_call_result` `output` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |
| Your app says that a tool of its MCP server failed: your `customDataExtractor` gives `isError: true` (read at @openai/agents 0.25.0) | `function_call_result` `output` | your app's own words | `tool.done` `content[].text` |
| A shell tool of yours throws: it is one entry without output and exit code, and the call had started (read at @openai/agents 0.25.0) | `shell_call_output` `output[].stderr` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text`, `tool.done` `structuredContent[].stderr` |
| A shell command fails: its command ran, and its exit code isn't 0 (read at @openai/agents 0.25.0) | `shell_call_output` `output[].stderr` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text`, `tool.done` `structuredContent[].stderr` |
| A patch can't be applied: its `status` is `failed` (read at @openai/agents 0.25.0) | `apply_patch_call_output` `output` | “The tool call failed. Details are not shown.” | `tool.done` `content[].text` |
| Your app reports a failure: it is a plain object. A thrown error that is pushed gets the fixed text | `__host_error__` `message` | your app's own words | `turn.error` `message` |
| An agent used as a tool fails | none |  |  |

**This package's own words:**

| Words | When |
| --- | --- |
| `full` | In `providerMetadata.reasoningText` of `reasoning.delta`: this is the model's whole reasoning, not its summary. |
| `omitted` | In the same place: the model's whole reasoning came too, and only the summary goes out. |
| `refusal` | In `providerMetadata.type` of `text.start`: the model refuses, in this text. |
| `synthesized` | In the same place: the SDK itself put this text into the run. It is no reply that the model streamed. |
| `mcp_approval_request` | In `providerMetadata.type` of `tool.start`: the card is a request for approval to a hosted MCP server. |
| `mcp_call` | In the same place: the card is a call to a hosted MCP server. |
| `OpenAI warns about this action:` | OpenAI warns before a computer action. Its own words follow, in the question's `message`. After ten warnings, a last line such as `and 3 more` says how many are left. |
| `OpenAI warns about this action. The reason can't be shown.` | The same, and OpenAI gave no words that can be read. |
| `incomplete` | A reply ended early, and OpenAI gave no reason. |
| `response.failed` | A reply failed, and OpenAI gave neither a reason nor a code. |
| `The server stopped, and it reports that this call did not run.` | Your server stopped before the call, and your app said so. |
| `Handoff invocation failed` | A handoff to another agent failed. |
| `normalizer error` | This package failed on an event, or your app pushed a report in a wrong form. The run goes on. |
| `It is not known whether this call ran.` | Your server stopped while the call may have been running. |

**Sentences of the framework that go out as they are:** none.

**Removed from a failure's text, also with the option:** known forms of keys, tokens and passwords.

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**

| Where | Why | What you can do |
| --- | --- | --- |
| `tool.done` `content` | What a tool of your app returns, also as its failure, is the tool's answer. The message of a tool's output guardrail looks the same. The SDK doesn't mark it, so it goes out as it is, and known forms of keys are not taken out. This holds for your own tools and for those of a server in `mcpServers`, not for hosted servers and OpenAI's own tools. | Make your tools with `markFailures()` and wrap your MCP servers with `markServerFailures()`: then a failed one says so, and known forms of keys are taken out. Else word that text for your clients in your tool or its `errorFunction`. |

## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

| Where | Member | An unknown word gives |
| --- | --- | --- |
| `RunStreamEvent` | `type` | a notice for the event |
| `run_item_stream_event` | `name` | a notice for the event |
| `raw_model_stream_event` | `data.type` | a notice for the event |
| `ResponseStreamEvent` | `type` | a notice for the event |
| `ResponseOutputItem` | `type` | a notice in place of the part |
| `message` in `response.output[]` | `content[].type` | a notice in place of the part |

An unknown word in one of these is a value, and is sent as it came:

| Where | Member | Sent in |
| --- | --- | --- |
| `response.incomplete` | `response.incomplete_details.reason` | `turn.done` `finishReasonRaw` |
| `message` | `phase` | `text.start` `providerMetadata.phase` |
| `tool_output` | `executionStatus` | `tool.done` `providerMetadata.executionStatus` |
