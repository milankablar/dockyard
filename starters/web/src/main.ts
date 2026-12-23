import "./style.css";

const root = document.querySelector<HTMLElement>("#app");

if (root) {
  let clicks = 0;

  const render = () => {
    root.innerHTML = `
      <section class="card">
        <span class="badge">Dockyard Web Starter</span>
        <h1>Ready to build.</h1>
        <p>Static Vite + TypeScript bundle served by non-root Caddy with SPA fallback and <code>/healthz</code>.</p>
        <button id="counter-btn" type="button">Clicks: ${clicks}</button>
      </section>
    `;

    const button = root.querySelector<HTMLButtonElement>("#counter-btn");
    button?.addEventListener("click", () => {
      clicks += 1;
      render();
    });
  };

  render();
}
