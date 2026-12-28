// Runs inside the consumer project of each lane, once per Zod major version.
// The packages neither use nor export Zod schemas. This is what an application
// does: describe SDK values with its own schemas, and use both in one process.
import assert from "node:assert/strict";
import { type BatchCall, isEvmAddress, parseCaip10, type UniversalWalletSession } from "@naculus/connect-core";
import { http, createPublicClient } from "viem";
import { z } from "zod";

type Hex = `0x${string}`;
const hex = z.custom<Hex>((v) => typeof v === "string" && /^0x[0-9a-f]*$/i.test(v));
const address = z.custom<Hex>((v) => typeof v === "string" && isEvmAddress(v));

const batchCall: z.ZodType<BatchCall> = z.object({
  to: address.optional(),
  value: z.string().optional(),
  data: hex.optional(),
});
const account = z.string().refine((v) => parseCaip10(v) !== null);
const sessionAccounts: z.ZodType<UniversalWalletSession["namespaces"]["eip155"]["accounts"]> = z.array(account).min(1);

const to = `0x${"a1".repeat(20)}`;
assert.deepEqual(batchCall.parse({ to, value: "0x0", data: "0x" }), { to, value: "0x0", data: "0x" });
assert.equal(batchCall.safeParse({}).success, true);
assert.deepEqual(sessionAccounts.parse([`eip155:1:${to}`]), [`eip155:1:${to}`]);

for (const bad of [null, "0x", { to: "0x1234" }, { to, value: 1 }, { to, data: "abc" }]) {
  assert.equal(batchCall.safeParse(bad).success, false, `accepted ${JSON.stringify(bad)}`);
}
for (const bad of [[], [to], ["eip155:1"], [1], undefined]) {
  assert.equal(sessionAccounts.safeParse(bad).success, false, `accepted ${JSON.stringify(bad)}`);
}
// viem's types reach Zod through abitype, the only path from here to it.
assert.equal(typeof createPublicClient({ transport: http("http://127.0.0.1:1") }).request, "function");
