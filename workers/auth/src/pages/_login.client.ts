import { authClient } from "@/lib/auth-client.ts";
import { resolveCallbackURL } from "@/lib/origins.ts";

function currentCallbackURL(fallback = "/") {
  return resolveCallbackURL(new URLSearchParams(location.search).get("callbackURL"), fallback);
}

class AuthLogin extends HTMLElement {
  #controller?: AbortController;

  get #errorBox() {
    return this.querySelector<HTMLElement>("[data-error]");
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();

    if (new URLSearchParams(location.search).get("error")) {
      this.#showError("登录未完成，请重试。");
    }

    this.addEventListener("click", (event) => void this.#onClick(event), {
      signal: this.#controller.signal,
    });
  }

  disconnectedCallback() {
    this.#controller?.abort();
  }

  #showError(message: string) {
    const box = this.#errorBox;
    if (!box) return;
    box.textContent = message;
    box.hidden = false;
  }

  #clearError() {
    const box = this.#errorBox;
    if (!box) return;
    box.hidden = true;
    box.textContent = "";
  }

  async #onClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-provider]");
    const provider = button?.dataset.provider;
    if (!button || !provider || button.disabled) return;

    button.disabled = true;
    this.#clearError();

    const fallbackCallbackURL = this.getAttribute("callback-url") || "/";
    const callbackURL = currentCallbackURL(fallbackCallbackURL);
    const baseErrorURL = this.getAttribute("error-callback-url") || "/login";
    const errorCallbackURL =
      callbackURL === fallbackCallbackURL
        ? baseErrorURL
        : `${baseErrorURL}?callbackURL=${encodeURIComponent(callbackURL)}`;

    try {
      const { error } = await authClient.signIn.social({
        provider,
        callbackURL,
        errorCallbackURL,
      });
      if (error) {
        this.#showError(error.message || "登录失败，请稍后重试。");
        button.disabled = false;
      }
    } catch {
      this.#showError("网络异常，请稍后重试。");
      button.disabled = false;
    }
  }
}

customElements.define("auth-login", AuthLogin);

void authClient.getSession().then(({ data }) => {
  if (data) location.replace(currentCallbackURL());
});
