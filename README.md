# AgentBridge — AI Browser Control

**AgentBridge** is an open-source Manifest V3 browser extension + WebSocket/HTTP relay server that gives **any AI agent** fast, background-tab control over **any Chromium-based browser** that supports unpacked extensions (Chrome, Edge, Brave, Kiwi, Mises, etc.).

Instead of spinning up a fresh, logged-out headless browser that gets blocked by bot checks, your AI agent works directly inside your real browser session—opening up to **20 concurrent background tabs** (`active: false`) without stealing your current screen focus.

---

## Key Features & Functions

- **Universal Browser & AI Agent Support:** Works with any Chromium browser that can load unpacked extensions and any AI agent/script that can make HTTP `POST` requests.
- **Background Tab Automation (`open_tab`, `close_tab`, `list_tabs`):** Open up to 20 concurrent background tabs (`active: false`) without interrupting what you are viewing.
- **Fast Multi-Step Batching (`run_plan`):** Send a full sequence of actions (`open_tab` → `click` → `type` → `get_content` → `close_tab`) in **one** request for maximum speed and minimal AI token usage.
- **DOM & Design Extraction (`get_content`, `extract_site_code`):** Read page text, links, and form inputs, or extract full HTML, inline CSS, stylesheets, and theme tokens.
- **Authentication & Cookie Helpers (`google_login`, `fill_credentials`, `get_cookies`, `sync_terabox_cookie`):**
  - Automatically selects your preferred Google account on `accounts.google.com` during agent tasks.
  - Fills saved username/email/password fields locally from `chrome.storage.local`.
  - Reads `HttpOnly` cookies via `chrome.cookies` when needed.
- **Silent Cookie Fetch (`fetch_silent`):** Make `fetch(..., { credentials: "include" })` requests completely invisibly (no tab opened) for endpoints that don't need JavaScript rendering.
- **AI Web Subagent Helper (`ai_prompt`):** Send prompts to open/background AI web tabs.
- **Cross-Agent Sharing (`/share` & `/logs`):** Built-in key-value store on the relay server so multiple VMs/agents can share extracted tokens or results.
- **Speed Recommendations on Connect:** When the extension connects, it sends `recommendations` in its `hello` payload (visible in `GET /health`) so your AI agent can ask you before enabling high-speed options.
- **Built-in Bug Reporting:** Click **Report Bug** in the extension popup to open a pre-filled GitHub Issue on this repository (stored in **GitHub Issues**, zero server setup required).

### All Available Actions (`POST /command`)
- **Tabs:** `open_tab` (`active`, `waitForLoad`, `fastMode`), `reuse_tab`, `close_tab`, `close_all_agent_tabs`, `discard_tab`, `list_tabs`
- **Page Interaction:** `get_content` (`lean: true` for text-only), `click` (`selector`, `textMatch`, `exactText`), `type`, `eval_js`, `extract_site_code`
- **Batch & Network:** `run_plan` (`parallel: true`, `closeOnFinish: true`), `fetch_silent`, `fetch_batch`, `set_media_block` (`enabled: true/false`)
- **Auth & Cookies:** `google_login`, `fill_credentials`, `get_cookies`, `sync_terabox_cookie`
- **AI Subagent (Low-Token):** `ai_prompt`, `ai_read_response` (`codeOnly: true` copies only code blocks from the latest AI reply without page bloat)

---

## RAM Recommendations (Mobile vs. PC)

There is **no hard tab limit** in the extension. How many concurrent tabs run smoothly depends on your device's RAM:

| Device | RAM | Recommended Concurrent Tabs | With `set_media_block` + `fetch_batch` |
| :--- | :--- | :--- | :--- |
| **Mobile (Android)** | 4 GB | 3–5 tabs | 15–30+ URLs |
| **Mobile (Android)** | 6–8 GB | 6–12 tabs | 30–60+ URLs |
| **Mobile (Android)** | 12 GB+ | 12–20 tabs | 60–100+ URLs |
| **PC / Laptop** | 8 GB | 15–25 tabs | 50–100+ URLs |
| **PC / Laptop** | 16 GB+ | 30–60+ tabs | 100+ URLs |

### How to Scale to 100+ URLs on Low RAM
1. **Block heavy media (`set_media_block`):** Blocks images, videos, and fonts via `declarativeNetRequest` so tabs load 3–5x faster and use a fraction of RAM.
2. **Use `fetch_batch` for non-JS pages:** Runs 20–100+ cookie-authenticated requests in parallel with **zero** browser tab renderers.
3. **Use `fastMode: true` + `lean: true`:** Disables CSS animations/transitions and skips extra DOM link/input serialization.
4. **Close or discard immediately:** Use `closeOnFinish: true` in `run_plan`, `close_all_agent_tabs`, or `discard_tab` to free renderer RAM right away.
5. **Use `parallel: true` in `run_plan`:** Runs independent steps concurrently in a single request.

---

## Use Cases

- **Automate websites that have no API:** Interact with dashboards, forms, and web apps that don't offer a public API—no need to reverse-engineer or grab private APIs.
- **Use your existing logged-in sessions:** Skip re-authenticating or solving login flows from scratch in a headless browser.
- **Parallel background scraping & research:** Open multiple background tabs (`waitForLoad: false`, up to 20 tabs) and extract data without leaving your active tab.
- **UI/Design cloning:** Snapshot a page's HTML, CSS, and design tokens with `extract_site_code`.
- **Multi-VM / Multi-Agent workflows:** Share extracted session keys or results between multiple cloud VMs via `/share`.

---

## Token Usage Note

- **Batching saves tokens:** Using `run_plan` and `get_content` (which caps text/links) keeps AI token usage low.
- **Large extractions cost more tokens:** Dumping full HTML/CSS (`extract_site_code`) or running many back-and-forth single-step `POST /command` calls in an AI loop will consume more LLM tokens.

---

## Security & Risks (Read Before Using)

1. **Full Browser Access:** Any agent with your `BRIDGE_TOKEN` can open tabs, read page content, run JavaScript (`eval_js`), and read cookies (`get_cookies`) on sites you are logged into.
2. **Protect Your Auth Token:** Always use a strong, private `BRIDGE_TOKEN` and `wss://` (TLS) when exposing the relay server over the internet. Never share your token publicly.
3. **Local Credentials:** Passwords entered in the popup are stored locally in `chrome.storage.local` on your device and are never sent to the relay server unless an agent explicitly reads a form.
4. **Rate Limits & Account Safety:** Automating too aggressively on third-party sites may trigger rate limits or account locks.

---

## Quick Start

### 1. Start the Relay Server
```bash
cd server
npm install
BRIDGE_TOKEN=your-secret-token PORT=8765 node server.js
```
*(If connecting from a phone/remote browser, expose port `8765` over `wss://` using a tunnel like `cloudflared` or host it on your own server.)*

### 2. Load the Unpacked Extension
1. Download or unzip `agent-browser-bridge-extension.zip` (or use the `extension/` folder directly).
2. Open `chrome://extensions` in your Chromium browser (Chrome, Edge, Brave, etc.).
3. Enable **Developer mode** → click **Load unpacked** → select the `extension/` folder (containing `manifest.json`).
4. Open the **AgentBridge** popup, enter:
   - **Relay Server WebSocket URL:** `ws://localhost:8765/ws` (or `wss://<your-host>/ws`)
   - **Auth Token:** `your-secret-token`
5. Click **Save & Connect**.

### 3. Send Commands from Any AI Agent
```bash
# Check connection & extension recommendations
curl http://localhost:8765/health

# Run a fast batched plan in a background tab
curl -X POST http://localhost:8765/command \
  -H "Authorization: Bearer your-secret-token" \
  -H "Content-Type: application/json" \
  -d '{
    "action": "run_plan",
    "params": {
      "closeOnFinish": true,
      "steps": [
        {"action": "open_tab", "params": {"url": "https://example.com", "active": false}},
        {"action": "get_content", "params": {}}
      ]
    }
  }'
```

## License
MIT
