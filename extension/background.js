const DEFAULT_CONFIG = {
  serverUrl: "ws://localhost:8765/ws",
  token: "",
  vaultSyncUrl: "http://localhost:8080/api/terabox/sync-cookie",
  preferredGoogleAccount: "alpanasantosh0@gmail.com",
  savedUsername: "",
  savedPassword: "",
  autoSelectGoogleOnAgentTasks: true,
  alwaysAutoSelectGoogle: false,
  enabled: true,
};

let ws = null;
let reconnectTimer = null;
let reconnectDelayMs = 500;
const agentTabIds = new Set();

const SPEED_RECOMMENDATIONS = [
  "Use run_plan with concurrency (e.g. concurrency: 8) to process 100+ URLs with low RAM by opening, extracting, and closing tabs in a sliding window.",
  "Use fetch_batch for 100+ parallel cookie-authenticated requests with zero renderer RAM.",
  "Pass blockMedia: true on open_tab (or set_media_block) to block images/video/fonts for 3-5x faster loads and minimal RAM.",
  "Use reuse_tab (chrome.tabs.update) instead of opening/closing new tabs to avoid renderer startup overhead.",
  "Pass lean: true on get_content to skip links/inputs extraction when only text is needed.",
  "Use ai_prompt + ai_read_response on AI web tabs to copy only the latest response and code blocks with minimal token usage.",
];

async function getConfig() {
  const stored = await chrome.storage.local.get(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG, ...stored };
}

async function setStatus(status, detail = "") {
  await chrome.storage.local.set({
    connectionStatus: status,
    connectionDetail: detail,
    lastStatusAt: new Date().toISOString(),
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await connectWebSocket();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(Math.floor(reconnectDelayMs * 1.5), 5000);
}

async function connectWebSocket() {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.serverUrl || !cfg.token) {
    await setStatus("disconnected", cfg.token ? "Disabled" : "Missing auth token");
    return;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const sep = cfg.serverUrl.includes("?") ? "&" : "?";
    const fullUrl = `${cfg.serverUrl}${sep}token=${encodeURIComponent(cfg.token)}`;
    await setStatus("connecting", cfg.serverUrl);
    ws = new WebSocket(fullUrl);

    ws.onopen = async () => {
      reconnectDelayMs = 500;
      await setStatus("connected", cfg.serverUrl);
      ws.send(
        JSON.stringify({
          type: "hello",
          payload: {
            extensionName: "AgentBridge - AI Browser Control",
            extensionVersion: chrome.runtime.getManifest().version,
            maxConcurrentTabs: "unlimited",
            preferredGoogleAccount: cfg.preferredGoogleAccount,
            recommendations: SPEED_RECOMMENDATIONS,
          },
        })
      );
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "pong") return;
      if (!msg.id || !msg.action) return;

      try {
        const result = await handleCommand(msg.action, msg.params || {});
        ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            id: msg.id,
            ok: false,
            error: err?.message || String(err),
          })
        );
      }
    };

    ws.onclose = async (ev) => {
      ws = null;
      await setStatus("disconnected", ev.reason || `Code ${ev.code}`);
      scheduleReconnect();
    };

    ws.onerror = async () => {
      await setStatus("error", "WebSocket error");
    };
  } catch (err) {
    await setStatus("error", err?.message || String(err));
    scheduleReconnect();
  }
}

function waitForTabLoad(tabId, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let done = false;
    let pollTimer = null;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        const tab = await chrome.tabs.get(tabId);
        resolve(tab);
      } catch {
        resolve({ id: tabId });
      }
    };

    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        finish();
      }
    };

    pollTimer = setInterval(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && tab.status === "complete") {
          finish();
        }
      } catch {
        finish();
      }
    }, 150);

    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function execInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });
  if (!results || !results.length) return null;
  return results[0].result;
}

async function handleCommand(action, params) {
  const cfg = await getConfig();

  switch (action) {
    case "open_tab": {
      const { url, active = false, waitForLoad = true } = params;
      if (!url) throw new Error("Missing 'url'");
      const tab = await chrome.tabs.create({ url, active });
      agentTabIds.add(tab.id);
      if (waitForLoad) {
        const loaded = await waitForTabLoad(tab.id, params.timeoutMs || 5000);
        return {
          tabId: loaded.id,
          url: loaded.url || url,
          title: loaded.title || "",
          status: loaded.status || "loading",
        };
      }
      return { tabId: tab.id, url: tab.url || url, title: tab.title || "" };
    }

    case "close_tab": {
      const { tabId } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      agentTabIds.delete(tabId);
      await chrome.tabs.remove(tabId);
      return { closed: true, tabId };
    }

    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({
        tabId: t.id,
        url: t.url,
        title: t.title,
        active: t.active,
        isAgentTab: agentTabIds.has(t.id),
      }));
    }

    case "get_content": {
      const { tabId, selector = "body", maxLength = 15000, lean = false } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await execInTab(
        tabId,
        (sel, maxLen, isLean) => {
          const root = document.querySelector(sel) || document.body;
          if (!root) return { text: "", url: location.href, title: document.title };
          const text = (root.innerText || root.textContent || "").trim().slice(0, maxLen);
          if (isLean) {
            return { url: location.href, title: document.title, text };
          }
          const links = Array.from(document.querySelectorAll("a[href]"))
            .slice(0, 40)
            .map((a) => ({
              text: (a.innerText || "").trim().slice(0, 80),
              href: a.href,
            }));
          const inputs = Array.from(
            document.querySelectorAll("input, textarea, select, button")
          )
            .slice(0, 40)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              type: el.type || null,
              name: el.name || null,
              id: el.id || null,
              placeholder: el.placeholder || null,
              text: (el.innerText || el.value || "").trim().slice(0, 60),
            }));
          return {
            url: location.href,
            title: document.title,
            text,
            links,
            inputs,
          };
        },
        [selector, maxLength, lean]
      );
    }

    case "click": {
      const { tabId, selector, textMatch, exactText } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await execInTab(
        tabId,
        (sel, txt, exact) => {
          let el = null;
          if (sel) {
            el = document.querySelector(sel);
          } else if (exact) {
            const target = exact.trim().toLowerCase();
            const candidates = Array.from(
              document.querySelectorAll("button, a, [role='button'], input[type='submit'], div, span")
            );
            el = candidates.find(
              (c) => (c.innerText || c.value || "").trim().toLowerCase() === target
            );
          } else if (txt) {
            const lower = txt.toLowerCase();
            const candidates = Array.from(
              document.querySelectorAll("button, a, [role='button'], input[type='submit'], div, span")
            );
            el = candidates.find((c) =>
              (c.innerText || c.value || "").toLowerCase().includes(lower)
            );
          }
          if (!el) return { clicked: false, error: "Element not found" };
          el.scrollIntoView({ block: "center" });
          el.click();
          return {
            clicked: true,
            tag: el.tagName.toLowerCase(),
            text: (el.innerText || el.value || "").trim().slice(0, 80),
          };
        },
        [selector || null, textMatch || null, exactText || null]
      );
    }

    case "type": {
      const { tabId, selector, text, clear = true, submit = false } = params;
      if (!tabId || !selector) throw new Error("Missing 'tabId' or 'selector'");
      return await execInTab(
        tabId,
        (sel, val, shouldClear, shouldSubmit) => {
          const el = document.querySelector(sel);
          if (!el) return { typed: false, error: "Input element not found" };
          el.focus();
          if (shouldClear) {
            el.value = "";
          }
          const proto = Object.getPrototypeOf(el);
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) {
            setter.call(el, shouldClear ? val : el.value + val);
          } else {
            el.value = shouldClear ? val : el.value + val;
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          if (shouldSubmit && el.form) {
            el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
          }
          return { typed: true, valueLength: el.value.length };
        },
        [selector, String(text ?? ""), clear, submit]
      );
    }

    case "eval_js": {
      const { tabId, code } = params;
      if (!tabId || !code) throw new Error("Missing 'tabId' or 'code'");
      return await execInTab(
        tabId,
        (jsCode) => {
          const fn = new Function(jsCode);
          return fn();
        },
        [code]
      );
    }

    case "google_login": {
      const { tabId, email = cfg.preferredGoogleAccount } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await tryGoogleLoginOnTab(tabId, email);
    }

    case "fetch_silent": {
      const { url, method = "GET", headers = {}, body } = params;
      if (!url) throw new Error("Missing 'url'");
      const resp = await fetch(url, {
        method,
        headers,
        body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
        credentials: "include",
      });
      const text = await resp.text();
      return {
        status: resp.status,
        ok: resp.ok,
        url: resp.url,
        body: text.slice(0, 20000),
      };
    }

    case "extract_site_code": {
      const { tabId, maxHtmlLength = 30000, maxCssLength = 20000 } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await execInTab(
        tabId,
        (maxHtml, maxCss) => {
          const styles = Array.from(document.querySelectorAll("style"))
            .map((s) => s.textContent || "")
            .join("\n/* --- */\n")
            .slice(0, maxCss);
          const stylesheets = Array.from(
            document.querySelectorAll('link[rel="stylesheet"][href]')
          ).map((l) => l.href);
          const scripts = Array.from(document.querySelectorAll("script[src]")).map(
            (s) => s.src
          );
          const bodyStyle = getComputedStyle(document.body || document.documentElement);
          return {
            url: location.href,
            title: document.title,
            theme: {
              fontFamily: bodyStyle.fontFamily,
              backgroundColor: bodyStyle.backgroundColor,
              color: bodyStyle.color,
            },
            stylesheets: stylesheets.slice(0, 30),
            scripts: scripts.slice(0, 30),
            inlineCss: styles,
            html: (document.documentElement.outerHTML || "").slice(0, maxHtml),
          };
        },
        [maxHtmlLength, maxCssLength]
      );
    }

    case "fill_credentials": {
      const {
        tabId,
        username = cfg.savedUsername,
        email = cfg.preferredGoogleAccount,
        password = cfg.savedPassword,
      } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await execInTab(
        tabId,
        (user, mail, pass) => {
          const setVal = (el, val) => {
            if (!el || !val) return false;
            el.focus();
            const proto = Object.getPrototypeOf(el);
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          };
          const emailInput = document.querySelector(
            'input[type="email"], input[name*="email" i], input[id*="email" i]'
          );
          const userInput = document.querySelector(
            'input[name*="user" i], input[id*="user" i], input[autocomplete="username"]'
          );
          const passInput = document.querySelector('input[type="password"]');
          return {
            filledEmail: setVal(emailInput, mail),
            filledUsername: setVal(userInput, user),
            filledPassword: Boolean(pass && setVal(passInput, pass)),
          };
        },
        [username, email, password]
      );
    }

    case "ai_prompt": {
      const { tabId, prompt, chatTitle, modelName } = params;
      if (!tabId || !prompt) throw new Error("Missing 'tabId' or 'prompt'");
      return await execInTab(
        tabId,
        (text, title, model) => {
          if (model) {
            const btns = Array.from(document.querySelectorAll("button, [role='button']"));
            const modelBtn = btns.find((b) =>
              (b.innerText || "").toLowerCase().includes(model.toLowerCase())
            );
            if (modelBtn) modelBtn.click();
          }
          const input =
            document.querySelector("textarea") ||
            document.querySelector('[contenteditable="true"]');
          if (!input) return { sent: false, error: "Chat input not found" };
          input.focus();
          if (input.tagName === "TEXTAREA") {
            const setter = Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              "value"
            )?.set;
            if (setter) setter.call(input, text);
            else input.value = text;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          } else {
            input.textContent = text;
            input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          }
          const sendBtn = Array.from(
            document.querySelectorAll('button, [role="button"]')
          ).find((b) => {
            const label = (
              b.getAttribute("aria-label") ||
              b.innerText ||
              ""
            ).toLowerCase();
            return (
              label.includes("send") ||
              label.includes("submit") ||
              b.getAttribute("data-testid") === "send-button"
            );
          });
          if (sendBtn && !sendBtn.disabled) {
            sendBtn.click();
          } else {
            input.dispatchEvent(
              new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })
            );
          }
          return {
            sent: true,
            url: location.href,
            requestedTitle: title || null,
            requestedModel: model || null,
          };
        },
        [prompt, chatTitle || null, modelName || null]
      );
    }

    case "run_plan": {
      const { steps = [], closeOnFinish = false, parallel = false } = params;
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error("Missing non-empty 'steps' array");
      }
      if (parallel) {
        const results = await Promise.all(
          steps.map(async (step) => {
            try {
              const res = await handleCommand(step.action, step.params || {});
              return { action: step.action, ok: true, result: res };
            } catch (err) {
              return { action: step.action, ok: false, error: err?.message || String(err) };
            }
          })
        );
        return { completed: results.length, parallel: true, results };
      }
      let lastTabId = null;
      const results = [];
      for (const step of steps) {
        const stepParams = { ...(step.params || {}) };
        if (!stepParams.tabId && lastTabId && step.action !== "open_tab") {
          stepParams.tabId = lastTabId;
        }
        const res = await handleCommand(step.action, stepParams);
        if (res && res.tabId) lastTabId = res.tabId;
        results.push({ action: step.action, result: res });
        if (step.waitMs && step.waitMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(step.waitMs, 10000)));
        }
      }
      if (closeOnFinish && lastTabId) {
        try {
          await handleCommand("close_tab", { tabId: lastTabId });
        } catch {}
      }
      return { completed: results.length, lastTabId, results };
    }

    case "get_cookies": {
      const { url, domain, name } = params;
      const query = {};
      if (url) query.url = url;
      if (domain) query.domain = domain;
      if (name) query.name = name;
      const cookies = await chrome.cookies.getAll(query);
      return {
        count: cookies.length,
        cookies: cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          httpOnly: c.httpOnly,
          secure: c.secure,
          expirationDate: c.expirationDate || null,
        })),
      };
    }

    case "sync_terabox_cookie": {
      const syncUrl = params.syncUrl || cfg.vaultSyncUrl;
      const found = await findTeraBoxNdus();
      if (!found) {
        throw new Error(
          "No TeraBox 'ndus' cookie found. Make sure you are logged into 1024terabox.com or terabox.com in your Chromium browser."
        );
      }
      if (!syncUrl) {
        return { synced: false, ...found };
      }
      const resp = await fetch(syncUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ndus: found.ndus, host: found.host }),
      });
      const data = await resp.json().catch(() => ({}));
      return {
        synced: resp.ok,
        status: resp.status,
        host: found.host,
        response: data,
      };
    }

    case "set_media_block": {
      const { enabled = true } = params;
      if (!chrome.declarativeNetRequest) {
        throw new Error("declarativeNetRequest API not available");
      }
      if (enabled) {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [9001],
          addRules: [
            {
              id: 9001,
              priority: 1,
              action: { type: "block" },
              condition: {
                resourceTypes: ["image", "media", "font"],
              },
            },
          ],
        });
      } else {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [9001],
        });
      }
      return { mediaBlocked: Boolean(enabled) };
    }

    case "fetch_batch": {
      const { urls = [], concurrency = 20, maxBodyLength = 10000 } = params;
      if (!Array.isArray(urls) || urls.length === 0) {
        throw new Error("Missing non-empty 'urls' array");
      }
      const results = new Array(urls.length);
      let idx = 0;
      const workers = Array.from(
        { length: Math.min(concurrency, urls.length) },
        async () => {
          while (idx < urls.length) {
            const i = idx++;
            const targetUrl = urls[i];
            try {
              const resp = await fetch(targetUrl, { credentials: "include" });
              const text = await resp.text();
              results[i] = {
                url: targetUrl,
                status: resp.status,
                ok: resp.ok,
                body: text.slice(0, maxBodyLength),
              };
            } catch (err) {
              results[i] = {
                url: targetUrl,
                ok: false,
                error: err?.message || String(err),
              };
            }
          }
        }
      );
      await Promise.all(workers);
      return { count: results.length, results };
    }

    case "ai_read_response": {
      const { tabId, maxLength = 8000, codeOnly = false } = params;
      if (!tabId) throw new Error("Missing 'tabId'");
      return await execInTab(
        tabId,
        (maxLen, onlyCode) => {
          const selectors = [
            "[data-message-author-role='assistant']",
            ".markdown",
            "message-content",
            "[data-testid='assistant-message']",
            "article",
          ];
          let msgs = [];
          for (const sel of selectors) {
            const found = Array.from(document.querySelectorAll(sel));
            if (found.length) {
              msgs = found;
              break;
            }
          }
          const last = msgs.length ? msgs[msgs.length - 1] : document.body;
          const codeBlocks = Array.from(last.querySelectorAll("pre code, pre"))
            .map((el) => (el.innerText || el.textContent || "").trim())
            .filter(Boolean);
          const text = onlyCode
            ? ""
            : (last.innerText || last.textContent || "").trim().slice(0, maxLen);
          return {
            url: location.href,
            codeCount: codeBlocks.length,
            codeBlocks,
            text,
          };
        },
        [maxLength, codeOnly]
      );
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

async function findTeraBoxNdus() {
  const candidates = [
    { url: "https://www.1024terabox.com", host: "https://www.1024terabox.com" },
    { url: "https://dm.1024terabox.com", host: "https://dm.1024terabox.com" },
    { url: "https://www.terabox.com", host: "https://www.terabox.com" },
    { url: "https://www.teraboxapp.com", host: "https://www.teraboxapp.com" },
  ];
  for (const c of candidates) {
    const cookie = await chrome.cookies.get({ url: c.url, name: "ndus" });
    if (cookie && cookie.value) {
      return { ndus: cookie.value, host: c.host, domain: cookie.domain };
    }
  }
  const all = await chrome.cookies.getAll({ name: "ndus" });
  const tb = all.find((x) => /terabox/i.test(x.domain));
  if (tb && tb.value) {
    const cleanDomain = tb.domain.replace(/^\./, "");
    return {
      ndus: tb.value,
      host: `https://${cleanDomain.startsWith("www.") || cleanDomain.startsWith("dm.") ? cleanDomain : "www." + cleanDomain}`,
      domain: tb.domain,
    };
  }
  return null;
}

async function tryGoogleLoginOnTab(tabId, email) {
  return await execInTab(
    tabId,
    (targetEmail) => {
      const host = location.hostname;
      if (host.includes("accounts.google.com")) {
        // 1. Account chooser tile by data-email or data-identifier
        const direct =
          document.querySelector(`[data-email="${targetEmail}"]`) ||
          document.querySelector(`[data-identifier="${targetEmail}"]`);
        if (direct) {
          direct.click();
          return { step: "selected_account", email: targetEmail, method: "attribute" };
        }

        // 2. Fallback: text search inside clickable list items
        const items = Array.from(document.querySelectorAll("li, div[role='link'], div[role='button']"));
        const match = items.find((el) =>
          (el.innerText || "").toLowerCase().includes(targetEmail.toLowerCase())
        );
        if (match) {
          match.click();
          return { step: "selected_account", email: targetEmail, method: "text" };
        }

        // 3. Consent / Continue button if already on confirmation step
        const btns = Array.from(document.querySelectorAll("button, div[role='button']"));
        const continueBtn = btns.find((b) =>
          /^(continue|allow|next|accept)$/i.test((b.innerText || "").trim())
        );
        if (continueBtn) {
          continueBtn.click();
          return { step: "clicked_continue", email: targetEmail };
        }

        return { step: "waiting_on_accounts_google", url: location.href };
      }

      // On a third-party site: look for "Continue with Google" / "Sign in with Google"
      const candidates = Array.from(
        document.querySelectorAll("button, a, [role='button'], div")
      );
      const googleBtn = candidates.find((el) => {
        const t = (el.innerText || el.getAttribute("aria-label") || "").toLowerCase();
        return (
          t.includes("continue with google") ||
          t.includes("sign in with google") ||
          t.includes("login with google") ||
          t.includes("google sign-in")
        );
      });
      if (googleBtn) {
        googleBtn.click();
        return { step: "clicked_google_signin_button", url: location.href };
      }
      return { step: "no_google_button_found", url: location.href };
    },
    [email]
  );
}

// Auto-select preferred Google account when an agent tab navigates to accounts.google.com
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url) return;
  if (!tab.url.includes("accounts.google.com")) return;

  const cfg = await getConfig();
  const shouldRun =
    cfg.alwaysAutoSelectGoogle ||
    (cfg.autoSelectGoogleOnAgentTasks && agentTabIds.has(tabId));
  if (!shouldRun) return;

  try {
    await tryGoogleLoginOnTab(tabId, cfg.preferredGoogleAccount);
  } catch {
    // Ignore transient injection errors
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  agentTabIds.delete(tabId);
});

// Keepalive alarm for Android / MV3 service worker
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "keepalive") {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    } else {
      await connectWebSocket();
    }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "reconnect") {
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    connectWebSocket().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "disconnect") {
    if (ws) {
      try {
        ws.close(1000, "User disconnected");
      } catch {}
      ws = null;
    }
    setStatus("disconnected", "Disconnected by user").then(() =>
      sendResponse({ ok: true })
    );
    return true;
  }
  if (msg.type === "sync_terabox") {
    handleCommand("sync_terabox_cookie", { syncUrl: msg.syncUrl })
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || String(err) })
      );
    return true;
  }
});

chrome.runtime.onStartup.addListener(() => {
  connectWebSocket();
});

chrome.runtime.onInstalled.addListener(() => {
  connectWebSocket();
});

connectWebSocket();
