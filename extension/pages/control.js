// SPDX-License-Identifier: AGPL-3.0-or-later
const $ = (id) => document.getElementById(id);

async function showState() {
  try {
    const bridge = await browser.runtime.sendMessage({ ns: "bridge", type: "status" });
    $("state").textContent = `Remote control: ${bridge?.state ?? "unknown"}`;
  } catch {
    $("state").textContent = "";
  }
}

$("stop").addEventListener("click", async (event) => {
  if (!event.isTrusted) return;
  try {
    const reply = await browser.runtime.sendMessage({ ns: "control", type: "stop_all" });
    if (!reply?.ok) throw new Error("not confirmed");
    await showState();
    $("state").textContent += ". Stopped. Remote control stays blocked until you reconnect.";
  } catch {
    $("state").textContent = "Stopping did not go through. Disable the extension to be sure.";
  }
});

// The sidebar can only be opened synchronously from a user action.
$("sidebar").addEventListener("click", () => {
  browser.sidebarAction.toggle();
  window.close();
});

showState();
