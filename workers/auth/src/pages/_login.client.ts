import { authClient } from "@/lib/auth-client.ts";

function resolveCallbackURL(value: string | null, trustedOrigins: string[]): string {
  if (!value) return "/";
  if (value.startsWith("/")) {
    return value.startsWith("//") || value.includes("\\") || /[\t\r\n]/.test(value) ? "/" : value;
  }
  const url = URL.parse(value);
  return url && trustedOrigins.includes(url.origin) ? url.href : "/";
}

class AuthLogin extends HTMLElement {
  #controller?: AbortController;
  #callbackURL = "/";

  get #errorBox() {
    return this.querySelector<HTMLElement>("[data-error]");
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();

    const params = new URLSearchParams(location.search);
    const trustedOrigins = this.getAttribute("trusted-origins")!.split(" ");
    this.#callbackURL = resolveCallbackURL(params.get("callbackURL"), trustedOrigins);
    const { signal } = this.#controller;
    void authClient.getSession().then(({ data }) => {
      if (data && !signal.aborted) location.replace(this.#callbackURL);
    });

    if (params.has("error")) {
      this.#showError("登录未完成，请重试。");
    }

    this.addEventListener("click", (event) => void this.#onClick(event), {
      signal,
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

    const callbackURL = this.#callbackURL;
    const errorCallbackURL =
      callbackURL === "/" ? "/login" : `/login?${new URLSearchParams({ callbackURL })}`;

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
