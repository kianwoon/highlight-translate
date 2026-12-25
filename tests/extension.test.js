/**
 * Regression tests: load the real extension in Chromium and drive it with a
 * real mouse. Only the service worker is stubbed (no network, fixed replies).
 *
 *   npm install && npx playwright install chromium && npm test
 */
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { chromium } = require("playwright");

const ROOT = path.join(__dirname, "..");
const VIEWPORT = { width: 1000, height: 700 };
const REPLY_DELAY_MS = 900;
const SENTENCE = "This is a considerably longer result sentence that wraps over several lines. ";

const PAGE = `<!doctype html><body style="margin:40px;font:16px/1.6 sans-serif;width:900px">
<p id="first">The quick brown fox jumps over the lazy dog and keeps running through the long green field until night.</p>
<p id="second">Second paragraph with other words that can be highlighted as well for this test, long enough to drag.</p>
<textarea id="field" rows="3" cols="60">replaceable words here</textarea>
<div id="editor" contenteditable="true">editable words here</div>
<div style="height:1500px"></div></body>`;

const STUB_WORKER = `
const replies = {
  translate: { success: true, translatedText: ${JSON.stringify(SENTENCE.repeat(5))} },
  improve: { success: false, error: "NO_API_KEY" },
  reply: { success: true, translatedText: "first line\\nsecond line" },
  summarize: { success: true, translatedText: "\\u2022 one\\n\\u2022 two\\n\\u2022 three" },
  social: { success: true, translatedText: ${JSON.stringify(SENTENCE.repeat(120))} },
};
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "open_options") { chrome.runtime.openOptionsPage(); return; }
  setTimeout(() => sendResponse(replies[message.action]), ${REPLY_DELAY_MS});
  return true;
});`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let tmp, server, url, context, extensionId;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unilingo-test-"));
  const ext = path.join(tmp, "ext");
  fs.mkdirSync(ext);
  for (const name of ["manifest.json", "content.js", "content-main.js", "content.css", "options.html", "options.js", "icons"]) {
    fs.cpSync(path.join(ROOT, name), path.join(ext, name), { recursive: true });
  }
  fs.writeFileSync(path.join(ext, "background.js"), STUB_WORKER);

  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}/`;

  context = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
    channel: "chromium",
    headless: true,
    viewport: VIEWPORT,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker"));
  extensionId = new URL(worker.url()).host;
});

after(async () => {
  if (context) await context.close();
  if (server) server.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// Opens the page and records every distinct toolbar/popup box that is painted.
async function openPage(t) {
  const page = await context.newPage();
  t.after(() => page.close());
  page.logs = [];
  page.on("console", (m) => page.logs.push(m.text()));
  await page.goto(url);
  await sleep(500);
  await page.evaluate(() => {
    window.seen = { toolbar: [], popup: [] };
    const selectors = { toolbar: "#ht-toolbar", popup: ".ht-translate-popup" };
    (function sample() {
      for (const key in selectors) {
        const el = document.querySelector(selectors[key]);
        // offset* ignores the popup's 4px fade-in transform.
        const box = el && el.offsetWidth ? [el.offsetLeft, el.offsetTop].join() : null;
        const list = window.seen[key];
        if (list[list.length - 1] !== box && (box || list.length)) list.push(box);
      }
      requestAnimationFrame(sample);
    })();
  });
  return page;
}

const seen = (page) => page.evaluate(() => window.seen);

async function dragOver(page, selector, { startX = 2, distance = 300, release = true } = {}) {
  const box = await page.locator(selector).boundingBox();
  const y = box.y + 12;
  await page.mouse.move(box.x + startX, y);
  await page.mouse.down();
  await page.mouse.move(box.x + startX + distance, y, { steps: 8 });
  if (release) await page.mouse.up();
  return { x: box.x + startX + distance, y };
}

async function pressIcon(page, name) {
  const icon = page.locator(`#ht-toolbar .ht-${name}-icon`);
  await icon.waitFor({ state: "visible", timeout: 3000 });
  const box = await icon.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

const waitForResult = (page) =>
  page.waitForFunction(() => document.querySelector(".ht-result")?.textContent, null, { timeout: 5000 });

describe("extension in Chromium", { concurrency: false }, () => {
  test("toolbar stays put while the mouse is still", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await sleep(2800);
    assert.equal((await seen(page)).toolbar.length, 1);
  });

  test("toolbar does not follow the mouse after a highlight", async (t) => {
    const page = await openPage(t);
    const end = await dragOver(page, "#first");
    for (let i = 1; i <= 28; i++) {
      await page.mouse.move(end.x + i * 8, end.y + i * 8);
      await sleep(100);
    }
    assert.equal((await seen(page)).toolbar.length, 1);
  });

  test("toolbar waits for the drag to finish, then appears", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first", { release: false });
    await sleep(1200);
    assert.deepEqual((await seen(page)).toolbar, []);
    await page.mouse.up();
    await page.locator("#ht-toolbar").waitFor({ state: "visible", timeout: 2000 });
  });

  test("toolbar moves to a second highlight", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await page.locator("#ht-toolbar").waitFor({ state: "visible" });
    // Start clear of the toolbar, which sits just below the first highlight.
    await dragOver(page, "#second", { distance: 200 });
    await sleep(900);
    const boxes = new Set((await seen(page)).toolbar.filter(Boolean));
    assert.equal(boxes.size, 2);
  });

  test("popup keeps its place when the result arrives", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "translate");
    await waitForResult(page);
    await sleep(300);
    const { toolbar, popup } = await seen(page);
    assert.equal(popup.length, 1, `popup moved: ${popup.join(" -> ")}`);
    assert.deepEqual(toolbar.slice(1), [null], "toolbar must not return while the popup is open");
  });

  test("popup keeps its place near the right edge", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first", { startX: 300, distance: 430 });
    await pressIcon(page, "translate");
    await waitForResult(page);
    await sleep(300);
    const { popup } = await seen(page);
    assert.equal(popup.length, 1, `popup moved: ${popup.join(" -> ")}`);
  });

  for (const y of [380, 600]) {
    test(`popup keeps its place: result taller than loading, highlight at y=${y}`, async (t) => {
      const page = await openPage(t);
      await page.evaluate((top) => {
        document.querySelector("#first").style.cssText = `position:fixed;left:40px;top:${top}px;margin:0`;
      }, y);
      await dragOver(page, "#first");
      await pressIcon(page, "social");
      await page.locator(".ht-loading").waitFor({ state: "visible" });
      await sleep(250); // let the fade-in finish
      const loading = await page.locator(".ht-translate-popup").boundingBox();
      await waitForResult(page);
      const result = await page.locator(".ht-translate-popup").boundingBox();
      const near = (a, b) => Math.abs(a - b) < 1.5;
      assert.ok(
        near(loading.y, result.y) || near(loading.y + loading.height, result.y + result.height),
        `jumped: ${JSON.stringify({ loading, result })}`
      );
      assert.ok(result.y >= 0 && result.y + result.height <= VIEWPORT.height);
    });
  }

  test("toolbar works again after the page closes the dialog holding the popup", async (t) => {
    const page = await openPage(t);
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.innerHTML = '<p id="inside">Text inside a modal dialog that can be highlighted too.</p>';
      document.body.append(dialog);
      dialog.showModal();
    });
    await dragOver(page, "#inside", { distance: 200 });
    await pressIcon(page, "reply");
    await waitForResult(page);
    await page.evaluate(() => document.querySelector("dialog").close());
    await dragOver(page, "#first");
    await page.locator("#ht-toolbar").waitFor({ state: "visible", timeout: 2000 });
  });

  test("Replace applies a change that only affects spacing", async (t) => {
    const page = await openPage(t);
    await page.locator("#editor").evaluate((el, text) => { el.textContent = text.replaceAll(" ", ""); }, SENTENCE.repeat(5));
    await page.locator("#editor").dblclick({ position: { x: 20, y: 12 } });
    await pressIcon(page, "translate");
    await waitForResult(page);
    await page.locator(".ht-replace-btn").click();
    await page.locator(".ht-translate-popup").waitFor({ state: "detached", timeout: 2000 });
    assert.ok((await page.locator("#editor").innerText()).includes(SENTENCE.trim()));
  });

  test("highlighting elsewhere does not disturb an open popup", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "reply");
    await waitForResult(page);
    await page.evaluate(() => scrollTo(0, 0));
    const box = await page.locator("#editor").boundingBox();
    await page.mouse.move(box.x + 1, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 10, { steps: 5 });
    await page.mouse.up();
    await sleep(1200);
    const { toolbar, popup } = await seen(page);
    assert.equal(popup.length, 1);
    assert.deepEqual(toolbar.slice(1), [null]);
  });

  test("Escape while loading keeps the popup closed", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "translate");
    await page.locator(".ht-loading").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await sleep(REPLY_DELAY_MS + 500);
    assert.equal(await page.locator(".ht-translate-popup").count(), 0);
  });

  test("summary bullets are shown on separate lines", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "summary");
    await waitForResult(page);
    const lines = (await page.locator(".ht-result").innerText()).split("\n");
    assert.equal(lines.length, 3);
  });

  test("a long result stays on screen and can be scrolled to the end", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "social");
    await waitForResult(page);
    const popup = await page.locator(".ht-translate-popup").boundingBox();
    assert.ok(popup.y >= 0 && popup.y + popup.height <= VIEWPORT.height, JSON.stringify(popup));
    const result = page.locator(".ht-result");
    await result.hover();
    await page.mouse.wheel(0, 100000);
    await sleep(300);
    assert.ok(await result.evaluate((el) => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
  });

  test("Open settings opens the options page", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await pressIcon(page, "humanize");
    await waitForResult(page);
    const [opened] = await Promise.all([
      context.waitForEvent("page", { timeout: 4000 }),
      page.locator(".ht-settings-btn").click(),
    ]);
    await opened.waitForLoadState();
    assert.equal(opened.url(), `chrome-extension://${extensionId}/options.html`);
    await opened.close();
  });

  for (const id of ["field", "editor"]) {
    test(`Replace updates the text in #${id} and closes the popup`, async (t) => {
      const page = await openPage(t);
      const target = page.locator(`#${id}`);
      await target.dblclick({ position: { x: 20, y: 12 } });
      await pressIcon(page, "translate");
      await waitForResult(page);
      await page.locator(".ht-replace-btn").click();
      await page.locator(".ht-translate-popup").waitFor({ state: "detached", timeout: 2000 });
      const value = await target.evaluate((el) => el.value ?? el.textContent);
      assert.ok(value.includes(SENTENCE.trim()));
    });
  }

  test("a failed Replace keeps the result on screen", async (t) => {
    const page = await openPage(t);
    await page.locator("#field").dblclick({ position: { x: 20, y: 12 } });
    await pressIcon(page, "translate");
    await waitForResult(page);
    await page.evaluate(() => document.querySelector("#field").remove());
    await page.locator(".ht-replace-btn").click();
    await sleep(500);
    assert.ok(await page.locator(".ht-result").innerText());
    assert.ok(await page.locator(".ht-replace-btn").isDisabled());
  });

  test("highlighted text is not written to the console", async (t) => {
    const page = await openPage(t);
    await dragOver(page, "#first");
    await sleep(1500);
    assert.deepEqual(page.logs.filter((line) => line.includes("quick brown")), []);
  });

  test("switching provider clears the previous model", async (t) => {
    const page = await context.newPage();
    t.after(() => page.close());
    const options = `chrome-extension://${extensionId}/options.html`;
    await page.goto(options);
    await page.evaluate(() => chrome.storage.local.set({ provider: "gemini", apiKey: "test", model: "old-model" }));
    await page.reload();
    await page.locator("#provider").selectOption("openai");
    await page.locator("#provider").selectOption("gemini");
    assert.equal(await page.locator("#model").inputValue(), "old-model", "switching back restores the saved model");
    await page.locator("#provider").selectOption("openai");
    await page.locator("#saveBtn").click();
    await page.getByText("Saved!").waitFor();
    assert.equal(await page.evaluate(async () => (await chrome.storage.local.get("model")).model), "");
  });

  test("a Coding Plan endpoint is saved exactly as entered", async (t) => {
    const page = await context.newPage();
    t.after(() => page.close());
    await page.goto(`chrome-extension://${extensionId}/options.html`);
    // The permission prompt is browser UI, so grant it and record the origin.
    await page.evaluate(() => {
      chrome.permissions.request = (request, done) => { window.requested = request.origins; done(true); };
    });
    await page.locator("#provider").selectOption("codingplan");
    await page.locator("#apiKey").fill("test");
    await page.locator("#model").fill("some-model");
    await page.locator("#customEndpoint").fill("https://plan.example/api/v1/chat/completions");
    await page.locator("#saveBtn").click();
    await page.getByText("Saved!").waitFor();
    const saved = await page.evaluate(async () => (await chrome.storage.local.get("customEndpoint")).customEndpoint);
    assert.equal(saved, "https://plan.example/api/v1/chat/completions");
    assert.deepEqual(await page.evaluate(() => window.requested), ["https://plan.example/*"]);
  });
});

test("translate direction: only Chinese goes to English", () => {
  const listener = { addListener() {} };
  const sandbox = vm.createContext({
    console,
    chrome: { runtime: { onMessage: listener }, storage: { local: { get: async () => ({}) } } },
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), sandbox);
  const isChinese = (text) => vm.runInContext(`isChineseText(${JSON.stringify(text)})`, sandbox);
  assert.equal(isChinese("你好，世界"), true);
  assert.equal(isChinese("我们昨天在那家叫做さくら的餐厅吃了一顿非常美味的晚饭，大家都觉得很满意"), true);
  assert.equal(isChinese("今日は天気がいいですね"), false);
  assert.equal(isChinese("東京都知事選挙の結果"), false);
  assert.equal(isChinese("大韓民國의 역사"), false);
  assert.equal(isChinese("Hello world"), false);
});
