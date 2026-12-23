import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { closes, launch, quit, start, started } from "./launch.js";

const today = (page: import("@playwright/test").Page) => page.getByRole("heading", { name: "Today", exact: true, level: 1 });

// A new workspace asks about importing, then about a phone, then opens on a page that shows someone around.
async function startFresh(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Start fresh" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Getting started");
}

// Answers like Tailscale's command, signed in, with a phone on the account. It asks for permission the first time.
function standInTailscale(dir: string): string {
  const path = join(dir, "tailscale");
  writeFileSync(
    path,
    `#!/bin/sh
cd "${dir}"
case "$*" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"garden.example.ts.net.","UserID":1},"Peer":{"a":{"OS":"iOS","UserID":1}}}' ;;
  "serve status --json") cat serve.json 2>/dev/null || echo '{}' ;;
  *" off") rm serve.json ;;
  *) if [ -f asked ]; then
       for target; do :; done
       echo '{"TCP":{"443":{"HTTPS":true}},"Web":{"garden.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:'"$target"'"}}}}}' > serve.json
     else
       touch asked
       echo "To enable, visit: https://login.tailscale.com/f/serve?node=test"
       exec sleep 60
     fi ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

// A failing test keeps what each app it started printed, which includes the app's log, next to its other results. In CI
// it's in the job's log too.
test.afterEach(({}, testInfo) => {
  const outputs = started.splice(0);
  if (testInfo.status === testInfo.expectedStatus) return;
  outputs.forEach((output, index) => {
    writeFileSync(testInfo.outputPath(`app-${index + 1}-output.txt`), output());
    if (process.env.CI) console.log(`App ${index + 1} printed:\n${output()}`);
  });
});

test("opens without signing in, keeps a page across a restart, and backs up and restores", async () => {
  const userData = mkdtempSync(join(tmpdir(), "homebase-app-"));

  let running = await launch(userData);
  let { page } = running;
  // A new workspace offers an import first.
  await startFresh(page);

  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("Garden plans");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body")).toBeFocused();
  await page.keyboard.type("Plant the beans in April.");

  // Only one copy runs: a second launch hands over to the first and leaves.
  const second = start(userData);
  expect(await closes(second, "The second copy")).toBe(0);
  expect(running.child.exitCode).toBeNull();

  // Quitting straight after typing still keeps what was typed.
  expect(await quit(running)).toBe(0);

  running = await launch(userData);
  ({ page } = running);
  await expect(today(page)).toBeVisible();
  await page.locator(".tree-title", { hasText: "Garden plans" }).click();
  await expect(page.locator(".editor-body")).toContainText("Plant the beans in April.");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const backups = page.getByRole("region", { name: "Backups" });
  await backups.getByRole("button", { name: "Back up now" }).click();
  await expect(backups.getByRole("list", { name: "Backups" }).locator("li")).toHaveCount(1);

  // A page made after the backup is gone once it's restored.
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("After the backup");
  await page.keyboard.press("Enter");
  await expect(page.locator(".tree-title", { hasText: "After the backup" })).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await backups.getByRole("button", { name: "Restore…" }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore" }).click();
  await expect(page.locator(".tree-title", { hasText: "Garden plans" })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".tree-title", { hasText: "After the backup" })).toHaveCount(0);

  expect(await quit(running)).toBe(0);
});

test("shares with other devices behind a password, and follows a new port", async () => {
  const userData = mkdtempSync(join(tmpdir(), "homebase-app-"));
  const running = await launch(userData);
  const { page } = running;
  await startFresh(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const devices = page.getByRole("region", { name: "Other devices" });
  await expect(devices).toContainText("Off. Homebase only answers this computer.");

  await devices.getByLabel("Password for other devices").fill("a long enough password");
  await devices.getByLabel("Type it again").fill("a long enough password");
  await devices.getByRole("button", { name: "Set password and turn on" }).click();
  await expect(devices).toContainText("On. Open one of these");
  const before = new URL(page.url()).port;

  // Another device, here a plain request from outside the window, needs the password.
  const outside = await fetch(`http://127.0.0.1:${before}/hb/api/pages`);
  expect(outside.status).toBe(401);

  await devices.getByRole("button", { name: "Change port" }).click();
  const wanted = String(Number(before) + 7);
  await devices.getByLabel("Port, from 1024 to 65535").fill(wanted);
  await devices.getByRole("button", { name: "Use this port" }).click();
  await expect.poll(() => new URL(page.url()).port, { timeout: 20_000 }).toBe(wanted);
  // Still signed in without a password, on the same page.
  await expect(page.getByRole("region", { name: "Other devices" })).toContainText(`Port ${wanted}.`);

  await page.getByRole("region", { name: "Other devices" }).getByRole("button", { name: "Turn off" }).click();
  await expect(page.getByRole("region", { name: "Other devices" })).toContainText("Off. Homebase only answers this computer.");
  expect(await quit(running)).toBe(0);
});

test("contacts nothing outside this computer when it opens", async () => {
  const userData = mkdtempSync(join(tmpdir(), "homebase-app-"));
  const log = join(userData, "network.json");
  // Chromium's own record of every request, including ones it makes without the page asking.
  const running = await launch(userData, [`--log-net-log=${log}`]);
  await startFresh(running.page);
  // What Chromium does by itself starts a moment after the window opens.
  await running.page.waitForTimeout(3000);
  expect(await quit(running)).toBe(0);

  const hosts = [...readFileSync(log, "utf8").matchAll(/"url":"(?:https?|wss?):\/\/([^/:"]+)/g)].map((match) => match[1]);
  expect(hosts).toContain("127.0.0.1");
  expect([...new Set(hosts)]).toEqual(["127.0.0.1"]);
});

test("sets up a phone while setting up a new workspace, then an address from anywhere", async () => {
  test.skip(process.platform === "win32", "The stand-in for Tailscale is a shell script");
  const userData = mkdtempSync(join(tmpdir(), "homebase-app-"));
  const running = await launch(userData, [], standInTailscale(userData));
  const { page } = running;
  await page.getByRole("button", { name: "Start fresh" }).click();
  await page.getByLabel("Password for other devices").fill("a long enough password");
  await page.getByLabel("Type it again").fill("a long enough password");
  await page.getByRole("button", { name: "Set password and turn on" }).click();
  await expect(page.getByRole("heading", { name: "Scan this with your phone" })).toBeVisible();

  const away = page.getByRole("region", { name: "Away from home" });
  await away.getByRole("button", { name: "Set up away from home…" }).click();
  await expect(away.getByText("Get Tailscale on this computer Done")).toBeVisible();
  await expect(away.getByText("Get Tailscale on your phone Done")).toBeVisible();
  await away.getByRole("button", { name: "Turn on" }).click();
  await expect(away.getByRole("link", { name: "Allow it on Tailscale's site" })).toHaveAttribute("href", "https://login.tailscale.com/f/serve?node=test");
  await away.getByRole("button", { name: "Turn on" }).click();
  await expect(away.getByRole("img", { name: "QR code for https://garden.example.ts.net" })).toBeVisible();

  await page.getByRole("button", { name: "Open Homebase" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Getting started");
  await expect(page.locator(".editor-body")).toContainText("Use Homebase on your phone");

  // Off on the Wi-Fi, the Tailscale address still works, and Settings says so.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const devices = page.getByRole("region", { name: "Other devices" });
  await devices.getByRole("button", { name: "Turn off", exact: true }).click();
  await expect(devices).toContainText("Off for this Wi-Fi. Devices on your Tailscale account can still use the address below.");
  await devices.getByRole("button", { name: "Turn off away from home" }).click();
  await expect(devices).toContainText("Off. Homebase only answers this computer.");
  expect(await quit(running)).toBe(0);
});
