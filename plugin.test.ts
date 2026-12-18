import assert from "node:assert/strict"
import test from "node:test"
import plugin from "./index.js"
import { MODEL_NOT_IN_PLAN_MESSAGE } from "./provider-error.js"
import { CMD_USAGE_COMMAND, CommandCodeUsage } from "./rpc.js"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

test("registers the provider, connect methods, models, variants, and session hooks", async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => Response.json({ data: [{ id: "openai/gpt:test", context_length: 64_000 }] })

  const methods: unknown[] = []
  const integration: Record<string, unknown> = {}
  const provider: Record<string, unknown> = { settings: {} }
  const models = new Map<string, Record<string, any>>()
  const hooks = new Map<string, { callback: (event: any) => Promise<void> | void; options: unknown }>()

  const ctx = {
    integration: {
      transform: async (callback: (editor: any) => void) => callback({
        update: (_id: string, update: (value: any) => void) => update(integration),
        method: { update: (value: unknown) => methods.push(value) },
      }),
    },
    provider: {
      transform: async (callback: (editor: any) => void) => callback({
        update: (_id: string, update: (value: any) => void) => update(provider),
        models: { update: (_provider: string, id: string, update: (value: any) => void) => {
          const model = { settings: {}, variants: [] }
          update(model)
          models.set(id, model)
        } },
      }),
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void, options: unknown) => {
        hooks.set(name, { callback, options })
      },
    },
    rpc: { register: async () => {} },
  }

  await plugin.setup(ctx as never)

  assert.deepEqual(methods, [
    { integrationID: "command-code", method: { type: "key", label: "Command Code API key" } },
    { integrationID: "command-code", method: { type: "env", names: ["CMD_API_KEY"] } },
  ])
  assert.equal(plugin.id, "command-code.provider")
  assert.equal(CommandCodeUsage.id, "command-code.provider.usage")
  assert.equal(CMD_USAGE_COMMAND, "cmd-usage")
  assert.equal(integration.name, "Command Code")
  assert.equal(provider.name, "Command Code")
  assert.equal(provider.package, "@opencode/ai/providers/openai-compatible")
  assert.deepEqual(models.get("openai/gpt:test")?.variants.map((item: any) => item.body.reasoning_effort), [
    "low", "medium", "high", "xhigh", "max",
  ])

  const requestHook = hooks.get("model.request")
  assert.ok(requestHook)
  assert.deepEqual(requestHook.options, { providerID: "command-code" })

  // Uses event.sessionID when present
  const withSessionEvent = { sessionID: "ses_abc123", headers: {} as Record<string, string> }
  await requestHook.callback(withSessionEvent)
  assert.equal(withSessionEvent.headers["CommandCode-Session-Id"], "ses_abc123")

  // Truncates sessionID to 256 characters
  const longSessionID = "s".repeat(300)
  const longSessionEvent = { sessionID: longSessionID, headers: {} as Record<string, string> }
  await requestHook.callback(longSessionEvent)
  assert.equal(longSessionEvent.headers["CommandCode-Session-Id"], "s".repeat(256))

  // Falls back to a valid UUID when sessionID is missing or blank
  const missingSessionEvent = { sessionID: "", headers: {} as Record<string, string> }
  await requestHook.callback(missingSessionEvent)
  assert.match(missingSessionEvent.headers["CommandCode-Session-Id"], UUID_PATTERN)

  // Does not overwrite an existing CommandCode-Session-Id header (exact or different casing)
  const existingHeaderEvent = {
    sessionID: "ses_new",
    headers: { "CommandCode-Session-Id": "ses_existing" } as Record<string, string>,
  }
  await requestHook.callback(existingHeaderEvent)
  assert.equal(existingHeaderEvent.headers["CommandCode-Session-Id"], "ses_existing")

  const existingLowercaseHeaderEvent = {
    sessionID: "ses_new",
    headers: { "commandcode-session-id": "ses_existing_lower" } as Record<string, string>,
  }
  await requestHook.callback(existingLowercaseHeaderEvent)
  assert.equal(existingLowercaseHeaderEvent.headers["commandcode-session-id"], "ses_existing_lower")
  assert.equal(existingLowercaseHeaderEvent.headers["CommandCode-Session-Id"], undefined)

  // Existing http.response hook continues working
  const responseHook = hooks.get("http.response")
  assert.ok(responseHook)
  assert.deepEqual(responseHook.options, { providerID: "command-code" })

  const responseEvent = {
    response: Response.json(
      { error: { code: "MODEL_NOT_IN_PLAN", message: "not enabled" } },
      { status: 403 },
    ),
  }
  await responseHook.callback(responseEvent)
  assert.equal(responseEvent.response.status, 403)
  assert.deepEqual(await responseEvent.response.json(), {
    error: { code: "MODEL_NOT_IN_PLAN", message: MODEL_NOT_IN_PLAN_MESSAGE },
  })
})

test("catalog failure does not prevent plugin setup", async (t) => {
  const originalFetch = globalThis.fetch
  const originalError = console.error
  const errors: string[] = []
  t.after(() => { globalThis.fetch = originalFetch; console.error = originalError })
  globalThis.fetch = async () => new Response("down", { status: 503 })
  console.error = (message?: unknown) => { errors.push(String(message)) }

  let providerTransformRan = false
  const ctx = {
    integration: { transform: async (callback: (editor: any) => void) => callback({
      update: (_id: string, update: (value: any) => void) => update({}),
      method: { update: () => {} },
    }) },
    provider: { transform: async (callback: (editor: any) => void) => {
      providerTransformRan = true
      callback({ update: (_id: string, update: (value: any) => void) => update({ settings: {} }), models: { update: () => {} } })
    } },
    session: { hook: async () => {} },
    rpc: { register: async () => {} },
  }

  await plugin.setup(ctx as never)
  assert.equal(providerTransformRan, true)
  assert.deepEqual(errors, ["[command-code.provider] Model catalog unavailable (HTTP 503). Restart OpenCode to retry."])
})
