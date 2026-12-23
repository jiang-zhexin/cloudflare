// HTTP field names are tokens (RFC 9110 §§5.1, 5.6.2).
export const HTTP_FIELD_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function isHeaderValue(value: string): boolean {
  // Reject line breaks before Fetch normalizes leading/trailing whitespace (RFC 9110 §5.5).
  if (value.includes("\r") || value.includes("\n")) return false;
  try {
    new Headers().set("x-mcp", value);
    return true;
  } catch {
    return false;
  }
}
