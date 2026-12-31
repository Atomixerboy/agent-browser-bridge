const DEFAULTS = {
  serverUrl: "ws://localhost:8765/ws",
  token: "",
  vaultSyncUrl: "http://localhost:8080/api/terabox/sync-cookie",
  preferredGoogleAccount: "alpanasantosh0@gmail.com",
  savedUsername: "",
  savedPassword: "",
  autoSelectGoogleOnAgentTasks: true,
  alwaysAutoSelectGoogle: false,
  enabled: true,
  connectionStatus: "disconnected",
  connectionDetail: "",
};

async function loadInputsOnce() {
  const data = await chrome.storage.local.get(DEFAULTS);
  document.getElementById("serverUrl").value = data.serverUrl || "";
  document.getElementById("token").value = data.token || "";
  document.getElementById("vaultSyncUrl").value = data.vaultSyncUrl || "";
  document.getElementById("preferredGoogleAccount").value =
    data.preferredGoogleAccount || "alpanasantosh0@gmail.com";
  document.getElementById("savedUsername").value = data.savedUsername || "";
  document.getElementById("savedPassword").value = data.savedPassword || "";
  document.getElementById("autoSelectAgent").checked = Boolean(
    data.autoSelectGoogleOnAgentTasks
  );
  document.getElementById("alwaysAutoSelect").checked = Boolean(
    data.alwaysAutoSelectGoogle
  );
  updateStatusUI(data);
}

function updateStatusUI(data) {
  const dot = document.getElementById("dot");
  dot.className = "dot " + (data.connectionStatus || "");
  document.getElementById("statusText").textContent = (
    data.connectionStatus || "disconnected"
  ).toUpperCase();
  document.getElementById("statusDetail").textContent =
    data.connectionDetail || "";
}

async function refreshStatusOnly() {
  const data = await chrome.storage.local.get([
    "connectionStatus",
    "connectionDetail",
  ]);
  updateStatusUI(data);
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({
    serverUrl: document.getElementById("serverUrl").value.trim(),
    token: document.getElementById("token").value.trim(),
    vaultSyncUrl: document.getElementById("vaultSyncUrl").value.trim(),
    preferredGoogleAccount:
      document.getElementById("preferredGoogleAccount").value.trim() ||
      "alpanasantosh0@gmail.com",
    savedUsername: document.getElementById("savedUsername").value.trim(),
    savedPassword: document.getElementById("savedPassword").value,
    autoSelectGoogleOnAgentTasks:
      document.getElementById("autoSelectAgent").checked,
    alwaysAutoSelectGoogle:
      document.getElementById("alwaysAutoSelect").checked,
    enabled: true,
  });

  await chrome.runtime.sendMessage({ type: "reconnect" });
  document.getElementById("savedMsg").textContent = "Saved. Connecting...";
  setTimeout(refreshStatusOnly, 300);
});

document.getElementById("disconnectBtn").addEventListener("click", async () => {
  await chrome.storage.local.set({ enabled: false });
  await chrome.runtime.sendMessage({ type: "disconnect" });
  setTimeout(refreshStatusOnly, 200);
});

document.getElementById("syncTeraBoxBtn").addEventListener("click", async () => {
  const syncUrl = document.getElementById("vaultSyncUrl").value.trim();
  await chrome.storage.local.set({ vaultSyncUrl: syncUrl });
  document.getElementById("savedMsg").textContent = "Syncing TeraBox ndus...";
  const res = await chrome.runtime.sendMessage({
    type: "sync_terabox",
    syncUrl,
  });
  if (res && res.ok) {
    document.getElementById("savedMsg").textContent = res.result.synced
      ? `Synced ndus from ${res.result.host}`
      : `Found ndus (${res.result.host}), status ${res.result.status || "not sent"}`;
  } else {
    document.getElementById("savedMsg").textContent =
      "Sync failed: " + (res?.error || "Unknown error");
  }
});

document.getElementById("reportBugBtn").addEventListener("click", async () => {
  const data = await chrome.storage.local.get([
    "connectionStatus",
    "connectionDetail",
  ]);
  const version = chrome.runtime.getManifest().version;
  const title = encodeURIComponent(`[Bug] v${version}: `);
  const body = encodeURIComponent(
    `### Describe the bug\n\n\n### Environment\n- Extension Version: ${version}\n- Connection Status: ${data.connectionStatus || "unknown"} (${data.connectionDetail || ""})\n- Browser: ${navigator.userAgent}\n`
  );
  chrome.tabs.create({
    url: `https://github.com/Atomixerboy/agent-browser-bridge/issues/new?title=${title}&body=${body}`,
  });
});

loadInputsOnce();
setInterval(refreshStatusOnly, 1000);
