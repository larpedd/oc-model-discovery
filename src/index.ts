import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  DEFAULT_PACKAGE,
  autoTargets,
  buildResolvedTarget,
  discoveredFields,
  fetchProviderModels,
  parseOptions,
  sameInventory,
  toModelInfos,
  type PluginSettings,
  type ProviderTargetOptions,
  type ResolvedTarget,
} from "./discovery.js"

const LOG = "[oc-model-discovery]"

// console.log from plugins does not reach the server log; warn/info both go
// through console.warn so lifecycle lines land in opencode.log (role=server).
function warn(...args: unknown[]): void {
  console.warn(LOG, ...args)
}

function info(...args: unknown[]): void {
  console.warn(LOG, ...args)
}

/** ctx.provider.list() returns a `{ location, data }` envelope. */
function providerList(result: unknown): Provider.Info[] {
  if (Array.isArray(result)) return result as Provider.Info[]
  if (result && typeof result === "object" && Array.isArray((result as { data?: unknown }).data)) {
    return (result as { data: Provider.Info[] }).data
  }
  return []
}

function plausibleModels(value: unknown): Model.Info[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (m): m is Model.Info =>
      !!m &&
      typeof m === "object" &&
      typeof (m as Model.Info).id === "string" &&
      typeof (m as Model.Info).modelID === "string" &&
      typeof (m as Model.Info).providerID === "string",
  )
}

function clone<T>(value: T): T {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T)
}

type MutableModelInfo = { -readonly [K in keyof Model.Info]: Model.Info[K] }

/**
 * Apply a discovered model onto a model-transform draft.
 * Fields the provider did not actually report (see DiscoveredFields) never
 * clobber values an existing candidate already has from the catalog or config;
 * they only fill in defaults for newly created candidates.
 */
function applyDiscovered(draft: MutableModelInfo, model: Model.Info, existing: boolean): void {
  const meta = discoveredFields(model)
  const explicit = (flag: boolean) => !existing || !meta || flag

  draft.modelID = model.modelID
  if (explicit(meta?.name ?? true)) draft.name = model.name
  if (model.type) draft.type = model.type
  if (model.family) draft.family = model.family
  if (model.package) draft.package = model.package
  if (explicit(meta?.capabilities ?? true)) draft.capabilities = clone(model.capabilities)
  if (explicit(meta?.cost ?? true)) draft.cost = clone(model.cost)
  if (!existing || !meta) {
    draft.limit = clone(model.limit)
  } else {
    if (meta.context) draft.limit = { ...draft.limit, context: model.limit.context }
    if (meta.output) draft.limit = { ...draft.limit, output: model.limit.output }
    if (model.limit.input) draft.limit = { ...draft.limit, input: model.limit.input }
  }
  if (draft.limit.output > draft.limit.context) {
    draft.limit = { ...draft.limit, output: draft.limit.context }
  }
  draft.enabled = model.enabled
  // Empty discovered variants must not wipe variants defined in config for an
  // existing model; generated (or overridden) variants still win.
  if (!existing || model.variants.length > 0) draft.variants = clone(model.variants)
  if (model.time.released > 0) draft.time = { released: model.time.released }
  if (model.settings) draft.settings = clone(model.settings)
  if (model.headers) draft.headers = { ...model.headers }
  if (model.body) draft.body = clone(model.body)
  if (model.compatibility) draft.compatibility = clone(model.compatibility)
}

export default Plugin.define({
  id: "oc-model-discovery",

  async setup(ctx) {
    const settings: PluginSettings = parseOptions(ctx.options)
    for (const warning of settings.warnings) warn(warning)

    const abort = new AbortController()

    // Last-good inventory per provider, seeded from plugin storage so a
    // service start during an outage still exposes the previous model list.
    const inventory = new Map<string, Model.Info[]>()
    const seedFromStorage = async (ids: string[]) => {
      for (const id of ids) {
        if (inventory.has(id)) continue
        try {
          const cached = plausibleModels(await ctx.storage.get(`inventory/${id}`))
          if (cached.length > 0) {
            inventory.set(id, cached)
            info(`provider ${id}: restored ${cached.length} cached model(s) from storage`)
          }
        } catch {
          // Storage is best-effort; a cold start just discovers live.
        }
      }
    }
    await seedFromStorage((settings.providers ?? []).map((p) => p.id))

    // Provider definitions from provider.list() (available providers only).
    // During setup this may miss config-defined providers; it is re-read after
    // the first transform replay below. The provider editor is the other
    // source: it lists catalog providers (with config settings applied) but
    // not config-only providers, which core merges in afterwards.
    let listed: Provider.Info[] = []
    const refreshListed = async () => {
      try {
        const fresh = providerList(await ctx.provider.list())
        const byId = new Map(listed.map((p) => [String(p.id), p]))
        for (const provider of fresh) byId.set(String(provider.id), provider)
        listed = [...byId.values()]
      } catch (error) {
        warn("could not list existing providers:", error)
      }
    }
    await refreshListed()

    const captured = new Map<string, Provider.Info>()
    const warned = new Set<string>()
    let targets: ResolvedTarget[] = []

    const resolveTargets = (reason: string): ResolvedTarget[] => {
      const warnings: string[] = []
      const byId = new Map<string, Provider.Info>()
      for (const provider of captured) byId.set(provider[0], provider[1])
      for (const provider of listed) byId.set(String(provider.id), provider)

      let resolved: ResolvedTarget[]
      if (settings.providers) {
        resolved = settings.providers
          .map((opts: ProviderTargetOptions) => buildResolvedTarget(opts, byId.get(opts.id), settings, warnings))
          .filter((t): t is ResolvedTarget => !!t)
      } else {
        // Auto mode considers only listed (available) providers, never the
        // full catalog the editor exposes.
        resolved = autoTargets(listed, settings, warnings)
      }
      for (const warning of warnings) {
        if (warned.has(warning)) continue
        warned.add(warning)
        warn(warning)
      }
      const before = targets.map((t) => t.id).join(",")
      const after = resolved.map((t) => t.id).join(",")
      targets = resolved
      if (before !== after) {
        info(`${reason}: ${resolved.length} discovery target(s): ${after || "(none)"}`)
      }
      return resolved
    }
    resolveTargets("startup")

    const fallbackFor = (target: ResolvedTarget): Model.Info[] =>
      target.fallbackModels.length > 0
        ? toModelInfos(target.id, target.fallbackModels.map((id) => ({ id })), target)
        : []

    const effectiveFor = (target: ResolvedTarget): Model.Info[] => {
      const discovered = inventory.get(target.id) ?? []
      return discovered.length > 0 ? discovered : fallbackFor(target)
    }

    // Provider transform: create providers the catalog does not know.
    // Config-defined providers are absent from the editor at this stage and
    // core merges them in afterwards (their settings/env/static models win
    // for chat requests), so adding a same-ID provider here is also how
    // discovered models join them; catalog providers already in the editor
    // are left alone and handled by the model transform below.
    await ctx.provider.transform((editor) => {
      for (const record of editor.list()) captured.set(String(record.provider.id), record.provider)
      for (const target of targets) {
        if (editor.get(target.id)) continue
        const effective = effectiveFor(target)
        if (effective.length === 0) {
          warn(`provider ${target.id}: discovery returned no models (yet); not registering`)
          continue
        }
        editor.add({
          info: {
            ...Provider.Info.empty(Provider.ID.make(target.id)),
            name: target.name,
            activation: "enabled",
            package: target.package || DEFAULT_PACKAGE,
            // The generic runtime sends settings.apiKey as the bearer token and
            // does not resolve {env:...} templates in plugin-registered
            // settings, so created providers get the resolved key here. It is
            // held in the in-memory registry only (never logged or stored).
            settings: {
              baseURL: target.baseURL,
              ...(target.providerApiKeySetting ? { apiKey: target.providerApiKeySetting } : {}),
            },
            ...(target.declaredHeaders ? { headers: target.declaredHeaders } : {}),
          },
          models: effective,
        })
        info(`provider ${target.id}: registered provider with ${effective.length} model(s)`)
      }
    })

    // Model transform: create/update candidates for every discovered model.
    // This is what makes discovery work for config-defined providers (which
    // have no editor entry): update() creates the candidate under the
    // now-available provider, merging with any static config models.
    const updateFailures = new Set<string>()
    await ctx.model.transform((editor) => {
      for (const target of targets) {
        for (const model of effectiveFor(target)) {
          const modelID = String(model.id)
          const existing = editor.get(target.id, modelID) !== undefined
          try {
            editor.update(target.id, modelID, (draft) => {
              applyDiscovered(draft, model, existing)
            })
          } catch (error) {
            const key = `${target.id}/${modelID}`
            if (!updateFailures.has(key)) {
              updateFailures.add(key)
              warn(`provider ${target.id}: could not register model ${modelID}: ${String(error).slice(0, 160)}`)
            }
          }
        }
      }
    })

    // Force a replay + re-read the listed providers, then complete resolution:
    // config-defined providers (and their baseURL/settings) only become
    // visible to provider.list() once transforms have been applied.
    try {
      await ctx.model.list()
    } catch {
      // A failed read must not abort discovery; resolution stays best-effort.
    }
    await refreshListed()
    resolveTargets("after registration")
    await seedFromStorage(targets.map((t) => t.id))

    /** Fetch every target in parallel. On failure the previous inventory is kept. */
    const fetchAll = async (): Promise<{ changed: boolean; summary: string[] }> => {
      if (targets.length === 0) return { changed: false, summary: [] }
      const results = await Promise.allSettled(
        targets.map((target) =>
          fetchProviderModels(target, {
            timeoutMs: settings.timeoutMs,
            userAgent: settings.userAgent,
            signal: abort.signal,
          }),
        ),
      )
      let changed = false
      const summary: string[] = []
      results.forEach((result, index) => {
        const target = targets[index]
        if (result.status === "rejected") {
          const kept = inventory.get(target.id)?.length ?? 0
          warn(
            `provider ${target.id}: discovery failed (${String(result.reason).slice(0, 200)});` +
              (kept > 0 ? ` keeping ${kept} last-good model(s)` : " no models available"),
          )
          summary.push(`${target.id}: FAILED (${kept} kept)`)
          return
        }
        const models = result.value
        const previous = inventory.get(target.id) ?? []
        if (!sameInventory(previous, models)) changed = true
        inventory.set(target.id, models)
        void ctx.storage.set(`inventory/${target.id}`, models as unknown as never).catch(() => undefined)
        summary.push(`${target.id}: ${models.length} model(s)`)
        info(`provider ${target.id}: discovered ${models.length} model(s)`)
      })
      return { changed, summary }
    }

    // First live discovery. Registrations replay the transforms, so apply the
    // fresh inventory with a reload when it differs from the seeded cache.
    const first = await fetchAll()
    if (first.changed) {
      await ctx.provider.reload()
      await ctx.model.reload()
    }

    const refresh = async (reason: string): Promise<string> => {
      if (abort.signal.aborted) return `${LOG} plugin unloading, skipping ${reason} refresh`
      resolveTargets(`refresh (${reason})`)
      const { changed, summary } = await fetchAll()
      if (changed) {
        await ctx.provider.reload()
        await ctx.model.reload()
      }
      const text = `${LOG} refresh (${reason}): ${summary.join(", ") || "no providers"}${changed ? " — registry reloaded" : ""}`
      info(text)
      return text
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "models-discovery-refresh",
        description: "Re-discover models from custom OpenAI-compatible providers now",
        execute: async ({ sessionID }) => {
          const text = await refresh("command")
          await ctx.session.synthetic({ sessionID, text })
        },
      })
    })

    let timer: ReturnType<typeof setInterval> | undefined
    if (settings.refreshIntervalMs > 0) {
      timer = setInterval(() => {
        void refresh("interval").catch((error) => warn("interval refresh failed:", error))
      }, settings.refreshIntervalMs)
      // Do not keep a bare Node process alive solely for this timer when supported.
      ;(timer as unknown as { unref?: () => void }).unref?.()
      info(`refreshing discovery every ${settings.refreshIntervalMs}ms; use /models-discovery-refresh to force`)
    } else {
      info("periodic refresh disabled; use /models-discovery-refresh to force")
    }

    return () => {
      if (timer) clearInterval(timer)
      abort.abort()
    }
  },
})
