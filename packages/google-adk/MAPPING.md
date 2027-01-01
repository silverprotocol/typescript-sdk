<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What @silverprotocol/google-adk does with what it gets

For Google's Agent Development Kit (`@google/adk`), read at version 2.7.0. The [README](./README.md) says what your app has to do;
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
| `Event` `avgLogprobs` | `content.block` `block.raw.avgLogprobs` |
| `Event` `branch` | `content.block` `block.raw.branch` |
| `Event` `cacheCreationTokenCount` | `content.block` `block.raw.cacheCreationTokenCount` |
| `Event` `candidateIndex` | `content.block` `block.raw.candidateIndex` |
| `Event` `endTime` | `content.block` `block.raw.endTime` |
| `Event` `interactionId` | `content.block` `block.raw.interactionId` |
| `Event` `isScratchpad` | `content.block` `block.raw.isScratchpad` |
| `Event` `isolationScope` | `content.block` `block.raw.isolationScope` |
| `Event` `startTime` | `content.block` `block.raw.startTime` |
| `Event` `cacheMetadata` | `content.block` `block.raw.cacheMetadata`. Of its members: `cacheName`, `contentsCount`, `createdAt`, `expireTime`, `fingerprint`, `invocationsUsed` |
| `Event` `citationMetadata` | `content.block` `block.raw.citationMetadata`. Of its members: `citations[].endIndex`, `citations[].license`, `citations[].startIndex`, `citations[].title`, `citations[].uri`, `citations[].publicationDate.day`, `citations[].publicationDate.month`, `citations[].publicationDate.year` |
| `Event` `logprobsResult` | `content.block` `block.raw.logprobsResult`. Of its members: `chosenCandidates[].logProbability`, `chosenCandidates[].token`, `chosenCandidates[].tokenId`, `topCandidates[].candidates[].logProbability`, `topCandidates[].candidates[].token`, `topCandidates[].candidates[].tokenId`, `logProbabilitySum` |
| `Event` `nodeInfo` | `content.block` `block.raw.nodeInfo`. Of its members: `messageAsOutput`, `outputFor`, `path` |
| `Event` `modelVersion` | `content.block` `block.raw.modelVersion`, `message.start` `model`. In the block only if the model changes within a message. |
| `Event` `isCompacted` | `content.block` `block.raw.isCompacted`. Says that ADK put a summary in the place of older conversation. |
| `Event` `output` | `content.block` `block.raw.output`. Your app wrote it, so it goes out whole. What a step of a Workflow gave out. |
| `Event` `route` | `content.block` `block.raw.route`. Your app wrote it, so it goes out whole. |
| `Event` `customMetadata` | `content.block` `block.raw.customMetadata`. What your app wrote there goes out whole. The entries of ADK's relay to a remote agent stay out. |
| `GroundingMetadata` `webSearchQueries` | `content.block` `block.raw.groundingMetadata.webSearchQueries`. What the model searched for. |
| `GroundingMetadata` `imageSearchQueries` | `content.block` `block.raw.groundingMetadata.imageSearchQueries`. What the model searched for. |
| `GroundingMetadata` `retrievalQueries` | `content.block` `block.raw.groundingMetadata.retrievalQueries`. What the model searched for. |
| `GroundingMetadata` `groundingSupports` | `content.block` `block.raw.groundingSupports`. Of its members: `[].confidenceScores`, `[].groundingChunkIndices`, `[].renderedParts`, `[].segment.endIndex`, `[].segment.partIndex`, `[].segment.startIndex`, `[].segment.text`. Only if they belong to no text. For a text they are its citations, without `renderedParts` and `partIndex`. |
| `EventActions` `agentState` | `content.block` `block.raw.agentState`. Your app wrote it, so it goes out whole. |
| `EventActions` `endOfAgent` | `content.block` `block.raw.endOfAgent` |
| `EventActions` `rewindBeforeInvocationId` | `content.block` `block.raw.rewindBeforeInvocationId` |
| `EventActions` `setModelResponse` | `content.block` `block.raw.setModelResponse`, `turn.done` `outcome.result`. The model wrote it, so it goes out whole. The answer of an agent that has a schema. The turn's result is the last agent's. |
| `EventActions` `artifactDelta` | `content.block` `block.raw.artifactDelta`. The names of saved files, each with the number of its version. |
| `EventActions` `renderUiWidgets` | `content.block` `block.raw.renderUiWidgets`. Of its members: `[].id`, `[].provider`, `[].payload`. `payload` goes out whole, because your app wrote it. |
| `Part` `videoMetadata` | `content.block` `block.raw.videoMetadata`. Of its members: `endOffset`, `fps`, `startOffset` |
| `Part` `speechMetadata` | `content.block` `block.raw.speechMetadata`. Of its members: `speaker`, `style` |
| `Part` `mediaResolution` | `content.block` `block.raw.mediaResolution`. Of its members: `level`, `numTokens` |
| `Part` `mediaProcessing` | `content.block` `block.raw.mediaProcessing` |
| `Part` `audioTranscription` | `content.block` `block.raw.audioTranscription`. Of its members: `endOffset`, `finished`, `languageCode`, `speakerLabel`, `startOffset`, `text`, `words[].endOffset`, `words[].startOffset`, `words[].word` |
| `fileData` `displayName` | `content.block` `block.raw.fileData.displayName` |
| `GroundingChunkRetrievedContext` `pageNumber` | `source` `providerMetadata.google.pageNumber`. The page of a document that the search returned, cited or not. Its title goes out as well. |
| `inlineData` `displayName` | `content.block` `block.providerMetadata.google.displayName` |
| `EventActions` `compaction` | `content.block` `block.raw.compaction`. Of its members: `startTimestamp`, `endTimestamp`. Not sent: the summary itself; see section 3 |
| `Part` `partMetadata` | `content.block` `block.raw.partMetadata`. Your app wrote it, so it goes out whole. |
| `Part` `toolCall` | `content.block` `block.raw.toolCall`. A call of a tool that Google runs. It goes out whole, because a later request has to give it back. |
| `Part` `toolResponse` | `content.block` `block.raw.toolResponse`. The answer of such a tool. It goes out whole, for the same reason. |
| `functionResponse` `scheduling` | `content.block` `block.raw.functionResponse.scheduling` |
| `functionResponse` `willContinue` | `content.block` `block.raw.functionResponse.willContinue` |
| `functionResponse` `parts` | `content.block` `block.raw.functionResponse.parts`. Of its members: `[].inlineData.data`, `[].inlineData.displayName`, `[].inlineData.mimeType`, `[].fileData.displayName`, `[].fileData.fileUri`, `[].fileData.mimeType`, `[].mediaProcessing` |
| `UsageMetadata` `promptTokensDetails` | `message.metadata` `metadata.usageDetails[].promptTokensDetails`. Of its members: `[].modality`, `[].tokenCount`. Only in a live session, where text and speech have prices of their own. |
| `UsageMetadata` `candidatesTokensDetails` | `message.metadata` `metadata.usageDetails[].responseTokensDetails`. Of its members: `[].modality`, `[].tokenCount`. Only in a live session, where text and speech have prices of their own. |

## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

| What comes in | Why it stays out |
| --- | --- |
| `Event` `id` | ADK's own number for the event. Ours have their own. |
| `Event` `timestamp` | The time at which ADK made the event. |
| `Content` `role` | The message says who speaks. |
| `Event` `attemptCount`, `isNodeError` | How often a step of a Workflow was tried, and whether it failed. The result or the error says what came of it. |
| `Event` `goAway`, `liveSessionId`, `liveSessionResumptionUpdate` | It is about the connection of a live session, and with it somebody could go on with the session. |
| `Event` `errorType` | The class of an error in ADK for Python. |
| `Event` `custom_metadata["a2a:context_id"]`, `custom_metadata["a2a:task_id"]`, `custom_metadata["a2a:request"]`, `custom_metadata["a2a:response"]`, `custom_metadata["a2a:error"]` | ADK's relay to a remote agent keeps its own records there. They can hold the whole request. |
| `Transcription` `endOffset`, `startOffset`, `languageCode`, `speakerLabel`, `words` | The text of the speech goes out, and not when or in which language it was said. |
| `executableCode` `id`; `codeExecutionResult` `id` | The code and its result follow each other, so clients need no number. ADK's own session keeps it and sends it back to Gemini. |
| `GroundingMetadata` `googleMapsWidgetContextToken` | A key for a map that your server can load. |
| `GroundingMetadata` `retrievalMetadata`, `sourceFlaggingUris` | How the model searched. The sources it used go out. |
| `SearchEntryPoint` `sdkBlob` | The same suggestions as in `renderedContent`, in another form. |
| `GroundingChunkWeb` `domain`; `GroundingChunkImage` `domain`; `GroundingChunkMaps` `placeAnswerSources`, `route`, `text` | The source itself goes out; this says more about how it was found. |
| `GroundingChunkRetrievedContext` `customMetadata`, `documentName`, `fileSearchStore`, `mediaId`, `ragChunk`, `text` | It is about a document of your app, and not every client may know of it. |
| `GenerateContentResponsePromptFeedback` `blockReasonMessage` | Google's words on why a request was refused. The reason goes out as a word of its own. |
| `SafetyRating` `overwrittenThreshold`, `probabilityScore`, `severity`, `severityScore` | The rating goes out with its class and how likely it is, and only if it blocked something. |
| `UsageMetadata` `cacheTokensDetails`, `toolUsePromptTokensDetails` | The sums go out in `usage`. |
| `UsageMetadata` `serviceTier`, `trafficType` | It says how the model's server worked, and nothing about the answer. |
| `UsageMetadata` `initialPromptTokenCount` | A count that a later one corrects. |

## 3. Sent only if you ask for it

| Option | What | Where it stands then | What stands there otherwise |
| --- | --- | --- | --- |
| `carryErrorText` | Why a request to the model failed (`Event` `errorMessage`) | `error` `message` | “The request failed. Details are not shown.” |
|  |  | `turn.error` `message` | “The request failed. Details are not shown.” |
| `carryErrorText` | Why a tool failed (`functionResponse` `response.error`) | `tool.done` `errorText` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `content[].data.error` | “The tool call failed. Details are not shown.” |
| `carryErrorText` | Why a tool failed that ADK's retry plugin will call again (`functionResponse` `response.error_details`) | `tool.done` `content[].data.error_details` | “The tool call failed. Details are not shown.” |
|  |  | `tool.done` `content[].data.reflection_guidance` | “The tool call failed. Details are not shown.” |
| `carrySummary` | The summary of older conversation that ADK had a model write (`Event` `compactedContent`) | `content.block` `block.text` | nothing |
| `carryDocumentAddress` | The address of a document of yours that the model used (`GroundingChunkRetrievedContext` `uri`) | `source` `providerMetadata.google.uri`, if it is no web address | nothing |
|  |  | `source` `source.url`, if it is a web address; without the option the source is a document without one | nothing |
|  |  | `source` `source.type`, if it is a web address; then it is gone | “document” |

## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `thoughtSignature` | Gemini | sent: `text.start` `providerMetadata.google.thoughtSignature`, `text.end` `providerMetadata.google.thoughtSignature`, `tool.args.assembled` `signature`, `reasoning.opaque` `value`, `content.block` `block.providerMetadata.google.thoughtSignature`, `tool.done` `providerMetadata.google.thoughtSignature` | recorded, @google/genai 2.32.0 |
| `functionCall.id` | Gemini | sent: `tool.start` `toolCallId`, `tool.args.delta` `toolCallId`, `tool.args.assembled` `toolCallId` | recorded, @google/genai 2.32.0 |
| `toolCall` | Gemini | sent: `content.block` `block.raw.toolCall` | source, @google/genai 2.32.0 |
| `toolResponse` | Gemini | sent: `content.block` `block.raw.toolResponse` | source, @google/genai 2.32.0 |
| `interactionId` | Gemini (Interactions API) | sent: `content.block` `block.raw.interactionId` | source, @google/adk 2.7.0 |

## 5. What is taken out or replaced

| What | Rule | Where |
| --- | --- | --- |
| A credential of ADK in its own form: every key, token, password and secret in it, and which account and project it belongs to. These members stay: `authType`, `oauth2.clientId`, `oauth2.authUri`, `oauth2.redirectUri`, `oauth2.scopes`, `oauth2.codeChallengeMethod`, `oauth2.tokenEndpointAuthMethod`, `oauth2.expiresAt`, `oauth2.expiresIn`, `oauth2.audience`, `serviceAccount.scopes`, `serviceAccount.useDefaultCredential`, `serviceAccount.useIdToken`, `serviceAccount.audience`, `serviceAccount.serviceAccountCredential.tokenUri`, `serviceAccount.serviceAccountCredential.universeDomain`. | §8.0 item 28 | everywhere |
| An address in your app's sign-in settings that holds a user name or a password, `authUri`, `redirectUri` and `tokenUri` too. `[removed]` stands in its place. | §8.0 item 28 | `hitl.ask` `authConfig.*`, `hitl.ask` `metadata.authConfig`, `turn.done` `outcome.asks[]`, `content.block` `block.raw` |
| What answers ADK's own request for a sign-in (`adk_request_credential`), but for its `id`, its `name` and what a credential keeps. In the input and the result of an ordinary tool nothing is left out for this item. | §8.0 item 28 | `content.block` `block.raw.functionResponse.response` |
| What ADK keeps in the shared state for itself. Every key that begins with `__adk_internal_`, at the top only. | §8.0 item 28 | `state.delta` `patch.*` |
| What ADK for Python keeps in the shared state while a person signs in. | §8.0 item 28 | `state.delta` `patch.*` |
| What ADK keeps in the shared state for one run only. Every key that begins with `temp:`, at the top only. | §8.0 item 28 | `state.delta` `patch.*` |
| A user name, a password and a known form of a key in the address of a source, a citation or a file that Google or the model names. `[removed]` stands in its place. So it is with a title or the name of a file that is nothing but an address. | §13.21 | `source` `source.url`, `source` `source.title`, `source` `providerMetadata.google.uri`, `source` `providerMetadata.google.imageUri`, `content.block` `block.uri`, `content.block` `block.filename`, `content.block` `block.providerMetadata.google.displayName`, `content.block` `block.raw.fileData.displayName`, `content.block` `block.raw.citationMetadata.citations[].uri`, `content.block` `block.raw.citationMetadata.citations[].title` |
| In an entry of a tool's `content` whose `type` MCP does not have: members named like a credential, and keys in a known form. The rest of the entry goes out whole. | §13.9 | `tool.done` `content[].raw` |
| A member named `__proto__` | §13.7 | everywhere |

## 6. When something fails

What clients read. With `carryErrorText: true` they read the framework's own text instead.

| What fails | The reason stands in | Clients read | In |
| --- | --- | --- | --- |
| A request to the model fails | `Event` `errorMessage` | “The request failed. Details are not shown.” | `error` `message`, `turn.error` `message` |
| A call to a remote agent fails, with ADK's relay (read at google-adk 2.17.1 (Python)) | `A2A_CLIENT_ERROR` `errorMessage` | this package's own words, below | `error` `message`, `turn.error` `message` |
| ADK reports a text and no code: the event has no `errorCode` | `Event` `errorMessage` | this package's own words, below | `content.block` `block.raw.errorMessage` |
| A tool throws | `functionResponse` `response.error` | “The tool call failed. Details are not shown.” | `tool.done` `errorText`, `tool.done` `content[].data.error` |
| A tool fails and ADK's retry plugin has it called again: `response_type` is `ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN` (read at @google/adk 2.7.0) | `functionResponse` `response.error_details` | “The tool call failed. Details are not shown.” | `tool.done` `content[].data.error_details`, `tool.done` `content[].data.reflection_guidance` |
| An MCP server says that its tool failed: the result has `isError: true` | `functionResponse` `response.content[].text` | the words of the tool or the program, without known forms of keys | `tool.done` `content[].text` |
| Your app reports a failure | `__host_error__` `message` | your app's own words | `turn.error` `message` |

**This package's own words:**

| Words | When |
| --- | --- |
| `The user declined.` | A person said no to a call that the client runs, to a sign-in or to ADK's choice tool. What else that person wrote goes to the model only. |
| `ADK reported an error message without an error code. The message is left out.` | An error of ADK has a text and no code. |
| `ADK reported that a call to a remote agent failed. The message is left out.` | ADK's relay to a remote agent failed. |
| `Not all details of this call can be shown. If you say yes, it runs with those too.` | A question is about a call with arguments that are not passed on, or that the call's card shows otherwise. It stands after the question's own words. |
| `The call was changed after it was approved, so the tool did not run.` | With the optional plugin: a callback of the app changed an approved call. It is the `reason` in the call's result. |

**Sentences of the framework that go out as they are:** 

| Sentence | Read at | In |
| --- | --- | --- |
| `This tool call requires confirmation, please approve or reject.` | @google/adk 2.7.0 | `tool.done` `errorText`, `tool.done` `content[].data.error` |
| `This tool call is rejected.` | @google/adk 2.7.0 | `tool.done` `content[].data.error` |
| `Tool call rejected from confirmation flow.` | @google/adk 2.7.0 | `tool.done` `content[].data.error` |
| `This tool call is rejected by policy engine.`, then your app's own words | @google/adk 2.7.0 | `tool.done` `content[].data.error` |
| `This tool call is rejected by policy engine due to an unrecognized policy outcome.` | @google/adk 2.7.0 | `tool.done` `content[].data.error` |
| `Inline script execution was not confirmed and was rejected.` | @google/adk 2.7.0 | `tool.done` `errorText`, `tool.done` `content[].data.error` |
| `Invocation was aborted by client.` | @google/adk 2.7.0 | `tool.done` `errorText`, `tool.done` `content[].data.error` |
| `Max number of llm calls limit of <number> exceeded` | @google/adk 2.7.0 | `error` `message`, `turn.error` `message` |

**Removed from a failure's text, also with the option:** known forms of keys, tokens and passwords.

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**

| Where | Why | What you can do |
| --- | --- | --- |
| `tool.done` `content` | What a tool gives back when it succeeds, its texts and its data, goes out as the tool gave it, a key or a password in it too. That holds for a tool of your app and for one of a server that you connect, and for a part of a new kind in the response's `parts`. Only an entry of its `content` whose `type` MCP doesn't have is cleaned. | Take out what a client must not see in the tool, or in ADK's `afterToolCallback`. |
| `tool.done` `content` | A tool of your app that returns its failure in words of its own, and not as an `error`, gives an ordinary answer. It goes out as the tool wrote it. | Return a failure as `{ error: "…" }`, or word that text for your clients in your tool. |
| `state.delta` `patch` | What your app writes into the shared state goes out as it is, but for what section 5 names. That holds for an address with a password in it, too. | Keep such values out of the state. What only one run needs can stand under a name that begins with `temp:`, which never goes out. |
| `content.block` `block.raw.artifactDelta` | The name of each file that your app or a tool stores in ADK goes out as it is. | Keep keys and passwords out of the names of files. |
| `content.block` `block.raw.toolResponse` | The answer of a tool that Google runs, a failure in it included. Gemini needs it back unchanged. Only a text in it that is an exact copy of a failure told before is replaced. | For clients who may not read it, leave only its `id` and `toolType`. Don't leave the event out. |

## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

| Where | Member | An unknown word gives |
| --- | --- | --- |
| `Part` | the name of the member that is there: `audioTranscription`, `codeExecutionResult`, `executableCode`, `fileData`, `functionCall`, `functionResponse`, `inlineData`, `mediaProcessing`, `mediaResolution`, `partMetadata`, `speechMetadata`, `text`, `toolCall`, `toolResponse`, `videoMetadata` | a notice in place of the part |

An unknown word in one of these is a value, and is sent as it came:

| Where | Member | Sent in |
| --- | --- | --- |
| `Event` | `finishReason` | `turn.done` `finishReasonRaw` |
| `Event` | `finishReason` | `message.metadata` `metadata.rawFinishReason` |
| `GenerateContentResponsePromptFeedback` | `blockReason` | `prompt.blocked` `reasonRaw` |
