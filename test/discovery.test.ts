import assert from "node:assert/strict"
import { createServer } from "node:http"
import { describe, it } from "node:test"
import {
  autoTargets,
  buildCost,
  buildModelsURL,
  buildResolvedTarget,
  extractModelEntries,
  fetchProviderModels,
  parseOptions,
  resolveTemplates,
  sameInventory,
  toModelInfos,
  type ProviderTargetOptions,
  type ResolvedTarget,
} from "../src/discovery.ts"
import { Provider } from "@opencode/plugin"

const settings = parseOptions({})

function target(opts: ProviderTargetOptions, env: Record<string, string> = {}): ResolvedTarget {
  const warnings: string[] = []
  const resolved = buildResolvedTarget({ baseURL: "https://example.test/v1", ...opts }, undefined, settings, warnings, env)
  assert.ok(resolved, `target should resolve, warnings: ${warnings.join("; ")}`)
  return resolved
}

describe("parseOptions", () => {
  it("applies defaults in auto mode", () => {
    const parsed = parseOptions({})
    assert.equal(parsed.providers, undefined)
    assert.equal(parsed.refreshIntervalMs, 600_000)
    assert.equal(parsed.timeoutMs, 10_000)
  })

  it("disables the timer on 0/false and keeps valid explicit providers", () => {
    const parsed = parseOptions({ refreshIntervalMs: 0, providers: [{ id: "acme" }, { nope: true }] })
    assert.equal(parsed.refreshIntervalMs, 0)
    assert.deepEqual(parsed.providers?.map((p) => p.id), ["acme"])
    assert.equal(parsed.warnings.length, 1)
  })
})

describe("resolveTemplates / buildModelsURL", () => {
  it("resolves {env:} and ${} templates", () => {
    assert.equal(resolveTemplates("{env:KEY}/x/${KEY}", { KEY: "k" }), "k/x/k")
    assert.equal(resolveTemplates("{env:MISSING}", {}), "")
  })

  it("joins baseURL and modelsPath without double slashes", () => {
    assert.equal(buildModelsURL("https://h/v1/", "/models"), "https://h/v1/models")
    assert.equal(buildModelsURL("https://h", "v1/models"), "https://h/v1/models")
    assert.equal(buildModelsURL("https://h/v1", "https://other/models"), "https://other/models")
  })
})

describe("extractModelEntries", () => {
  it("handles data[], models[], bare arrays, and junk", () => {
    assert.equal(extractModelEntries({ data: [{ id: "a" }] }).length, 1)
    assert.equal(extractModelEntries({ models: [{ id: "a" }] }).length, 1)
    assert.equal(extractModelEntries([{ id: "a" }]).length, 1)
    assert.deepEqual(extractModelEntries({ nope: true }), [])
    assert.deepEqual(extractModelEntries("x"), [])
  })
})

describe("toModelInfos mapping", () => {
  it("maps a minimal OpenAI-style entry, stripping the provider prefix but keeping the upstream modelID", () => {
    const models = toModelInfos("ghrocx", [{ id: "ghrocx/claude-fable-5.2", object: "model", owned_by: "ghrocx" }], target({ id: "ghrocx" }))
    assert.equal(models.length, 1)
    assert.equal(models[0].id, "claude-fable-5.2")
    assert.equal(models[0].modelID, "ghrocx/claude-fable-5.2")
    assert.equal(models[0].providerID, "ghrocx")
    assert.equal(models[0].name, "Claude Fable 5.2")
    assert.deepEqual(models[0].limit, { context: 200_000, output: 32_000 })
    assert.equal(models[0].capabilities.tools, true)
    assert.deepEqual(models[0].cost, [])
  })

  it("keeps the full upstream ID as catalog ID when stripping is disabled", () => {
    const models = toModelInfos(
      "ghrocx",
      [{ id: "ghrocx/claude-fable-5.2" }],
      target({ id: "ghrocx", stripProviderPrefix: false }),
    )
    assert.equal(models[0].id, "ghrocx/claude-fable-5.2")
  })

  it("maps rich Biggie-style metadata: name, context_length, price_per_mtok", () => {
    const models = toModelInfos(
      "biggie-solutions",
      [
        {
          id: "claude-fable-5.1",
          name: "Claude Fable 5.1",
          owned_by: "biggie",
          context_length: 1_000_000,
          price_per_mtok: { input: 10, output: 50 },
          created: 1_797_005_145,
        },
      ],
      target({ id: "biggie-solutions" }),
    )
    assert.equal(models[0].name, "Claude Fable 5.1")
    assert.equal(models[0].limit.context, 1_000_000)
    assert.deepEqual(models[0].cost, [{ input: 10, output: 50, cache: { read: 10, write: 10 } }])
    assert.equal(models[0].time.released, 1_797_005_145_000)
  })

  it("clamps output limit to the context limit", () => {
    const models = toModelInfos("x", [{ id: "tiny", context_length: 4000 }], target({ id: "x" }))
    assert.deepEqual(models[0].limit, { context: 4000, output: 4000 })
  })

  it("infers tool support from supported_parameters", () => {
    const t = target({ id: "x" })
    const noTools = toModelInfos("x", [{ id: "a", supported_parameters: ["temperature"] }], t)
    const tools = toModelInfos("x", [{ id: "b", supported_parameters: ["tools", "temperature"] }], t)
    assert.equal(noTools[0].capabilities.tools, false)
    assert.equal(tools[0].capabilities.tools, true)
  })

  it("generates effort variants when the entry signals reasoning, and none otherwise", () => {
    const t = target({ id: "x" })
    const reasoning = toModelInfos("x", [{ id: "r", supported_parameters: ["reasoning", "tools"] }], t)
    assert.deepEqual(reasoning[0].variants, [
      { id: "default" },
      { id: "low", body: { reasoning_effort: "low" } },
      { id: "medium", body: { reasoning_effort: "medium" } },
      { id: "high", body: { reasoning_effort: "high" } },
    ])
    const plain = toModelInfos("x", [{ id: "p", supported_parameters: ["tools"] }], t)
    assert.deepEqual(plain[0].variants, [])
  })

  it("honours explicit effortLevels and effortLevels: false", () => {
    const explicit = toModelInfos("x", [{ id: "a" }], target({ id: "x", effortLevels: ["minimal", "high"] }))
    assert.deepEqual(explicit[0].variants, [
      { id: "minimal", body: { reasoning_effort: "minimal" } },
      { id: "high", body: { reasoning_effort: "high" } },
    ])
    const withDefault = toModelInfos("x", [{ id: "a" }], target({ id: "x", effortLevels: ["default", "high"] }))
    assert.deepEqual(withDefault[0].variants, [
      { id: "default" },
      { id: "high", body: { reasoning_effort: "high" } },
    ])
    const off = toModelInfos(
      "x",
      [{ id: "r", reasoning: true }],
      target({ id: "x", effortLevels: false }),
    )
    assert.deepEqual(off[0].variants, [])
  })

  it("lets a per-model variants override replace generated effort variants", () => {
    const t = target({ id: "x", models: { r: { variants: [{ id: "max", body: { reasoning_effort: "max" } }] } } })
    const models = toModelInfos("x", [{ id: "r", reasoning: true }], t)
    assert.deepEqual(models[0].variants, [{ id: "max", body: { reasoning_effort: "max" } }])
  })

  it("skips embeddings unless includeEmbedding is set", () => {
    const entry = { id: "text-embedding-3-small", type: "embedding" }
    assert.equal(toModelInfos("x", [entry], target({ id: "x" })).length, 0)
    assert.equal(toModelInfos("x", [entry], target({ id: "x", includeEmbedding: true })).length, 1)
  })

  it("applies include/exclude regexes and dedupes catalog IDs", () => {
    const t = target({ id: "x", include: ["^claude-"], exclude: ["mini"] })
    const models = toModelInfos("x", [{ id: "claude-opus" }, { id: "claude-opus" }, { id: "claude-mini" }, { id: "gpt-9" }], t)
    assert.deepEqual(models.map((m) => m.id), ["claude-opus"])
  })

  it("applies per-model overrides: partial limit, capabilities, disabled, cost", () => {
    const t = target({
      id: "x",
      models: {
        coder: {
          limit: { context: 500_000 },
          capabilities: { input: ["text"] },
          disabled: true,
          cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 1 } }],
        },
      },
    })
    const models = toModelInfos("x", [{ id: "coder", context_length: 128_000 }], t)
    assert.equal(models[0].limit.context, 500_000)
    assert.equal(models[0].limit.output, 32_000)
    assert.deepEqual(models[0].capabilities.input, ["text"])
    assert.equal(models[0].enabled, false)
    assert.deepEqual(models[0].cost, [{ input: 1, output: 2, cache: { read: 0.1, write: 1 } }])
  })
})

describe("buildCost", () => {
  it("converts per-token USD pricing strings to per-million numbers", () => {
    // $0.00001/token = $10 per million tokens.
    assert.deepEqual(buildCost({ pricing: { prompt: "0.00001", completion: "0.00005", currency: "USD" } }), [
      { input: 10, output: 50, cache: { read: 10, write: 10 } },
    ])
  })

  it("ignores non-USD pricing instead of mislabeling it as USD", () => {
    assert.deepEqual(buildCost({ pricing: { prompt: "0.00001", completion: "0.00005", currency: "biggie_dollar" } }), [])
  })
})

describe("buildResolvedTarget", () => {
  it("resolves the API key from the env list in order", () => {
    const t = target({ id: "x", env: ["MISSING_KEY", "PRESENT_KEY"] }, { PRESENT_KEY: "sekret" })
    assert.equal(t.apiKey, "sekret")
    assert.ok(t.discoveryHeaders.Authorization?.includes("sekret"))
    assert.deepEqual(t.envNames, ["MISSING_KEY", "PRESENT_KEY"])
    // Plugin-created providers need the resolved key in settings.apiKey at
    // chat time (the runtime does not resolve templates there).
    assert.equal(t.providerApiKeySetting, "sekret")
  })

  it("keeps a declared {env:...} template as template, resolved separately", () => {
    const t = target({ id: "x", apiKey: "{env:LIT_KEY}" }, { LIT_KEY: "literal-secret" })
    assert.equal(t.apiKey, "literal-secret")
    assert.equal(t.apiKeyTemplate, "{env:LIT_KEY}")
    assert.equal(t.providerApiKeySetting, "literal-secret")
  })

  it("falls back to an existing provider's baseURL and settings.apiKey template", () => {
    const existing: Provider.Info = {
      ...Provider.Info.empty(Provider.ID.make("acme")),
      name: "Acme",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://acme.example/v1", apiKey: "{env:ACME_KEY}" },
    }
    const warnings: string[] = []
    const t = buildResolvedTarget({ id: "acme" }, existing, settings, warnings, { ACME_KEY: "k1" })
    assert.equal(t?.baseURL, "https://acme.example/v1")
    assert.equal(t?.apiKey, "k1")
    assert.equal(t?.apiKeyTemplate, "{env:ACME_KEY}")
  })

  it("skips a provider with no baseURL anywhere", () => {
    const warnings: string[] = []
    const t = buildResolvedTarget({ id: "nope" }, undefined, settings, warnings, {})
    assert.equal(t, undefined)
    assert.match(warnings.join(" "), /no baseURL/)
  })
})

describe("autoTargets", () => {
  it("only picks custom OpenAI-compatible providers with a baseURL", () => {
    const mk = (id: string, over: Partial<Provider.Info>): Provider.Info => ({
      ...Provider.Info.empty(Provider.ID.make(id)),
      name: id,
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://example.test/v1" },
      ...over,
    })
    const providers: Provider.Info[] = [
      mk("custom", {}),
      mk("ollama", {}), // built-in discovery, must be skipped
      mk("opencode", {}), // first-party provider, must be skipped
      mk("off", { activation: "disabled" }),
      mk("anthropic", { package: "@opencode/ai/providers/anthropic" }),
      { ...mk("no-url", {}), settings: {} },
    ]
    const targets = autoTargets(providers, settings, [])
    assert.deepEqual(targets.map((t) => t.id), ["custom"])
  })
})

describe("sameInventory", () => {
  it("is order-insensitive and detects changes", () => {
    const t = target({ id: "x" })
    const a = toModelInfos("x", [{ id: "one" }, { id: "two" }], t)
    const b = toModelInfos("x", [{ id: "two" }, { id: "one" }], t)
    const c = toModelInfos("x", [{ id: "one" }, { id: "three" }], t)
    assert.equal(sameInventory(a, b), true)
    assert.equal(sameInventory(a, c), false)
  })
})

describe("fetchProviderModels (live local HTTP)", () => {
  it("sends bearer auth + user agent and maps the response", async () => {
    const server = createServer((req, res) => {
      if (req.url !== "/v1/models") {
        res.writeHead(404).end()
        return
      }
      if (req.headers.authorization !== "Bearer sekret") {
        res.writeHead(401).end("{}")
        return
      }
      if (!req.headers["user-agent"]?.includes("oc-model-discovery-test")) {
        res.writeHead(403).end("{}")
        return
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ data: [{ id: "mock/coder-1", owned_by: "mock" }] }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    try {
      const t = target(
        { id: "mock", baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "sekret", headers: { "User-Agent": "oc-model-discovery-test/1.0" } },
        {},
      )
      const models = await fetchProviderModels(t, { userAgent: "oc-model-discovery-test/1.0" })
      assert.equal(models.length, 1)
      assert.equal(models[0].id, "coder-1")
      assert.equal(models[0].modelID, "mock/coder-1")
    } finally {
      server.close()
    }
  })

  it("rejects on HTTP 500 so callers keep the last-good inventory", async () => {
    const server = createServer((_req, res) => res.writeHead(500).end("{}"))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    try {
      const t = target({ id: "mock", baseURL: `http://127.0.0.1:${port}/v1` }, {})
      await assert.rejects(fetchProviderModels(t, { attempts: 2, timeoutMs: 2_000 }), /HTTP 500/)
    } finally {
      server.close()
    }
  })
})
