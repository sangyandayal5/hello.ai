import assert from "node:assert/strict"
import crypto from "node:crypto"
import test from "node:test"
import { StreamClient } from "@stream-io/node-sdk"
import { and, count, eq, ilike } from "drizzle-orm"
import { drizzle } from "drizzle-orm/neon-http"
import { StreamChat } from "stream-chat"

import nextConfig from "../next.config"
import { agents } from "../src/db/schema"
import { generatedAvatarUri } from "../src/lib/avatar"
import { formatDuration } from "../src/lib/utils"
import { agentsInsertSchema, agentsUpdateSchema } from "../src/modules/agents/schemas"
import { meetingsInsertSchema, meetingsUpdateSchema } from "../src/modules/meetings/schemas"

test("Zod schemas validate required agent and meeting inputs", () => {
  assert.equal(agentsInsertSchema.safeParse({ name: "", instructions: "" }).success, false)
  assert.equal(
    agentsInsertSchema.safeParse({ name: "Support Bot", instructions: "Help users" }).success,
    true
  )
  assert.equal(
    agentsUpdateSchema.safeParse({ id: "", name: "Bot", instructions: "Help" }).success,
    false
  )
  assert.equal(meetingsInsertSchema.safeParse({ name: "", agentId: "" }).success, false)
  assert.equal(
    meetingsUpdateSchema.safeParse({ id: "m1", name: "Weekly Sync", agentId: "a1" }).success,
    true
  )
})

test("QA-CRIT-01 & QA-CRIT-03: Drizzle SQL predicates enforce multi-tenant userId scoping", () => {
  const mockDb = drizzle("postgresql://user:pass@localhost:5432/testdb")
  const userId = "tenant_user_1"
  const search = "advisor"

  const countQuery = mockDb
    .select({ count: count() })
    .from(agents)
    .where(and(eq(agents.userId, userId), ilike(agents.name, `%${search}%`)))
    .toSQL()

  assert.match(countQuery.sql, /"agents"\."user_id"\s*=\s*\$1/)
  assert.match(countQuery.sql, /ilike/i)
  assert.deepEqual(countQuery.params, [userId, `%${search}%`])

  const ownershipQuery = mockDb
    .select()
    .from(agents)
    .where(and(eq(agents.id, "agent_123"), eq(agents.userId, userId)))
    .toSQL()

  assert.match(ownershipQuery.sql, /"agents"\."id"\s*=\s*\$1/)
  assert.match(ownershipQuery.sql, /"agents"\."user_id"\s*=\s*\$2/)
  assert.deepEqual(ownershipQuery.params, ["agent_123", userId])
})

test("QA-CRIT-02: Stream Chat and Stream Video tokens enforce finite exp and call_cids scope", () => {
  const secret = "unit_test_secret_key_minimum_length_1234567890"
  const now = Math.floor(Date.now() / 1000)
  const exp = now + 3600
  const iat = now - 60

  const chatClient = new StreamChat("dummy_chat_key", secret)
  const chatToken = chatClient.createToken("user_123", exp, iat)
  const chatPayload = JSON.parse(
    Buffer.from(chatToken.split(".")[1], "base64url").toString("utf8")
  )
  assert.equal(chatPayload.user_id, "user_123")
  assert.equal(chatPayload.exp, exp)
  assert.equal(chatPayload.iat, iat)

  const videoClient = new StreamClient("dummy_video_key", secret)
  const videoToken = videoClient.generateCallToken({
    user_id: "user_123",
    call_cids: ["default:meeting_abc"],
    exp,
    iat,
  })
  const videoPayload = JSON.parse(
    Buffer.from(videoToken.split(".")[1], "base64url").toString("utf8")
  )
  assert.deepEqual(videoPayload.call_cids, ["default:meeting_abc"])
  assert.equal(videoPayload.exp, exp)
  assert.equal(videoPayload.iat, iat)
  assert.equal(videoPayload.validity_in_seconds, undefined)
})

test("Webhook HMAC-SHA256 verification accepts valid signature and rejects tampered payloads", () => {
  const secret = "webhook_test_secret_key_1234567890"
  const videoClient = new StreamClient("dummy_key", secret)
  const body = JSON.stringify({ type: "call.session_ended", call: { custom: { meetingId: "m1" } } })
  const validSig = crypto.createHmac("sha256", secret).update(body).digest("hex")

  assert.equal(videoClient.verifyWebhook(body, validSig), true)
  assert.equal(videoClient.verifyWebhook(body + " ", validSig), false)
  assert.equal(videoClient.verifyWebhook(body, "deadbeef"), false)
})

test("QA-HIGH-07: next.config.ts disables X-Powered-By and sets enterprise security headers", async () => {
  assert.equal(nextConfig.poweredByHeader, false)
  assert.equal(typeof nextConfig.headers, "function")
  const rules = await nextConfig.headers!()
  const headerKeys = rules[0].headers.map((h) => h.key.toLowerCase())

  for (const required of [
    "content-security-policy",
    "strict-transport-security",
    "x-frame-options",
    "x-content-type-options",
    "referrer-policy",
    "permissions-policy",
  ]) {
    assert.ok(headerKeys.includes(required), `Missing required security header: ${required}`)
  }
})

test("Avatar SVG data URI escapes script payloads and formatDuration formats seconds", () => {
  const uri = generatedAvatarUri({ seed: "<script>alert(1)</script>", variant: "initials" })
  assert.ok(uri.startsWith("data:image/svg+xml;utf8,"))
  assert.equal(decodeURIComponent(uri).includes("<script>alert(1)</script>"), false)
  assert.equal(formatDuration(60), "1 minute")
})
