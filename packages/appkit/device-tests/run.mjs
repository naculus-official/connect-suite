#!/usr/bin/env node
/**
 * Drives the test app on a running emulator or simulator and prints a report.
 *
 *   node run.mjs android|ios <directory with the built apps>
 *
 * "pass" and "FAIL" compare with what docs/platform-capabilities.md promises.
 * "seen" records platform behavior that the packages do not control.
 * Synthetic values and published BIP-39 test phrases only.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { android, ios, sleep } from "./devices.mjs";

const [platform, out] = process.argv.slice(2);
const PORT = 8765;
const device = { android, ios }[platform]?.(out, PORT);
if (!device || !out) {
  console.error("usage: run.mjs android|ios <directory with the built apps>");
  process.exit(1);
}

const RECORD = { mnemonic: "synthetic-marker", version: 2 };
const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PAIRING = `wc:${"ab".repeat(32)}@2?relay-protocol=irn&symKey=${"cd".repeat(32)}`;
const WEB_HOST = "wallet.example.com";
const SESSION = { id: "synthetic", walletId: "test", namespaces: {} };

// ─── Talking to the apps ───────────────────────────────────────────────
const waiting = new Map();
const pending = new Map();
const events = [];
let nextId = 0;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const reply = (body = {}) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/next") {
    const app = url.searchParams.get("app");
    waiting.set(app, reply);
    res.on("close", () => {
      if (waiting.get(app) === reply) waiting.delete(app);
    });
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (url.pathname === "/event") events.push(body);
  if (url.pathname === "/result") {
    pending.get(body.id)?.(body);
    pending.delete(body.id);
  }
  reply();
}).listen(PORT);

async function until(what, read, timeout = 45_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function ask(name, args, { app = "app", timeout = 45_000 } = {}) {
  const reply = await until(
    `${app} to ask for work`,
    () => waiting.get(app),
    timeout,
  );
  waiting.delete(app);
  const id = ++nextId;
  const answer = new Promise((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(
      () => reject(new Error(`no answer to ${name}`)),
      timeout,
    ).unref();
  });
  reply({ id, name, args });
  return answer;
}

const opened = (app, since) =>
  until(`${app} to be opened by a link`, () =>
    events.slice(since).find((event) => event.app === app && event.url),
  );

// ─── Report ────────────────────────────────────────────────────────────
const rows = [];
const add = (result, name, detail) => {
  rows.push({ result, name, detail });
  console.log(`${result.padEnd(4)}  ${name}: ${detail}`);
};
const show = (answer) =>
  answer.ok
    ? JSON.stringify(answer.value)
    : `${answer.code ?? "no code"}: ${answer.message}`;
const expectThat = (name, answer, good) =>
  add(good ? "pass" : "FAIL", name, show(answer).slice(0, 220));
const seen = (name, detail) => add("seen", name, detail);

async function section(name, run) {
  console.log(`\n# ${name}`);
  try {
    await run();
  } catch (error) {
    add("FAIL", name, `did not finish: ${error.message.slice(0, 400)}`);
  }
}

/**
 * Device commands block this process, so the last request of a stopped app is
 * seen only afterwards. Without the pause a command would go to that app.
 */
async function forget(app) {
  await sleep(500);
  waiting.delete(app);
}
async function stop(app = "app") {
  device.kill(app);
  await forget(app);
}
async function restart(app = "app") {
  await stop(app);
  device.launch(app);
}
async function remove(app = "app") {
  device.uninstall(app);
  await forget(app);
}
async function fresh() {
  await remove();
  device.resetKeychain?.();
  device.install("app");
  device.launch("app");
}
const isRecord = (answer) =>
  answer.ok && answer.value?.mnemonic === RECORD.mnemonic;

// ─── Checks ────────────────────────────────────────────────────────────
console.log(device.name());
device.prepare();
device.install("wallet");

await section("Saved record", async () => {
  await fresh();
  const env = await ask("env");
  seen("JavaScript runtime", show(env));
  const none = await ask("loadRecord");
  expectThat(
    "nothing stored reads as null",
    none,
    none.ok && none.value === null,
  );
  const saved = await ask("saveRecord", { record: RECORD });
  expectThat("a record is saved", saved, saved.ok);
  const raw = await ask("rawRecord");
  add(
    raw.ok && raw.value && !atob(raw.value).includes(RECORD.mnemonic)
      ? "pass"
      : "FAIL",
    "the bytes in AsyncStorage are sealed",
    `${raw.value?.length ?? 0} characters`,
  );
  await restart();
  const loaded = await ask("loadRecord");
  expectThat("it opens after the app restarts", loaded, isRecord(loaded));
  await ask("saveSession", { session: SESSION });
  await restart();
  const session = await ask("loadSession");
  expectThat(
    "a session survives a restart",
    session,
    session.ok && session.value?.id === SESSION.id,
  );
});

if (device.screenLock) {
  await section("Screen lock", async () => {
    const { screenLock } = device;
    screenLock.set();
    try {
      const after = await ask("loadRecord");
      expectThat("the record opens after a PIN is set", after, isRecord(after));
      await screenLock.lock();
      if (!screenLock.isLocked()) throw new Error("the device did not lock");
      const locked = await ask("loadRecord", undefined, {
        timeout: 20_000,
      }).catch((error) => ({ ok: false, code: null, message: error.message }));
      add(
        locked.ok && locked.value === null ? "FAIL" : "seen",
        "load while locked (must never read as no wallet)",
        show(locked),
      );
      await screenLock.unlock();
      if (screenLock.isLocked()) throw new Error("the device did not unlock");
      await restart();
      const unlocked = await ask("loadRecord");
      expectThat("it opens after unlocking", unlocked, isRecord(unlocked));
      screenLock.change();
      const changed = await ask("loadRecord");
      expectThat("it opens after the PIN changes", changed, isRecord(changed));
    } finally {
      try {
        screenLock.clear("4321");
      } catch {
        screenLock.clear("1234");
      }
    }
    await restart();
    const cleared = await ask("loadRecord");
    expectThat("it opens after the PIN is removed", cleared, isRecord(cleared));
  });
}

await section("Reinstall", async () => {
  await remove();
  device.install("app");
  device.launch("app");
  const hasKey = await ask("hasKey");
  seen("the key is still there after a reinstall", show(hasKey));
  const record = await ask("loadRecord");
  expectThat(
    "the record is gone and reads as null",
    record,
    record.ok && record.value === null,
  );
  const saved = await ask("saveRecord", { record: RECORD });
  const again = await ask("loadRecord");
  expectThat(
    "a new record can be saved and opened",
    again,
    saved.ok && isRecord(again),
  );
});

const refusals = async (from) => {
  const loaded = await ask("loadRecord");
  expectThat(
    `${from}: the record does not open`,
    loaded,
    loaded.code === "decryption_failed",
  );
  const before = await ask("rawRecord");
  const created = await ask("importWallet", { mnemonic: PHRASE });
  expectThat(
    `${from}: creating a wallet over it is refused`,
    created,
    created.code === "stored_wallet_unreadable",
  );
  const after = await ask("rawRecord");
  add(
    before.value !== null && before.value === after.value ? "pass" : "FAIL",
    `${from}: the stored bytes are unchanged`,
    `${after.value?.length ?? 0} characters`,
  );
};

await section("Record copied to another phone", async () => {
  const { value } = await ask("rawRecord");
  await fresh();
  await ask("putRawRecord", { value });
  await refusals("copied");
});

if (device.backup) {
  await section("Android backup and restore", async () => {
    await fresh();
    await ask("saveRecord", { record: RECORD });
    await ask("saveSession", { session: SESSION });
    await sleep(2_000);
    device.backup.setUp();
    const log = device.backup.save("app");
    if (!/Success/.test(log)) throw new Error(`backup: ${log.slice(-200)}`);
    await remove();
    device.install("app");
    seen("restore", device.backup.restore("app").split("\n").pop());
    device.launch("app");
    const hasKey = await ask("hasKey");
    seen("the key came back from the backup", show(hasKey));
    await refusals("restored");
    device.backup.forget("app");
  });
}

await section("Embedded wallet", async () => {
  await fresh();
  const made = await ask(
    "importWallet",
    { mnemonic: PHRASE },
    { timeout: 120_000 },
  );
  expectThat("PocketWallet saves with keystoreWalletStorage", made, made.ok);
  if (!made.ok) return;
  await restart();
  const loaded = await ask("loadWallet", undefined, { timeout: 120_000 });
  expectThat(
    "it opens after a restart",
    loaded,
    loaded.ok && loaded.value === made.value,
  );
});

await section("Deep links", async () => {
  await fresh();
  const installed = await ask("installed");
  expectThat("an installed wallet is found", installed, installed.value === 1);
  let since = events.length;
  const link = await ask("deepLink", {
    target: "naculuswallet://wc",
    uri: PAIRING,
  });
  expectThat("deepLink opens the wallet by app scheme", link, link.ok);
  const { url } = await opened("wallet", since);
  add(
    new URL(url).searchParams.get("uri") === PAIRING ? "pass" : "FAIL",
    "the wallet receives the whole pairing URI",
    `${url.length} characters`,
  );
  since = events.length;
  await ask("openUrl", { url: "naculustest://return" }, { app: "wallet" });
  const back = await opened("app", since);
  add(
    back.how === "resumed" ? "pass" : "FAIL",
    "returning resumes the app",
    back.how,
  );

  if (device.approveWebLinks) {
    device.approveWebLinks("wallet", WEB_HOST);
    since = events.length;
    const web = await ask("deepLink", {
      target: `https://${WEB_HOST}/wc`,
      uri: PAIRING,
    });
    expectThat("deepLink opens the wallet by https link", web, web.ok);
    const link = await opened("wallet", since);
    add(
      new URL(link.url).searchParams.get("uri") === PAIRING ? "pass" : "FAIL",
      "the https link carries the whole pairing URI",
      `${link.url.length} characters`,
    );
    device.launch("app");
  }

  await ask("saveSession", { session: SESSION });
  device.launch("wallet");
  await stop();
  since = events.length;
  await ask("openUrl", { url: "naculustest://return" }, { app: "wallet" });
  const cold = await opened("app", since);
  add(
    cold.how === "launched" ? "pass" : "FAIL",
    "returning starts the app when the system had stopped it",
    cold.how,
  );
  const session = await ask("loadSession");
  expectThat(
    "its stored session is still there",
    session,
    session.value?.id === SESSION.id,
  );

  device.kill("wallet");
  device.uninstall("wallet");
  await sleep(1_000);
  const missing = await ask("installed");
  expectThat("a removed wallet is not found", missing, missing.value === 0);
  const refused = await ask("deepLink", {
    target: "naculuswallet://wc",
    uri: PAIRING,
  });
  expectThat(
    "deepLink without the wallet is wallet_unavailable",
    refused,
    refused.code === "wallet_unavailable",
  );
  add(
    JSON.stringify(refused).includes("cdcd") ? "FAIL" : "pass",
    "that error does not contain the pairing key",
    refused.message ?? "",
  );
});

// ─── Result ────────────────────────────────────────────────────────────
server.closeAllConnections();
server.close();
const failed = rows.filter((row) => row.result === "FAIL").length;
const cell = (text) =>
  String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
const report = [
  `## ${device.name()}`,
  "",
  "| Result | Check | Detail |",
  "|---|---|---|",
  ...rows.map((r) => `| ${r.result} | ${cell(r.name)} | ${cell(r.detail)} |`),
  "",
].join("\n");
mkdirSync("results", { recursive: true });
writeFileSync(`results/${platform}.md`, report);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
console.log(`\n${rows.length} results, ${failed} failed`);
process.exit(failed ? 1 : 0);
