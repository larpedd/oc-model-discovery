import { Model, Provider } from "@opencode/plugin"

/** Runtime package used when a discovered provider is not already in the config. */
export const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible"

/**
 * Effort levels generated for models whose entry signals reasoning support.
 * `"default"` sends no `reasoning_effort` — upstream provider default applies.
 */
export const DEFAULT_EFFORT_LEVELS = ["default", "low", "medium", "high"]

export const DEFAULT_REFRESH_MS = 10 * 60_000
export const DEFAULT_TIMEOUT_MS = 10_000
export const DEFAULT_USER_AGENT = "opencode-model-discovery/1.0"

/**
 * Providers that already have built-in discovery in OpenCode.
 * Auto mode never touches these; list them explicitly in plugin options to override.
 */
export const BUILT_IN_DISCOVERY_PROVIDERS = new Set([
  "opencode",
  "ollama",
  "lmstudio",
  "vllm",
  "kong",
  "litellm",
  "portkey",
  "github-copilot",
  "claude-agent",
  "azure",
  "amazon-bedrock",
  "google-vertex",
])

export interface LimitOverride {
  context?: number
  input?: number
  output?: number
}

export interface CapabilitiesOverride {
  tools?: boolean
  input?: string[]
  output?: string[]
  temperature?: boolean
  freeform?: string[]
}

/** Per-model override, keyed by catalog model ID (or upstream ID). Mirrors the config `models` shape. */
export interface ModelOverride {
  name?: string
  modelID?: string
  type?: string
  family?: string
  package?: string
  limit?: LimitOverride
  capabilities?: CapabilitiesOverride
  /** Replaces any discovered pricing. Entries: `{ input, output, cache: { read, write } }` per 1M tokens. */
  cost?: unknown[]
  disabled?: boolean
  enabled?: boolean
  settings?: Record<string, unknown>
  headers?: Record<string, string>
  body?: Record<string, unknown>
  compatibility?: Record<string, unknown>
  variants?: unknown[]
  released?: string | number
}

/** One provider as written in plugin options (`options.providers[]`). */
export interface ProviderTargetOptions {
  id: string
  baseURL?: string
  modelsPath?: string
  name?: string
  package?: string
  /** Env var names tried in order, first non-empty wins. */
  env?: string[]
  /** API key as a literal or `{env:NAME}` / `${NAME}` template. Takes precedence over `env`. */
  apiKey?: string
  headers?: Record<string, string>
  stripProviderPrefix?: boolean
  includeEmbedding?: boolean
  include?: string[]
  exclude?: string[]
  defaultLimit?: LimitOverride
  defaultCapabilities?: CapabilitiesOverride
  models?: Record<string, ModelOverride>
  /** Upstream model IDs registered (with defaults/overrides) only if discovery returns nothing. */
  fallbackModels?: string[]
  /**
   * Effort variants (`body.reasoning_effort`) for discovered models.
   * String array: attach these levels to every model. `false`: never.
   * `"default"`: variant with no body — no `reasoning_effort` sent, provider default applies.
   * Unset: auto — attach `default/low/medium/high` when the entry signals reasoning support.
   */
  effortLevels?: string[] | false
}

/** Fully resolved provider ready to fetch from. Secrets live here; never log this object. */
export interface ResolvedTarget {
  id: string
  name: string
  baseURL: string
  modelsPath: string
  package: string
  /** Declared `{env:...}` apiKey template, kept for Provider.Info settings. Undefined for resolved secrets. */
  apiKeyTemplate?: string
  /**
   * `settings.apiKey` value for a provider this plugin creates: the resolved key.
   * The generic runtime does not resolve `{env:...}` templates in plugin-registered
   * provider settings/headers (it sends them verbatim), so created providers need
   * the resolved value here. It lives only in the in-memory registry — the plugin
   * never logs it or writes it to storage. Undefined when no key resolved.
   */
  providerApiKeySetting?: string
  apiKey?: string
  /** Env var names consulted (for log messages only, never values). */
  envNames: string[]
  /** Headers for the discovery request, templates already resolved. */
  discoveryHeaders: Record<string, string>
  /** Declared headers for a provider this plugin creates. */
  declaredHeaders?: Record<string, string>
  stripProviderPrefix: boolean
  includeEmbedding: boolean
  include: RegExp[]
  exclude: RegExp[]
  defaultLimit: { context: number; output: number }
  defaultCapabilities: Model.Capabilities
  overrides: Record<string, ModelOverride>
  fallbackModels: string[]
  /** Explicit effort levels attached to every discovered model (overrides detection). */
  effortLevels?: string[]
  /** Whether entries signalling reasoning support get default effort levels. */
  detectEffort: boolean
}

export interface PluginSettings {
  /** Explicit provider options, or undefined for auto mode. */
  providers?: ProviderTargetOptions[]
  refreshIntervalMs: number
  timeoutMs: number
  userAgent: string
  warnings: string[]
}

type LooseRecord = Record<string, unknown>

/** Shallow mutable view of an SDK schema type (its properties are readonly). */
type Mutable<T> = { -readonly [K in keyof T]: T[K] }

function isRecord(value: unknown): value is LooseRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function positiveInt(value: unknown): number | undefined {
  const num = numberValue(value)
  if (num === undefined || num <= 0) return undefined
  return Math.floor(num)
}

function compilePatterns(patterns: string[] | undefined, warnings: string[], label: string): RegExp[] {
  const out: RegExp[] = []
  for (const pattern of patterns ?? []) {
    try {
      out.push(new RegExp(pattern))
    } catch {
      warnings.push(`${label}: ignoring invalid regex ${JSON.stringify(pattern)}`)
    }
  }
  return out
}

/** Resolve `{env:NAME}` and `${NAME}` templates against `env` (default: process.env). */
export function resolveTemplates(value: string, env: LooseRecord = process.env as LooseRecord): string {
  return value
    .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => stringValue(env[name]) ?? "")
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => stringValue(env[name]) ?? "")
}

/** `biggie-solutions` -> `BIGGIE_SOLUTIONS_API_KEY` */
export function heuristicEnvName(providerID: string): string {
  return `${providerID.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}_API_KEY`
}

export function parseOptions(raw: unknown): PluginSettings {
  const warnings: string[] = []
  const options = isRecord(raw) ? raw : {}

  const refreshRaw = options.refreshIntervalMs
  const refreshIntervalMs =
    refreshRaw === false || refreshRaw === 0
      ? 0
      : positiveInt(refreshRaw) ?? DEFAULT_REFRESH_MS
  const timeoutMs = positiveInt(options.timeoutMs) ?? DEFAULT_TIMEOUT_MS
  const userAgent = stringValue(options.userAgent) ?? DEFAULT_USER_AGENT

  let providers: ProviderTargetOptions[] | undefined
  if (options.providers !== undefined) {
    if (!Array.isArray(options.providers)) {
      warnings.push(`options.providers must be an array, got ${typeof options.providers}; falling back to auto mode`)
    } else {
      providers = []
      for (const entry of options.providers) {
        if (!isRecord(entry) || !stringValue(entry.id)) {
          warnings.push(`options.providers: skipping entry without a string "id": ${JSON.stringify(entry)?.slice(0, 120)}`)
          continue
        }
        providers.push(entry as unknown as ProviderTargetOptions)
      }
      if (providers.length === 0) providers = undefined
    }
  }

  return { providers, refreshIntervalMs, timeoutMs, userAgent, warnings }
}

/**
 * Resolve the API key for a target.
 * Precedence: explicit `apiKey` option > `settings.apiKey` from existing provider config >
 * `env` list (plus heuristic `${ID}_API_KEY` in auto mode) > undefined (unauthenticated).
 */
export function resolveApiKey(
  opts: { apiKey?: string; env?: string[] },
  existingSettings: LooseRecord | undefined,
  env: LooseRecord = process.env as LooseRecord,
  heuristic = false,
  providerID = "",
): { apiKey?: string; apiKeyTemplate?: string; envNames: string[]; resolvedEnvName?: string } {
  const envNames: string[] = [...(opts.env ?? [])]
  if (heuristic && providerID) envNames.push(heuristicEnvName(providerID))

  const fromTemplate = (value: unknown): string | undefined => {
    const text = stringValue(value)
    if (!text) return undefined
    const resolved = resolveTemplates(text, env)
    return resolved.length > 0 ? resolved : undefined
  }
  const templateEnvName = (value: unknown): string | undefined => {
    const text = stringValue(value)
    if (!text) return undefined
    const match = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text) ?? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text)
    return match?.[1]
  }

  const explicit = fromTemplate(opts.apiKey)
  if (explicit) {
    // Keep the template form for Provider.Info only when the option was
    // written as one; a literal secret must never be copied into settings.
    const raw = stringValue(opts.apiKey) ?? ""
    const isTemplate = raw.includes("{env:") || raw.includes("${")
    return {
      apiKey: explicit,
      apiKeyTemplate: isTemplate ? raw : undefined,
      envNames,
      resolvedEnvName: templateEnvName(opts.apiKey),
    }
  }
  const settingsKey = fromTemplate(existingSettings?.apiKey)
  if (settingsKey) {
    const raw = stringValue(existingSettings?.apiKey) ?? ""
    return {
      apiKey: settingsKey,
      apiKeyTemplate: raw.includes("{env:") || raw.includes("${") ? raw : undefined,
      envNames,
      resolvedEnvName: templateEnvName(existingSettings?.apiKey),
    }
  }

  for (const name of envNames) {
    const value = stringValue(env[name])
    if (value) return { apiKey: value, envNames, resolvedEnvName: name }
  }
  return { envNames }
}

function resolveHeaders(
  declared: Record<string, string> | undefined,
  env: LooseRecord,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(declared ?? {})) {
    if (typeof value === "string") out[key] = resolveTemplates(value, env)
  }
  return out
}

export function buildResolvedTarget(
  opts: ProviderTargetOptions,
  existing: Provider.Info | undefined,
  settings: PluginSettings,
  warnings: string[],
  env: LooseRecord = process.env as LooseRecord,
): ResolvedTarget | undefined {
  const label = `provider ${JSON.stringify(opts.id)}`
  const existingSettings = (existing?.settings ?? undefined) as LooseRecord | undefined
  const existingHeaders = (existing?.headers ?? undefined) as Record<string, string> | undefined

  const baseURL = resolveTemplates(stringValue(opts.baseURL) ?? stringValue(existingSettings?.baseURL) ?? "", env)
  if (!baseURL) {
    warnings.push(`${label}: no baseURL in plugin options or existing provider settings; skipping`)
    return undefined
  }

  const { apiKey, apiKeyTemplate, envNames } = resolveApiKey(
    opts,
    existingSettings,
    env,
    !opts.env && !opts.apiKey,
    opts.id,
  )
  const providerApiKeySetting = apiKey
  const declaredHeaders = { ...(existingHeaders ?? {}), ...(opts.headers ?? {}) }
  const discoveryHeaders = resolveHeaders(declaredHeaders, env)
  if (apiKey && !Object.keys(discoveryHeaders).some((k) => k.toLowerCase() === "authorization")) {
    discoveryHeaders.Authorization = `Bearer ${apiKey}`
  }

  const defaultLimit = {
    context: positiveInt(opts.defaultLimit?.context) ?? 200_000,
    output: positiveInt(opts.defaultLimit?.output) ?? 32_000,
  }
  const caps = opts.defaultCapabilities
  const defaultCapabilities: Model.Capabilities = {
    tools: caps?.tools ?? true,
    input: caps?.input ?? ["text", "image"],
    output: caps?.output ?? ["text"],
    ...(caps?.temperature !== undefined ? { temperature: caps.temperature } : {}),
    ...(caps?.freeform !== undefined ? { freeform: caps.freeform as Model.Capabilities["freeform"] } : {}),
  }

  return {
    id: opts.id,
    name: opts.name ?? existing?.name ?? opts.id,
    baseURL,
    modelsPath: stringValue(opts.modelsPath) ?? "/models",
    package: opts.package ?? existing?.package ?? DEFAULT_PACKAGE,
    apiKeyTemplate,
    providerApiKeySetting,
    apiKey,
    envNames,
    discoveryHeaders,
    declaredHeaders: Object.keys(declaredHeaders).length > 0 ? declaredHeaders : undefined,
    stripProviderPrefix: opts.stripProviderPrefix ?? true,
    includeEmbedding: opts.includeEmbedding ?? false,
    include: compilePatterns(opts.include, warnings, `${label} include`),
    exclude: compilePatterns(opts.exclude, warnings, `${label} exclude`),
    defaultLimit,
    defaultCapabilities,
    overrides: opts.models ?? {},
    fallbackModels: opts.fallbackModels ?? [],
    ...(opts.effortLevels !== false && Array.isArray(opts.effortLevels) && opts.effortLevels.length > 0
      ? { effortLevels: opts.effortLevels.filter((level): level is string => typeof level === "string" && level.length > 0) }
      : {}),
    detectEffort: opts.effortLevels === undefined,
  }
}

/** Auto mode: config providers with a baseURL and an OpenAI-compatible (or unspecified custom) package. */
export function autoTargets(
  providers: readonly Provider.Info[],
  settings: PluginSettings,
  warnings: string[],
): ResolvedTarget[] {
  const targets: ResolvedTarget[] = []
  for (const provider of providers) {
    const id = String(provider.id)
    if (BUILT_IN_DISCOVERY_PROVIDERS.has(id)) continue
    if (provider.activation === "disabled") continue
    const rawSettings = (provider.settings ?? undefined) as LooseRecord | undefined
    if (!stringValue(rawSettings?.baseURL)) continue
    const pkg = provider.package ?? ""
    if (pkg && !pkg.includes("openai-compatible")) continue
    const target = buildResolvedTarget({ id }, provider, settings, warnings)
    if (target) targets.push(target)
  }
  return targets
}

export function buildModelsURL(baseURL: string, modelsPath: string): string {
  if (/^https?:\/\//i.test(modelsPath)) return modelsPath
  const base = baseURL.replace(/\/+$/, "")
  const path = modelsPath.startsWith("/") ? modelsPath : `/${modelsPath}`
  return `${base}${path}`
}

/** Normalise the known list-models payload shapes to an entry array. */
export function extractModelEntries(payload: unknown): LooseRecord[] {
  const list: unknown[] | undefined = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? (payload.data as unknown[])
      : isRecord(payload) && Array.isArray(payload.models)
        ? (payload.models as unknown[])
        : isRecord(payload) && Array.isArray(payload.items)
          ? (payload.items as unknown[])
          : undefined
  if (!list) return []
  return list.filter(isRecord)
}

function firstPositiveInt(entry: LooseRecord, keys: Array<unknown>): number | undefined {
  for (const key of keys) {
    const value = positiveInt(key)
    if (value) return value
  }
  void entry
  return undefined
}

function num(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = numberValue(value)
    if (parsed !== undefined && parsed >= 0) return parsed
  }
  return undefined
}

/** Per-million-token cost tiers from the shapes gateways actually return. Empty when unknown. */
export function buildCost(entry: LooseRecord): Model.Info["cost"] {
  const perToken = (value: unknown): number | undefined => {
    const parsed = num(value)
    return parsed === undefined ? undefined : parsed * 1_000_000
  }
  const tier = (input?: number, output?: number, read?: number, write?: number) => {
    if (input === undefined && output === undefined) return []
    const inp = input ?? 0
    const out = output ?? 0
    return [
      {
        input: inp,
        output: out,
        cache: { read: read ?? inp, write: write ?? inp },
      },
    ] as unknown as Model.Info["cost"]
  }

  const perMtok = isRecord(entry.price_per_mtok) ? entry.price_per_mtok : undefined
  if (perMtok) {
    return tier(
      num(perMtok.input, perMtok.prompt),
      num(perMtok.output, perMtok.completion),
      num(perMtok.cache_read, perMtok.cached_input),
      num(perMtok.cache_write),
    )
  }

  const pricing = isRecord(entry.pricing) ? entry.pricing : undefined
  if (pricing) {
    const currency = stringValue(pricing.currency)
    // Only USD pricing maps onto Model cost (displayed as USD). Non-USD gateways need an explicit override.
    if (!currency || currency.toUpperCase() === "USD") {
      return tier(perToken(pricing.prompt ?? pricing.input), perToken(pricing.completion ?? pricing.output))
    }
    return []
  }

  const cost = isRecord(entry.cost) ? entry.cost : undefined
  if (cost) return tier(num(cost.input), num(cost.output), num(cost.cache_read), num(cost.cache_write))

  const direct = num(entry.price_input, entry.input_price, entry.prompt_price)
  const directOut = num(entry.price_output, entry.output_price, entry.completion_price)
  if (direct !== undefined || directOut !== undefined) return tier(direct, directOut)

  return []
}

function releasedMs(entry: LooseRecord): number {
  const raw = entry.created ?? entry.released ?? entry.release_date ?? entry.date
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Seconds since epoch stay below 1e12 until 2286; stored values are milliseconds.
    return Math.floor(raw < 1e12 ? raw * 1000 : raw)
  }
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function humanizeName(segment: string): string {
  return segment
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^|\s)([a-z])/g, (_m, pre: string, ch: string) => `${pre}${ch.toUpperCase()}`)
}

/** Which fields came from the provider/override rather than plugin defaults. */
export interface DiscoveredFields {
  name: boolean
  context: boolean
  output: boolean
  cost: boolean
  capabilities: boolean
}

export const DISCOVERED_FIELDS: unique symbol = Symbol("oc-model-discovery.fields")

export function discoveredFields(model: Model.Info): DiscoveredFields | undefined {
  return (model as unknown as Record<symbol, DiscoveredFields | undefined>)[DISCOVERED_FIELDS]
}

function entryCapabilitiesExplicit(entry: LooseRecord): boolean {
  return (
    isRecord(entry.capabilities) ||
    typeof entry.tools === "boolean" ||
    Array.isArray(entry.supported_parameters) ||
    (isRecord(entry.architecture) && Array.isArray(entry.architecture.input_modalities)) ||
    entry.multimodal !== undefined
  )
}

function entryCapabilities(entry: LooseRecord, target: ResolvedTarget): Model.Capabilities {
  const caps: Mutable<Model.Capabilities> = { ...target.defaultCapabilities }
  const own = isRecord(entry.capabilities) ? entry.capabilities : undefined
  if (own) {
    if (typeof own.tools === "boolean") caps.tools = own.tools
    if (Array.isArray(own.input)) caps.input = own.input.filter((v): v is string => typeof v === "string")
    if (Array.isArray(own.output)) caps.output = own.output.filter((v): v is string => typeof v === "string")
    if (typeof own.temperature === "boolean") caps.temperature = own.temperature
  }
  if (typeof entry.tools === "boolean") caps.tools = entry.tools
  const params = entry.supported_parameters
  if (Array.isArray(params)) caps.tools = params.some((p) => p === "tools")
  const modalities = isRecord(entry.architecture) ? entry.architecture.input_modalities : undefined
  if (Array.isArray(modalities)) {
    const mods = modalities.filter((v): v is string => typeof v === "string")
    if (mods.length > 0) caps.input = [...new Set(mods)]
  }
  if (entry.multimodal === false) caps.input = ["text"]
  return caps
}

function entrySignalsReasoning(entry: LooseRecord): boolean {
  const params = entry.supported_parameters
  if (Array.isArray(params) && params.some((p) => p === "reasoning" || p === "reasoning_effort")) return true
  return entry.reasoning !== undefined && entry.reasoning !== false && entry.reasoning !== null
}

/** Effort variants for one entry, or undefined when the model gets none. */
function effortVariants(entry: LooseRecord, target: ResolvedTarget): Model.Info["variants"] | undefined {
  const levels =
    target.effortLevels ??
    (target.detectEffort && entrySignalsReasoning(entry) ? DEFAULT_EFFORT_LEVELS : undefined)
  if (!levels || levels.length === 0) return undefined
  return levels.map((level) =>
    // ponytail: unspecified effort = variant with no body; provider default applies. `settings.reasoningEffort`/`body` set elsewhere still wins.
    level === "default" ? { id: level } : { id: level, body: { reasoning_effort: level } },
  ) as unknown as Model.Info["variants"]
}

function applyOverride(model: Model.Info, override: ModelOverride | undefined, released: number): Model.Info {
  if (!override) return model
  const out: Mutable<Model.Info> = { ...model }
  if (override.name) out.name = override.name
  if (override.modelID) out.modelID = Model.ID.make(override.modelID)
  if (override.type) out.type = override.type as Model.Info["type"]
  if (override.family) out.family = Model.Family.make(override.family)
  if (override.package) out.package = override.package
  const lim = override.limit
  if (lim) {
    out.limit = {
      context: positiveInt(lim.context) ?? out.limit.context,
      output: positiveInt(lim.output) ?? out.limit.output,
      ...(positiveInt(lim.input) ? { input: positiveInt(lim.input) } : out.limit.input ? { input: out.limit.input } : {}),
    }
  }
  const cap = override.capabilities
  if (cap) {
    out.capabilities = {
      ...out.capabilities,
      ...(cap.tools !== undefined ? { tools: cap.tools } : {}),
      ...(cap.input ? { input: cap.input } : {}),
      ...(cap.output ? { output: cap.output } : {}),
      ...(cap.temperature !== undefined ? { temperature: cap.temperature } : {}),
      ...(cap.freeform ? { freeform: cap.freeform as Model.Capabilities["freeform"] } : {}),
    }
  }
  if (override.cost) out.cost = override.cost as Model.Info["cost"]
  if (override.settings) out.settings = override.settings as Model.Info["settings"]
  if (override.headers) out.headers = override.headers
  if (override.body) out.body = override.body
  if (override.compatibility) out.compatibility = override.compatibility as Model.Info["compatibility"]
  if (override.variants) out.variants = override.variants as Model.Info["variants"]
  if (override.disabled === true || override.enabled === false) out.enabled = false
  if (override.enabled === true && override.disabled !== true) out.enabled = true
  if (released !== model.time.released) out.time = { released }
  else if (override.released !== undefined) out.time = { released: releasedMs({ created: override.released }) }
  // An output limit larger than the context is never valid.
  if (out.limit.output > out.limit.context) out.limit = { ...out.limit, output: out.limit.context }
  return out
}

/** Map raw list-models entries to Model.Info values for one provider. Pure; unit-tested. */
export function toModelInfos(
  providerID: string,
  entries: readonly LooseRecord[],
  target: ResolvedTarget,
): Model.Info[] {
  const pid = Provider.ID.make(providerID)
  const seen = new Set<string>()
  const models: Model.Info[] = []

  for (const entry of entries) {
    const upstream = stringValue(entry.id) ?? stringValue(entry.modelID) ?? stringValue(entry.model) ?? stringValue(entry.name)
    if (!upstream) continue

    const type = stringValue(entry.type)
    if (type === "embedding" && !target.includeEmbedding) continue
    if (entry.disabled === true || entry.hidden === true) continue

    const catalog = target.stripProviderPrefix && upstream.startsWith(`${providerID}/`)
      ? upstream.slice(providerID.length + 1)
      : upstream
    if (!catalog || seen.has(catalog)) continue

    const matches = (re: RegExp) => re.test(upstream) || re.test(catalog)
    if (target.include.length > 0 && !target.include.some(matches)) continue
    if (target.exclude.some(matches)) continue
    seen.add(catalog)

    const limits = isRecord(entry.limits) ? entry.limits : isRecord(entry.limit) ? entry.limit : {}
    const foundContext = firstPositiveInt(entry, [
      entry.context_length,
      entry.context_window,
      entry.max_model_len,
      entry.max_context_length,
      entry.context,
      limits.context,
      limits.max_context,
      isRecord(entry.top_provider) ? entry.top_provider.context_length : undefined,
    ])
    const context = foundContext ?? target.defaultLimit.context
    const foundOutput = firstPositiveInt(entry, [
      entry.max_output_tokens,
      entry.max_output_length,
      entry.output_limit,
      entry.max_tokens,
      limits.output,
      limits.max_output,
    ])
    let output = foundOutput ?? target.defaultLimit.output
    if (output > context) output = context
    const input = firstPositiveInt(entry, [entry.input_length, limits.input, limits.input_length])

    const segment = catalog.split("/").pop() ?? catalog
    const name = stringValue(entry.name) ?? humanizeName(segment)
    const override = target.overrides[catalog] ?? target.overrides[upstream]
    const family = stringValue(entry.family)

    const entryCost = buildCost(entry)
    const variants = effortVariants(entry, target)
    const base: Model.Info = {
      ...Model.Info.default(pid, Model.ID.make(catalog)),
      modelID: Model.ID.make(upstream),
      name,
      capabilities: entryCapabilities(entry, target),
      time: { released: releasedMs(entry) },
      cost: entryCost,
      limit: { context, output, ...(input && input < context ? { input } : {}) },
      ...(variants ? { variants } : {}),
      ...(type && type !== "chat" ? { type: type as Model.Info["type"] } : {}),
      ...(family ? { family: Model.Family.make(family) } : {}),
    }
    const mapped = applyOverride(base, override, base.time.released)
    const fields: DiscoveredFields = {
      name: stringValue(entry.name) !== undefined || override?.name !== undefined,
      context: foundContext !== undefined || override?.limit?.context !== undefined,
      output: foundOutput !== undefined || override?.limit?.output !== undefined,
      cost: entryCost.length > 0 || override?.cost !== undefined,
      capabilities: entryCapabilitiesExplicit(entry) || override?.capabilities !== undefined,
    }
    Object.defineProperty(mapped, DISCOVERED_FIELDS, { value: fields, enumerable: false })
    models.push(mapped)
  }

  return models
}

/** Stable comparison for change detection (order-insensitive). */
export function sameInventory(a: readonly Model.Info[], b: readonly Model.Info[]): boolean {
  if (a.length !== b.length) return false
  const byId = (list: readonly Model.Info[]) =>
    [...list].sort((x, y) => String(x.id).localeCompare(String(y.id))).map((m) => JSON.stringify(m))
  const left = byId(a)
  const right = byId(b)
  return left.every((value, i) => value === right[i])
}

export interface FetchDeps {
  fetchFn?: typeof fetch
  userAgent?: string
  timeoutMs?: number
  signal?: AbortSignal
  attempts?: number
}

function combinedSignal(deps: FetchDeps): AbortSignal {
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const outer = deps.signal
  if (!outer) return timeout
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyFn === "function" ? anyFn([timeout, outer]) : timeout
}

/**
 * Fetch one provider's model list and map it to Model.Info values.
 * Throws on HTTP/network failure so callers can keep the last good inventory.
 */
export async function fetchProviderModels(target: ResolvedTarget, deps: FetchDeps = {}): Promise<Model.Info[]> {
  const fetchFn = deps.fetchFn ?? fetch
  const attempts = Math.max(1, deps.attempts ?? 2)
  const url = buildModelsURL(target.baseURL, target.modelsPath)
  let lastError: unknown

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const headers = new Headers(target.discoveryHeaders)
      if (!headers.has("Accept")) headers.set("Accept", "application/json")
      if (!headers.has("User-Agent")) headers.set("User-Agent", deps.userAgent ?? DEFAULT_USER_AGENT)
      const response = await fetchFn(url, { headers, signal: combinedSignal(deps) })
      if (!response.ok) {
        // Retry transient 5xx once; 4xx (auth, UA bot-wall) will not heal by retrying.
        if (response.status >= 500 && attempt < attempts) continue
        throw new Error(`HTTP ${response.status} from ${url}`)
      }
      const payload: unknown = await response.json()
      const entries = extractModelEntries(payload)
      if (entries.length === 0) throw new Error(`no models in response from ${url}`)
      return toModelInfos(target.id, entries, target)
    } catch (error) {
      lastError = error
      const aborted = deps.signal?.aborted
      if (aborted) break
      if (attempt < attempts && !(error instanceof SyntaxError)) {
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      } else if (error instanceof SyntaxError) {
        break
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}
