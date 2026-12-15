import { hc, type InferResponseType } from "hono/client";

import type { ApiType } from "@/server/api.ts";

const client = hc<ApiType>("/");

type InitResponse = InferResponseType<typeof client.api.oauth.consent.init.$post, 200>;
type ConsentData = Extract<InitResponse, { action: "consent" }>;

class OAuthConsent extends HTMLElement {
  #controller?: AbortController;
  #handle: string | null = null;
  #requiredScopes = new Set<string>();
  #submitting = false;

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    const form = this.querySelector<HTMLFormElement>("[data-consent-form]");
    const denyButton = this.querySelector<HTMLButtonElement>("[data-deny]");

    form?.addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        void this.#submitDecision("approve");
      },
      { signal },
    );

    denyButton?.addEventListener(
      "click",
      () => {
        void this.#submitDecision("deny");
      },
      { signal },
    );

    void this.#initialize(signal);
  }

  disconnectedCallback() {
    this.#controller?.abort();
  }

  #setView(active: "loading" | "error" | "consent") {
    for (const node of this.querySelectorAll<HTMLElement>("[data-state]")) {
      node.hidden = node.dataset.state !== active;
    }
  }

  #showFatalError(message: string) {
    const titleEl = this.querySelector<HTMLElement>("[data-title]");
    const errorEl = this.querySelector<HTMLElement>("[data-fatal-error]");
    if (titleEl) titleEl.textContent = "无法完成授权";
    if (errorEl) errorEl.textContent = message;
    this.#setView("error");
    document.title = "无法完成授权 · Zhexin Cloud";
  }

  #showFormError(message: string) {
    const errorEl = this.querySelector<HTMLElement>("[data-form-error]");
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  #clearFormError() {
    const errorEl = this.querySelector<HTMLElement>("[data-form-error]");
    if (!errorEl) return;
    errorEl.textContent = "";
    errorEl.hidden = true;
  }

  #setSubmitting(busy: boolean) {
    this.#submitting = busy;
    for (const btn of this.querySelectorAll<HTMLButtonElement>("[data-approve], [data-deny]")) {
      btn.disabled = busy;
    }
  }

  async #initialize(signal: AbortSignal) {
    const params = new URLSearchParams(location.search);
    const directError = params.get("oauth_error");
    if (directError) {
      this.#showFatalError(directError);
      return;
    }

    if (!location.search) {
      this.#showFatalError("缺少 OAuth 授权参数，请从客户端发起授权。");
      return;
    }

    try {
      const response = await client.api.oauth.consent.init.$post(
        { json: { search: location.search } },
        { init: { signal } },
      );
      if (!response.ok) {
        this.#showFatalError("初始化授权请求失败，请稍后重试。");
        return;
      }

      const data = await response.json();
      if (data.action === "redirect") {
        location.replace(data.redirectTo);
        return;
      }
      if (data.action === "error") {
        this.#showFatalError(data.message);
        return;
      }

      this.#renderConsent(data);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      this.#showFatalError("网络异常，无法验证授权请求。");
    }
  }

  #renderConsent(data: ConsentData) {
    this.#handle = data.handle;
    this.#requiredScopes.clear();

    const titleEl = this.querySelector<HTMLElement>("[data-title]");
    const clientName = this.querySelector<HTMLElement>("[data-client-name]");
    const resourceName = this.querySelector<HTMLElement>("[data-resource-name]");
    const resourceDesc = this.querySelector<HTMLElement>("[data-resource-desc]");
    const clientOrigin = this.querySelector<HTMLElement>("[data-client-origin]");
    const redirectHost = this.querySelector<HTMLElement>("[data-redirect-host]");
    const loopbackWarning = this.querySelector<HTMLElement>("[data-loopback-warning]");
    const rememberRow = this.querySelector<HTMLElement>("[data-remember-row]");
    const scopeList = this.querySelector<HTMLElement>("[data-scope-list]");
    const scopeTemplate = this.querySelector<HTMLTemplateElement>("[data-scope-template]");

    if (titleEl) titleEl.textContent = `授权 ${data.details.clientName}`;
    if (clientName) clientName.textContent = data.details.clientName;
    if (resourceName) resourceName.textContent = data.resource.name;
    if (resourceDesc) resourceDesc.textContent = data.resource.description;
    if (redirectHost) redirectHost.textContent = data.details.redirectHost;

    if (clientOrigin) {
      if (data.details.clientDomain) {
        clientOrigin.dataset.verified = "true";
        clientOrigin.textContent = `已验证域名：${data.details.clientDomain}`;
      } else {
        clientOrigin.dataset.verified = "false";
        clientOrigin.textContent = "动态注册客户端（名称未经域名验证）";
      }
    }

    if (loopbackWarning) {
      loopbackWarning.hidden = !data.details.redirectIsLoopback;
    }

    if (rememberRow) {
      rememberRow.hidden = !data.canRemember;
    }

    if (scopeList && scopeTemplate) {
      scopeList.replaceChildren();
      for (const [index, item] of data.scopes.entries()) {
        const fragment = scopeTemplate.content.cloneNode(true) as DocumentFragment;
        const input = fragment.querySelector<HTMLInputElement>("[data-scope-input]");
        const label = fragment.querySelector<HTMLLabelElement>("[data-scope-label]");
        const nameEl = fragment.querySelector<HTMLElement>("[data-scope-name]");
        const descEl = fragment.querySelector<HTMLElement>("[data-scope-desc]");
        const requiredEl = fragment.querySelector<HTMLElement>("[data-scope-required]");

        const inputId = `oauth-scope-${index}`;
        if (input) {
          input.id = inputId;
          input.name = "scope";
          input.value = item.scope;
          input.checked = true;
          if (item.required) {
            input.disabled = true;
            this.#requiredScopes.add(item.scope);
          }
        }
        if (label) label.htmlFor = inputId;
        if (nameEl) nameEl.textContent = item.label;
        if (descEl) descEl.textContent = item.description;
        if (requiredEl) requiredEl.hidden = !item.required;

        scopeList.appendChild(fragment);
      }
    }

    document.title = `授权 ${data.details.clientName} · Zhexin Cloud`;
    this.#setView("consent");
  }

  async #submitDecision(decision: "approve" | "deny") {
    if (this.#submitting || !this.#handle) return;

    this.#clearFormError();
    this.#setSubmitting(true);

    const scopes = [...this.#requiredScopes];
    for (const input of this.querySelectorAll<HTMLInputElement>("[data-scope-input]")) {
      if (input.checked && !this.#requiredScopes.has(input.value)) {
        scopes.push(input.value);
      }
    }

    const rememberCheckbox = this.querySelector<HTMLInputElement>("#remember-consent");
    const remember =
      rememberCheckbox && !rememberCheckbox.closest<HTMLElement>("[hidden]")
        ? rememberCheckbox.checked
        : false;

    try {
      const response = await client.api.oauth.consent.decision.$post({
        json: {
          handle: this.#handle,
          decision,
          ...(decision === "approve" ? { scopes, remember } : {}),
        },
      });
      const data = await response.json();

      if ("action" in data) {
        if (data.action === "redirect") {
          location.replace(data.redirectTo);
          return;
        }
        this.#showFormError(data.message);
      } else {
        this.#showFormError("提交参数无效，请重新发起授权。");
      }
      this.#setSubmitting(false);
    } catch {
      this.#showFormError("提交失败，请检查网络后重试。");
      this.#setSubmitting(false);
    }
  }
}

customElements.define("oauth-consent", OAuthConsent);
