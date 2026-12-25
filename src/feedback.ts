export const FEEDBACK_WIDGET_JS = `(() => {
  if (window.dockyardFeedback) return;
  const manual = document.currentScript?.getAttribute("data-mode") === "manual";
  let isOwner = false;
  let metaLoaded = false;
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = \`<style>
    :host{all:initial;font-family:system-ui,-apple-system,sans-serif}*{box-sizing:border-box;font-family:inherit}
    #o{position:fixed;inset:0;z-index:2147483647;background:rgba(9,9,11,.65);display:none;align-items:center;justify-content:center;padding:16px}
    #c{background:#111318;color:#f4f4f5;border:1px solid #27272a;border-radius:14px;width:100%;max-width:440px;padding:18px;box-shadow:0 20px 50px rgba(0,0,0,.5)}
    #h{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
    #x{background:none;border:0;color:#a1a1aa;font-size:20px;cursor:pointer;padding:4px 8px}
    #f{display:flex;flex-direction:column;gap:10px}
    input,textarea,select{background:#18181b;color:#fff;border:1px solid #3f3f46;border-radius:8px;padding:10px;font-size:14px}
    textarea{resize:vertical}#m{display:none;padding:8px;font-size:13px;color:#e4e4e7}
    #w{position:absolute;left:-9999px;opacity:0;pointer-events:none;height:1px;width:1px}
    #a{display:flex;gap:8px;align-items:center;justify-content:flex-end}
    #b{background:#10b981;color:#052e16;font-weight:600;border:0;border-radius:8px;padding:9px 16px;font-size:13px;cursor:pointer}
    #s{font-size:12px;color:#a1a1aa;min-height:16px}
    #fab{position:fixed;right:16px;bottom:16px;z-index:2147483646;background:#111318;color:#f4f4f5;border:1px solid #3f3f46;border-radius:999px;padding:8px 14px;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.35)}
  </style><div id="o"><div id="c"><div id="h"><strong style="font-size:15px">Send Feedback</strong><button id="x" type="button" aria-label="Close">&times;</button></div>
  <form id="f"><input id="t" required placeholder="Short summary"/><textarea id="d" rows="4" placeholder="Details, repro steps, or idea..."></textarea>
  <input id="w" name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true"/>
  <div id="a"><select id="m" aria-label="Feedback mode"><option value="feedback">Log feedback</option><option value="scope">Scope (plan + questions)</option><option value="build">Build (agent PR)</option></select>
  <button id="b" type="submit">Send Feedback</button></div><div id="s"></div></form></div></div>\`;
  const overlay = root.querySelector("#o");
  const modeEl = root.querySelector("#m");
  const loadMeta = async () => {
    if (metaLoaded) return;
    metaLoaded = true;
    try {
      const r = await fetch("/__dockyard/feedback/meta");
      if (r.ok && (await r.json()).owner === true) { isOwner = true; modeEl.style.display = "block"; }
    } catch {}
  };
  const open = () => { overlay.style.display = "flex"; void loadMeta(); };
  const close = () => { overlay.style.display = "none"; };
  const mount = () => {
    document.body.appendChild(host);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    root.querySelector("#x").addEventListener("click", close);
    const form = root.querySelector("#f");
    const status = root.querySelector("#s");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      status.textContent = "Submitting...";
      try {
        const res = await fetch("/__dockyard/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: root.querySelector("#t").value.trim(),
            body: root.querySelector("#d").value.trim(),
            mode: isOwner ? modeEl.value : "feedback",
            website: root.querySelector("#w").value,
            pageUrl: window.location.origin + window.location.pathname,
            viewport: window.innerWidth + "x" + window.innerHeight,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed");
        if (data.number && data.url) {
          status.textContent = "Created issue #" + data.number;
          const url = new URL(data.url);
          if (url.origin === "https://github.com") {
            const link = document.createElement("a");
            link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer";
            link.textContent = " View issue"; link.style.color = "#34d399";
            status.append(link);
          }
        } else {
          status.textContent = "Feedback received — thank you!";
        }
        form.reset();
      } catch (err) { status.textContent = "Error: " + (err && err.message ? err.message : "failed"); }
    });
    if (!manual) {
      const btn = document.createElement("button");
      btn.id = "fab"; btn.type = "button"; btn.textContent = "Feedback";
      btn.addEventListener("click", open);
      root.appendChild(btn);
    }
  };
  window.dockyardFeedback = { open, close };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();`;
