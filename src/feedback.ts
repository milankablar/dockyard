export const FEEDBACK_WIDGET_JS = `(() => {
  if (window.dockyardFeedback) return;
  const script = document.currentScript;
  const manual = script && script.getAttribute("data-mode") === "manual";

  const overlay = document.createElement("div");
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;background:rgba(9,9,11,.65);display:none;align-items:center;justify-content:center;padding:16px;font-family:system-ui,-apple-system,sans-serif;";

  overlay.innerHTML = \`
    <div style="background:#111318;color:#f4f4f5;border:1px solid #27272a;border-radius:14px;width:100%;max-width:440px;padding:18px;box-shadow:0 20px 50px rgba(0,0,0,.5)">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <strong style="font-size:15px">Send Feedback to GitHub</strong>
        <button id="dy-close" type="button" style="background:none;border:0;color:#a1a1aa;font-size:20px;cursor:pointer;padding:4px 8px">&times;</button>
      </div>
      <form id="dy-form" style="display:flex;flex-direction:column;gap:10px">
        <input id="dy-title" required placeholder="Short summary" style="background:#18181b;color:#fff;border:1px solid #3f3f46;border-radius:8px;padding:10px;font-size:14px"/>
        <textarea id="dy-body" rows="4" placeholder="Details, repro steps, or idea..." style="background:#18181b;color:#fff;border:1px solid #3f3f46;border-radius:8px;padding:10px;font-size:14px;resize:vertical"></textarea>
        <div style="display:flex;gap:8px;align-items:center;justify-content:space-between">
          <select id="dy-mode" style="background:#18181b;color:#e4e4e7;border:1px solid #3f3f46;border-radius:8px;padding:8px;font-size:13px">
            <option value="feedback">Log feedback</option>
            <option value="scope">Scope (plan + questions)</option>
            <option value="build">Build (agent PR)</option>
          </select>
          <button id="dy-submit" type="submit" style="background:#10b981;color:#052e16;font-weight:600;border:0;border-radius:8px;padding:9px 16px;font-size:13px;cursor:pointer">Create Issue</button>
        </div>
        <div id="dy-status" style="font-size:12px;color:#a1a1aa;min-height:16px"></div>
      </form>
    </div>
  \`;

  const open = () => { overlay.style.display = "flex"; };
  const close = () => { overlay.style.display = "none"; };

  const mount = () => {
    document.body.appendChild(overlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    overlay.querySelector("#dy-close").addEventListener("click", close);

    const form = overlay.querySelector("#dy-form");
    const status = overlay.querySelector("#dy-status");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      status.textContent = "Submitting...";
      const title = overlay.querySelector("#dy-title").value.trim();
      const body = overlay.querySelector("#dy-body").value.trim();
      const mode = overlay.querySelector("#dy-mode").value;
      try {
        const res = await fetch("/__dockyard/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title,
            body,
            mode,
            pageUrl: window.location.origin + window.location.pathname,
            viewport: window.innerWidth + "x" + window.innerHeight,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed");
        status.textContent = "Created issue #" + data.number;
        const url = new URL(data.url);
        if (url.origin === "https://github.com") {
          const link = document.createElement("a");
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = " View issue";
          link.style.color = "#34d399";
          status.append(link);
        }
        form.reset();
      } catch (err) {
        status.textContent = "Error: " + (err && err.message ? err.message : "failed");
      }
    });

    if (!manual) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Feedback";
      btn.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:2147483646;background:#111318;color:#f4f4f5;border:1px solid #3f3f46;border-radius:999px;padding:8px 14px;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.35)";
      btn.addEventListener("click", open);
      document.body.appendChild(btn);
    }
  };

  window.dockyardFeedback = { open, close };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();`;
