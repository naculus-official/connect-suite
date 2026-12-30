/** What the driver needs from a device, for an Android emulator and an iOS simulator. */
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const IDS = {
  app: "com.naculus.devicetest",
  wallet: "com.naculus.devicetest.wallet",
};
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sh = (command, ...args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  }).trim();

export function android(out, port) {
  const adb = (...args) => sh("adb", ...args);
  const shell = (...args) => adb("shell", ...args);
  const PIN = "1234";
  const localTransport = () =>
    shell("bmgr", "list", "transports")
      .split("\n")
      .map((line) => line.replace("*", "").trim())
      .find((line) => /LocalTransport/.test(line));
  return {
    name: () =>
      `Android ${shell("getprop", "ro.build.version.release")} (API ${shell("getprop", "ro.build.version.sdk")}), ${shell("getprop", "ro.product.model")}`,
    prepare: () => adb("reverse", `tcp:${port}`, `tcp:${port}`),
    install: (app) => adb("install", "-r", join(out, `${app}.apk`)),
    uninstall: (app) => {
      try {
        adb("uninstall", IDS[app]);
      } catch {
        // Not installed.
      }
    },
    launch: (app) =>
      shell("am", "start", "-W", "-n", `${IDS[app]}/${IDS.app}.MainActivity`),
    kill: (app) => shell("am", "force-stop", IDS[app]),
    // Stands in for the assetlinks.json a real wallet serves from its domain.
    approveWebLinks: (app, host) =>
      shell("pm", "set-app-links", "--package", IDS[app], "2", host),
    screenLock: {
      set: () => shell("locksettings", "set-pin", PIN),
      change: () => shell("locksettings", "set-pin", "--old", PIN, "4321"),
      clear: (pin) => shell("locksettings", "clear", "--old", pin),
      lock: async () => {
        shell("input", "keyevent", "KEYCODE_SLEEP");
        await sleep(6_000);
      },
      isLocked: () => /deviceLocked=1/.test(shell("dumpsys", "trust")),
      unlock: async () => {
        shell("input", "keyevent", "KEYCODE_WAKEUP");
        await sleep(1_000);
        shell("wm", "dismiss-keyguard");
        await sleep(1_500);
        shell("input", "text", PIN);
        shell("input", "keyevent", "KEYCODE_ENTER");
        await sleep(3_000);
      },
    },
    backup: {
      setUp: () => {
        shell("bmgr", "enable", "true");
        const local = localTransport();
        if (!local) throw new Error("no local backup transport");
        shell("bmgr", "transport", local);
        shell(
          "settings",
          "put",
          "secure",
          "backup_local_transport_parameters",
          "is_encrypted=true",
        );
      },
      save: (app) => shell("bmgr", "backupnow", IDS[app]),
      restore: (app) => shell("bmgr", "restore", "1", IDS[app]),
      // Otherwise Android restores it into every later install.
      forget: (app) => {
        shell("bmgr", "wipe", localTransport(), IDS[app]);
        shell("bmgr", "enable", "false");
      },
    },
  };
}

export function ios(out) {
  const simctl = (...args) => sh("xcrun", "simctl", ...args);
  return {
    name: () => {
      const { devices } = JSON.parse(simctl("list", "devices", "booted", "-j"));
      const [runtime, [device]] = Object.entries(devices).find(
        ([, list]) => list.length > 0,
      );
      return `${runtime.split(".").pop()}, ${device.name} (simulator)`;
    },
    // Skips the "Open in ...?" question, which nobody is there to answer.
    prepare: () => {
      for (const [from, scheme, to] of [
        [IDS.app, "naculuswallet", IDS.wallet],
        [IDS.wallet, "naculustest", IDS.app],
      ]) {
        simctl(
          "spawn",
          "booted",
          "defaults",
          "write",
          "com.apple.launchservices.schemeapproval",
          `${from}-->${scheme}`,
          "-string",
          to,
        );
      }
    },
    install: (app) => simctl("install", "booted", join(out, `${app}.app`)),
    uninstall: (app) => simctl("uninstall", "booted", IDS[app]),
    launch: (app) => simctl("launch", "booted", IDS[app]),
    kill: (app) => {
      try {
        simctl("terminate", "booted", IDS[app]);
      } catch {
        // Not running.
      }
    },
    resetKeychain: () => simctl("keychain", "booted", "reset"),
  };
}
