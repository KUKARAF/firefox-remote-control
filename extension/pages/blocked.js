// SPDX-License-Identifier: AGPL-3.0-or-later
import { neutralize } from "../safety/sanitize.js";

// Shown as text only, never as a link.
const url = new URLSearchParams(location.search).get("url");
if (url) {
  const box = document.getElementById("url");
  box.textContent = neutralize(url, { max: 2000 });
  box.hidden = false;
}
