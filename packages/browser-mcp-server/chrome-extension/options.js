const portInput = document.getElementById("port");
const statusText = document.getElementById("status");

chrome.storage.local.get("relayPort").then((stored) => {
  const saved = Number(stored.relayPort);
  portInput.value = String(Number.isInteger(saved) && saved > 0 ? saved : 9333);
});

document.getElementById("save").addEventListener("click", async () => {
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    statusText.textContent = "Enter a port between 1 and 65535.";
    return;
  }
  await chrome.storage.local.set({ relayPort: port });
  statusText.textContent = "Saved. Reconnecting to 127.0.0.1:" + port + ".";
});
