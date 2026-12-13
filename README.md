<img src="assets/icon.svg" width="64" height="64" alt="">

# oc-model-discovery

An [OpenCode](https://opencode.ai) V2 server plugin that discovers models from custom
OpenAI-compatible providers when the OpenCode service starts — and keeps them refreshed —
so you don't have to list every model by hand in `opencode.json(c)`.

OpenCode auto-discovers models for a handful of built-in providers (Ollama, LM Studio,
vLLM, LiteLLM, Kong, …). For a generic custom provider (`"package": "@opencode/ai/providers/openai-compatible"`)
there is no built-in discovery: without this plugin you must enumerate `providers.<id>.models`
yourself, and re-edit the config every time the gateway adds a model.

## Why this exists

Existing discovery plugins — for example
[yuhp/opencode-models-discovery](https://github.com/yuhp/opencode-models-discovery) — work,
but they have a timing problem. When you start a conversation in T3 Code, OpenCode can
error out saying the third-party model does not exist. Resubmitting the prompt a second
time then works. The model list was not ready when the first request resolved against it.

This plugin fixes that by discovering and registering models at service start (plugin
`setup`), before any session needs them, and keeping the registry warm with periodic
refresh plus a last-good cache. You should not need the second submit.

## What it does

This plugin fills that gap:

1. At service start (plugin `setup`), it fetches `GET <baseURL>/models` from each configured
   custom provider (bearer auth from an env var, a `{env:...}` template, or unauthenticated
   for local runtimes), in parallel, with a timeout.
2. It maps the response onto OpenCode `Model.Info` values (name, context/output limits,
   capabilities, pricing when reported) and registers them:
   - providers that only exist in your `providers` config keep **their** name, package,
     settings, env credentials and any static models — discovered models merge in;
   - providers that exist only in plugin options are created by the plugin.
3. The last good inventory per provider is cached in plugin storage. If a gateway is down
   at startup or during a refresh, the previous models stay available instead of vanishing.
4. A timer re-discovers periodically (default 10 min, like OpenCode's built-in gateways),
   and `/models-discovery-refresh` forces it on demand.

Verified against OpenCode 2.5.1 with mock gateways (created-provider and config-provider
paths, real chat completions, outage fallback) and live endpoints
(`ghrocx` 44 models, `bansos` 10, `biggie-solutions` 16).

## Install

Point OpenCode at this directory (or publish it to npm and use the package name):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/user/.t3/projects/oc-model-discovery",
      "options": { "providers": [ /* below */ ] }
    }
  ]
}
```

The plugin is a server plugin; it loads with the background service, i.e. discovery runs
at service start. Config changes reload live — no restart needed after editing
`opencode.json(c)` (but the API keys must be in the **service** environment, see below).

### Keys must reach the service process

The shared background service reads env from its own process, which may differ from your
shell. If discovery logs `HTTP 401`, put the keys on the service:

```sh
opencode service set env GHROCX_API_KEY <value>
opencode service set env BG_API_KEY <value>
opencode service set env BIGGIE_API_KEY <value>
opencode service restart   # env changes apply at next service start
```

## Configuration

### Explicit providers (recommended)

For providers you also define under `providers.*` in config, repeat the endpoint and key
source here. **Why repeat `baseURL`?** During plugin setup OpenCode does not expose
config-defined providers to plugins (`provider.list()`/the provider editor only show
catalog/available providers), so the plugin cannot read your `providers.<id>.settings.baseURL`
back. Explicit options are deterministic; when the plugin *can* see a provider definition
(catalog provider with a baseURL override, a listed provider), those values fill any gaps.

```jsonc
{
  "providers": {
    "ghrocx": {
      "name": "Ghrocx",
      "env": ["GHROCX_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://api.ghrocx.my.id/v1" }
    },
    "biggie-solutions": {
      "name": "biggie.solutions",
      "env": ["BIGGIE_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://biggie.solutions/v1" }
    }
  },
  "plugins": [
    {
      "package": "/home/user/.t3/projects/oc-model-discovery",
      "options": {
        "refreshIntervalMs": 600000,
        "timeoutMs": 10000,
        "providers": [
          { "id": "ghrocx", "baseURL": "https://api.ghrocx.my.id/v1", "env": ["GHROCX_API_KEY"] },
          { "id": "biggie-solutions", "baseURL": "https://biggie.solutions/v1", "env": ["BIGGIE_API_KEY"] },

          // A provider that exists only here is created by the plugin:
          {
            "id": "local-llm",
            "name": "Local LLM",
            "baseURL": "http://127.0.0.1:8000/v1",
            "env": ["LOCAL_LLM_API_KEY"]
          }
        ]
      }
    }
  ]
}
```

Discovery for `ghrocx`/`biggie-solutions` merges into the config providers, so chat
requests keep using the config `env` credential, headers and static models.

### Auto mode

Omit `options.providers` and the plugin targets every *listed* (available) provider with
an OpenAI-compatible package and a `settings.baseURL` (auth from `settings.apiKey`
templates or a heuristic `<PROVIDER_ID>_API_KEY` env var). Built-in discovery providers
(`opencode`, `ollama`, `lmstudio`, `vllm`, `kong`, `litellm`, `portkey`, `github-copilot`,
`claude-agent`, `azure`, `amazon-bedrock`, `google-vertex`) are never touched.

Be aware of the platform limit above: providers defined only in your config are generally
**not visible** to this plugin during setup, so auto mode usually finds nothing for them.
Use explicit providers for custom gateways; auto mode is a best-effort convenience for
already-connected catalog providers with a custom `baseURL`.

### Options

Plugin-level:

| Option | Default | Meaning |
| --- | --- | --- |
| `providers` | — (auto) | Explicit provider targets (below). |
| `refreshIntervalMs` | `600000` | Periodic re-discovery; `0`/`false` disables the timer. |
| `timeoutMs` | `10000` | Per-provider discovery timeout (one retry on 5xx/network errors). |
| `userAgent` | `oc-model-discovery/1.0` | Sent on discovery requests. Several gateways sit behind bot walls that reject missing/odd UAs on `/models` — if discovery gets `403`, try a browser-like UA here or per-provider `headers`. |

Per-provider (`options.providers[]`):

| Field | Default | Meaning |
| --- | --- | --- |
| `id` | required | Provider ID; matches `providers.<id>` in config if present. |
| `baseURL` | from existing provider | Endpoint root, e.g. `https://gateway.example.com/v1`. `{env:NAME}`/`${NAME}` templates resolve. |
| `modelsPath` | `/models` | Appended to `baseURL` (absolute URLs allowed). |
| `env` | — | Env var names for the API key, first non-empty wins. |
| `apiKey` | — | Literal key or `{env:NAME}` template. Takes precedence over `env` for discovery. |
| `name` | existing name or `id` | Display name when the plugin creates the provider. |
| `package` | existing or `@opencode/ai/providers/openai-compatible` | Runtime package when creating the provider. |
| `headers` | existing headers merged | Extra headers (templates resolved for discovery fetches; passed to a created provider as-is). |
| `stripProviderPrefix` | `true` | Gateways like `ghrocx` return IDs already prefixed (`ghrocx/claude-…`). The catalog ID drops the prefix (`ghrocx/claude-…` stays selectable cleanly) while the upstream `modelID` sent to the provider keeps the full ID. Set `false` to keep IDs verbatim. |
| `include` / `exclude` | — | Regex allowlist / denylist matched against upstream and catalog IDs. |
| `includeEmbedding` | `false` | Entries typed `embedding` are skipped by default. |
| `defaultLimit` | `{context: 200000, output: 32000}` | Applied when a gateway reports no limits (same fallbacks OpenCode uses for unknown models). Reported values win and output is clamped to context. |
| `defaultCapabilities` | `{tools: true, input: ["text","image"], output: ["text"]}` | Applied when a gateway reports nothing. |
| `models` | — | Per-model overrides keyed by catalog or upstream ID (below). |
| `fallbackModels` | — | Upstream IDs registered with defaults/overrides only if discovery returns nothing. |
| `effortLevels` | auto | Effort variants (`body.reasoning_effort`) for discovered models. String array (e.g. `["default","minimal","high"]`): attached to every model. `"default"` sends no `reasoning_effort` (provider default). `false`: never. Unset: `default/low/medium/high` attached when the entry signals reasoning support. |

Per-model overrides (`models.<id>`): `name`, `modelID`, `type`, `family`, `package`,
`limit {context,input,output}` (field-wise), `capabilities {tools,input,output,temperature,freeform}`
(field-wise), `cost` (wholesale, per-1M-token tiers), `disabled`, `settings`, `headers`,
`body`, `compatibility`, `variants`, `released`. Example — pin a limit the gateway doesn't
report, and hide a non-chat model it insists on listing:

```jsonc
"models": {
  "coder": { "limit": { "context": 1000000, "output": 64000 } },
  "image-model": { "disabled": true }
}
```

Overrides are also the escape hatch for pricing: discovered non-USD pricing is ignored
rather than mislabeled as USD; set `cost` explicitly if your gateway's prices are USD.

## How mapping works

Accepted payloads: `{data: [...]}`, `{models: [...]}`, `{items: [...]}`, bare arrays.
Per entry the plugin reads, when present:

- **ID**: `id` / `modelID` / `model` / `name`. Catalog ID = upstream minus `<providerID>/`
  prefix (when `stripProviderPrefix`); `modelID` sent to the provider is always the full upstream ID.
- **Name**: `name`, else humanized last ID segment (`claude-fable-5.2` → `Claude Fable 5.2`).
- **Limits**: `context_length`, `context_window`, `max_model_len`, `max_context_length`,
  `limits.*`, `top_provider.context_length`; output via `max_output_tokens` etc.
- **Capabilities**: `capabilities.*`, `tools`, `supported_parameters` (contains `tools`),
  `architecture.input_modalities`, `multimodal: false`.
- **Cost**: `price_per_mtok {input,output}` (per 1M), USD `pricing {prompt,completion}`
  (per token, ×1e6), `cost {input,output}`, flat `*_price` fields. Unknown cache pricing
  is billed at the input rate (OpenCode's LiteLLM convention).
- **Effort variants**: entries whose `supported_parameters` includes `reasoning` /
  `reasoning_effort` (or that set a truthy `reasoning` field) get `default/low/medium/high`
  variants. `default` sends no `reasoning_effort` (provider default applies); others send it
  in the request body. Control with the per-provider `effortLevels` option; a per-model
  `variants` override replaces the generated set.
- **Release**: `created` (epoch s/ms or date string).

Fields a gateway did not report never overwrite values an existing catalog/config model
already has (e.g. a catalog model's real limits survive a limit-less `/models` response);
they only provide defaults for newly discovered models. Static models in your
`providers.<id>.models` config are always kept — discovered values win only for the same
model ID, and only for fields the gateway reported (or you overrode).

## Refresh, logs, failures

- All providers are fetched in parallel at startup. Failures are logged as
  `[oc-model-discovery] provider <id>: discovery failed (…); keeping N last-good model(s)`
  and never break service startup.
- Logs go to `~/.local/share/opencode/log/opencode.log` (`role=server`). Keys are never logged.
- `/models-discovery-refresh` in a session forces an immediate re-discovery and reports
  the result as a synthetic message. The timer (`refreshIntervalMs`) does the same periodically.
- `opencode models <provider>` / `/models` show discovered models once registered.

## Security notes

- Discovery keys resolve from the service process env (or a literal `apiKey` option —
  prefer `{env:...}`/env lists over literals in config files).
- For providers this plugin **creates** (not in your config), the resolved key is placed in
  the provider's in-memory `settings.apiKey`: the generic runtime sends it as the bearer
  token and does not resolve `{env:...}` templates in plugin-registered settings (it would
  send the template verbatim). The value lives only in the service's in-memory registry —
  it is never written to plugin storage or logs. Config-defined providers are unaffected:
  chat auth comes from your config `env` as usual.

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit against @opencode/plugin 2.5.1
npm test            # node:test unit tests incl. a live local-HTTP fetch test
```

Layout: `src/index.ts` (plugin setup, transforms, refresh timer, command),
`src/discovery.ts` (pure mapping/parsing + fetch, unit-tested),
`test/discovery.test.ts`.
