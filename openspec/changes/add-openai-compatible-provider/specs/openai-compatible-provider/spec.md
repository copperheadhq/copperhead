# openai-compatible-provider — Delta Spec

## ADDED Requirements

### Requirement: Configurable endpoint and credential variable
The OpenAI provider SHALL accept a `baseURL` and pass it to its client, so any OpenAI-compatible endpoint can serve the agent loop with no code change. It SHALL read its credential from a configurable environment variable name (`apiKeyEnv`), defaulting to `OPENAI_API_KEY`. The variable *name* is configured; the credential itself SHALL live only in the environment.

#### Scenario: pointing at a third-party compatible endpoint
- **GIVEN** `baseURL` is `https://api.groq.com/openai/v1` and `apiKeyEnv` is `GROQ_API_KEY`, with `GROQ_API_KEY` set
- **WHEN** a run starts with `--model compat:qwen-3-coder`
- **THEN** the provider issues its requests to that base URL, using the model id `qwen-3-coder` and the key read from `GROQ_API_KEY`

#### Scenario: an unrelated key does not satisfy a configured endpoint
- **GIVEN** `apiKeyEnv` is `GROQ_API_KEY` and only `OPENAI_API_KEY` is set
- **WHEN** the provider is constructed
- **THEN** it fails, naming `GROQ_API_KEY` as the variable it expected

### Requirement: A local endpoint needs no credential
The provider SHALL require a credential only when the resolved endpoint is remote. A loopback endpoint (for example a local Ollama server) SHALL be usable with no key set.

#### Scenario: a local endpoint needs no credential
- **GIVEN** `baseURL` points at a loopback host such as `http://localhost:11434/v1`
- **WHEN** a run starts with `--model compat:<model-id>` and no API key is set
- **THEN** the provider is constructed successfully and issues its request to that endpoint

#### Scenario: a remote endpoint without its key fails fast
- **GIVEN** `baseURL` is a remote host and `apiKeyEnv` names a variable that is not set
- **WHEN** the provider is constructed
- **THEN** it throws an error naming the expected environment variable, before any network call

### Requirement: `compat` routing is explicit
`makeProvider()` SHALL route `compat:<model-id>` to the OpenAI provider configured with the resolved `baseURL` and `apiKeyEnv`. Unlike `codex`/`claude-code`/`cursor`, the bare form has no default: `makeProvider()` SHALL reject both `compat` (no model id) and `compat:` (empty model id), each with an actionable message. No other model value SHALL consult `baseURL`.

#### Scenario: a missing model id is rejected
- **WHEN** `--model compat` is resolved
- **THEN** the run fails with a message stating a compatible endpoint has no default model, and to use `compat:<model-id>`

#### Scenario: an empty override is rejected
- **WHEN** `--model compat:` is resolved
- **THEN** the run fails with a message telling the user to use `compat:<model-id>`

#### Scenario: a stray base URL never redirects a keyed OpenAI run
- **GIVEN** `COPPERHEAD_BASE_URL` is exported in the environment
- **WHEN** a run starts with `--model gpt-5`
- **THEN** the provider targets the default OpenAI endpoint, because only the `compat` route consults `baseURL`

### Requirement: Compat cache entries are endpoint-scoped
The response cache SHALL key a `compat:<model-id>` turn on its resolved `baseURL` as well as its model id and conversation, since a model id is not unique across hosts (Groq, OpenRouter, and others commonly serve overlapping ids). The cache key for a non-`compat` run SHALL NOT depend on `baseURL`, matching the same isolation as request routing (AC-3.16): only the explicit `compat` route reads it.

#### Scenario: switching a compat run's endpoint misses the previous host's cache
- **GIVEN** a cached turn for `compat:llama-3.1-8b-instant` against `https://api.groq.com/openai/v1`
- **WHEN** the same conversation is re-run as `compat:llama-3.1-8b-instant` against `https://openrouter.ai/api/v1`
- **THEN** the cache misses and the new endpoint is called, rather than replaying Groq's cached response

#### Scenario: a non-compat run's cache is unaffected by baseURL
- **GIVEN** a cached turn for `gpt-5` from before this endpoint-scoping existed
- **WHEN** the same conversation is re-run as `gpt-5`, regardless of any `COPPERHEAD_BASE_URL` set in the environment
- **THEN** the cache hits exactly as it did before, since a non-`compat` model's key never includes `baseURL`

### Requirement: A compat endpoint can be reached over the Responses API

The `compat` route SHALL speak the Responses API when `COPPERHEAD_COMPAT_API` (or `compatApi` in config) is `responses`, and Chat Completions otherwise. A Responses request SHALL be stateless and SHALL hand back a previous turn's reasoning, prose and tool calls in the order the model produced them. A reply cut off at the output cap SHALL dispatch only the calls it finished. An API name the route does not speak SHALL fail a `compat` run only.

#### Scenario: a model that takes tools only on /responses

- **WHEN** `COPPERHEAD_COMPAT_API=responses` and the model is `compat:gpt-6-astra` on an Azure OpenAI endpoint that refuses function tools with reasoning on Chat Completions
- **THEN** each turn posts to `/responses` with `store: false`, function tools and `include: ["reasoning.encrypted_content"]`, and the next turn's input holds the previous turn's reasoning, prose and `function_call` items in the order the model produced them, then their `function_call_output` results

#### Scenario: a reply cut off at the output cap

- **WHEN** a Responses reply comes back `incomplete` with reason `max_output_tokens`, holding one finished call and one with partial arguments
- **THEN** only the finished call is dispatched; after its result the model is told which call was cut off, and a `finish` in the same reply is held back rather than run; a turn left with no call is told its reply was cut off instead of getting the generic continue prompt

#### Scenario: an unknown compat API is refused on a compat run only

- **WHEN** `COPPERHEAD_COMPAT_API` is set to a value other than `chat` or `responses`
- **THEN** a `compat:<id>` run fails before any request and `doctor` fails its provider check, each naming both choices, while a run on any other route is unaffected

### Requirement: A rate-limited turn waits as long as the endpoint asks

The loop SHALL wait at least the retry-after a 429 carries (`retry-after-ms`, or `retry-after` in seconds or as an HTTP date), honoured up to 90 s, before retrying the turn, and SHALL keep its exponential backoff when the 429 carries none. The wait SHALL fall outside the turn watchdog, and the provider client's own retry count SHALL stay at its default.

#### Scenario: a per-deployment token limit is waited out

- **WHEN** a compat endpoint answers a turn with 429 and `retry-after: 20`
- **THEN** the loop's next attempt starts no sooner than 20 s later instead of after its 1 s backoff, and the log names the wait
