const portInput = document.getElementById("port");
const statusText = document.getElementById("status");
const linkText = document.getElementById("link-status");
let savedPort = 9333;

async function refreshStatus() {
  try {
    const response = await fetch("http://127.0.0.1:" + savedPort + "/status", { cache: "no-store" });
    const data = await response.json();
    linkText.textContent = data.extensionConnected
      ? "Relay reachable on port " + savedPort + " (extension version " + (data.extensionVersion || "unknown") + ", " + data.extensions + " connected)"
      : "Relay reachable on port " + savedPort + " but this extension is not connected";
  } catch (error) {
    linkText.textContent = "No relay reachable on 127.0.0.1:" + savedPort + ". Start Paperclip and run one browser tool, or start the relay manually.";
  }
}

chrome.storage.local.get("relayPort").then((stored) => {
  const saved = Number(stored.relayPort);
  savedPort = Number.isInteger(saved) && saved > 0 ? saved : 9333;
  portInput.value = String(savedPort);
  refreshStatus();
});

document.getElementById("save").addEventListener("click", async () => {
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    statusText.textContent = "Enter a port between 1 and 65535.";
    return;
  }
  savedPort = port;
  await chrome.storage.local.set({ relayPort: port });
  statusText.textContent = "Saved. Reconnecting to 127.0.0.1:" + port + ".";
  setTimeout(refreshStatus, 1200);
});
