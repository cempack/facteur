// Small progressive enhancements for the owner pages. Everything works
// without it; served from /assets/facteur.js so the CSP stays script-src 'self'.

// copy buttons: <button data-copy="id-of-the-element" hidden>
for (const btn of document.querySelectorAll("button[data-copy]")) {
  const target = document.getElementById(btn.dataset.copy);
  if (!target || !navigator.clipboard) continue;
  const label = btn.querySelector("[data-label]") ?? btn;
  const idle = label.textContent;
  let timer;
  btn.hidden = false;
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(target.textContent.trim());
      label.textContent = "Copied";
    } catch {
      label.textContent = "Select it instead";
    }
    clearTimeout(timer);
    timer = setTimeout(() => (label.textContent = idle), 2000);
  });
}

// the one-time secret hides itself after a while: <div data-autohide="60">
for (const box of document.querySelectorAll("[data-autohide]")) {
  const seconds = Number(box.dataset.autohide) || 60;
  const value = box.querySelector("[data-secret]");
  const toggle = box.querySelector("button[data-toggle]");
  const note = box.querySelector("[data-note]");
  if (!value || !toggle) continue;
  const show = (on) => {
    value.hidden = !on;
    box.classList.toggle("concealed", !on);
    toggle.textContent = on ? "Hide" : "Show";
  };
  toggle.hidden = false;
  toggle.addEventListener("click", () => show(value.hidden));
  if (note) note.textContent = `It hides itself after ${seconds} seconds.`;
  setTimeout(() => show(false), seconds * 1000);
}
