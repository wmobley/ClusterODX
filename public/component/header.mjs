import { html } from "../lib/preact.html.mjs";

export const Header = ({ info, onSignout }) => {
  return html`
    <header class="py-3">
      <div class="row flex-nowrap justify-content-between align-items-center">
        <div class="col-8 d-flex align-items-center">
          <h2 class="text-left mt-2 mb-2">${info.name} ${info.version}</h2>
          ${info.jobTokenFallbacks > 0 && html`<span class="badge bg-warning text-dark ms-3" title="Jobs submitted on the owner token because a job token could not be minted">
            Owner-token fallbacks: ${info.jobTokenFallbacks}
          </span>`}
        </div>

        <div class="col-4 d-flex justify-content-end align-items-center">
          <button class="btn btn-sm btn-outline-secondary" type="button" onClick=${onSignout}>
            <i class="bi bi-door-open-fill"></i>
            Sign out
          </button>
        </div>
      </div>
    </header>
  `;
};
