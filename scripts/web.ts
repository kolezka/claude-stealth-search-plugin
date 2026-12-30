#!/usr/bin/env bun
// Self-hosted search and page retrieval, with JSON output.
import { posix } from "node:path";
import { parseArgs } from "node:util";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const ERROR_MESSAGE_LIMIT = 500;
const USER_AGENT = "stealth-search-plugin/0.4.0";

type Json = Record<string, unknown>;

interface Page {
  requested_url: string;
  url: string;
  title: string;
  markdown: string;
  original_chars: number;
  truncated: boolean;
  links: string[];
  reader?: Reader;
}

const READER_MODES = ["auto", "crawl4ai", "browserless"] as const;
type ReaderMode = (typeof READER_MODES)[number];
type Reader = Exclude<ReaderMode, "auto">;

const ENDPOINTS = ["crawl", "stream", "md"] as const;
type Endpoint = (typeof ENDPOINTS)[number];
const MD_FILTERS = ["fit", "raw", "bm25"] as const;
type MdFilter = (typeof MD_FILTERS)[number];

interface PageOptions {
  maxChars: number;
  cssSelector?: string;
  waitFor?: string;
  endpoint: Endpoint;
  filter?: MdFilter;
  query?: string;
  reader?: ReaderMode;
  scope?: string; // The seed URL of a crawl. A page that ends outside it is refused.
}

export class WebError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly context: Json = {},
    readonly details: Json = {},
    readonly httpStatus?: number, // The service's own answer; details.status_code can be the page's.
  ) {
    super(message);
  }
}

class UsageError extends Error {}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return Array.from(value.trim()).slice(0, ERROR_MESSAGE_LIMIT).join("");
}

// Pull the server's own status and message onto the CLI error. Missing fields stay absent.
export function failureDetails(payload: Json, httpStatus?: number): Json {
  const details: Json = {};
  const status = payload.status_code;
  if (typeof status === "number" && Number.isInteger(status)) details.status_code = status;
  else if (httpStatus !== undefined && Number.isInteger(httpStatus)) details.status_code = httpStatus;
  const message = textField(payload.error_message) ?? textField(payload.error) ?? textField(payload.detail);
  if (message) details.error_message = message;
  return details;
}

function described(error: WebError): string {
  let text = error.code + ": " + error.message;
  if (typeof error.details.status_code === "number") text += "; status_code " + error.details.status_code;
  if (typeof error.details.error_message === "string") text += "; " + error.details.error_message;
  return text;
}

export function validUrl(value: unknown, code = "invalid_url"): string {
  const fail = () =>
    new WebError(code, "Expected an absolute HTTP(S) URL without credentials, whitespace or an invalid port.");
  if (typeof value !== "string" || !value || /[\s\x00-\x1f\\]/.test(value)) throw fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw fail();
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) throw fail();
  url.hash = "";
  return url.href;
}

function endpoint(name: string): string {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) throw new WebError("configuration_error", "Set " + name + " in the environment.");
  const value = validUrl(raw, "configuration_error");
  if (new URL(value).search) throw new WebError("configuration_error", name + " must be a base URL without a query.");
  return value.replace(/\/+$/, "");
}

async function readCapped(response: Response, service: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw new WebError("response_too_large", service + " exceeded the 8 MiB response limit.");
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

async function request(url: string, service: string, token?: string, data?: unknown): Promise<Uint8Array> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (token !== undefined) headers.Authorization = "Bearer " + token;
  let body: string | undefined;
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(data);
  }
  try {
    // Redirects are refused so the Bearer token cannot be forwarded to another host.
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      let payload: Json = {};
      try {
        const raw = await readCapped(response, service);
        const text = new TextDecoder("utf-8", { fatal: false }).decode(raw).trim();
        if (text) {
          const decoded = JSON.parse(text);
          if (isObject(decoded)) payload = decoded;
        }
      } catch (error) {
        if (error instanceof WebError) throw error;
      }
      throw new WebError(
        "http_error",
        service + " returned HTTP " + response.status + ". Redirects are not followed; check the endpoint and credentials.",
        {},
        failureDetails(payload, response.status),
        response.status,
      );
    }
    return await readCapped(response, service);
  } catch (error) {
    if (error instanceof WebError) throw error;
    throw new WebError("transport_error", service + " could not be reached or timed out.");
  }
}

function decodeObject(raw: Uint8Array | string, service: string): Json {
  let decoded: unknown;
  try {
    decoded = JSON.parse(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new WebError("invalid_response", service + " returned invalid JSON.");
  }
  if (!isObject(decoded)) throw new WebError("invalid_response", service + " must return a JSON object.");
  return decoded;
}

async function requestJson(url: string, service: string, token?: string, data?: unknown): Promise<Json> {
  return decodeObject(await request(url, service, token, data), service);
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function plainText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[a-zA-Z][^>]*>|<![^>]*>|<\?[^>]*>/g, "")
    .replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
      if (entity[0] !== "#") return NAMED_ENTITIES[entity] ?? match;
      const point = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    });
}

async function search(base: string, query: string, limit: number): Promise<Json> {
  const response = await requestJson(base + "/search?" + new URLSearchParams({ q: query, format: "json" }), "SearXNG");
  if (!Array.isArray(response.results)) throw new WebError("invalid_response", "SearXNG results must be an array.");
  const failures = response.unresponsive_engines === undefined ? [] : response.unresponsive_engines;
  if (
    !Array.isArray(failures) ||
    failures.some((item) => !Array.isArray(item) || item.length !== 2 || !item.every((part) => typeof part === "string"))
  ) {
    throw new WebError("invalid_response", "SearXNG engine warnings are malformed.");
  }
  const warnings = (failures as [string, string][]).map(([engine, error]) => "SearXNG " + engine + ": " + error);
  const results: Json[] = [];
  const seen = new Set<string>();
  for (const item of response.results) {
    if (!isObject(item) || !["url", "title", "content"].every((key) => typeof item[key] === "string")) {
      throw new WebError("invalid_response", "SearXNG result fields must be strings.");
    }
    const url = validUrl(item.url, "invalid_response");
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({ url, title: item.title, snippet: plainText(item.content as string) });
  }
  if (!results.length && warnings.length) {
    throw new WebError("search_unavailable", "SearXNG returned no results and reported engine failures.", { warnings });
  }
  return { ok: true, query, results: results.slice(0, limit), warnings };
}

function crawlCredentials(): [string, string] {
  const base = endpoint("CRAWL4AI_API_URL");
  const token = (process.env.CRAWL4AI_API_TOKEN ?? "").trim();
  if (!token || /[^\x20-\x7e]/.test(token)) {
    throw new WebError("configuration_error", "Set a nonempty ASCII CRAWL4AI_API_TOKEN without control characters.");
  }
  return [base, token];
}

// The token is optional because a Browserless on a private network may run without one.
function browserlessCredentials(): [string, string | undefined] {
  const base = endpoint("BROWSERLESS_API_URL");
  const token = (process.env.BROWSERLESS_API_TOKEN ?? "").trim();
  if (/[^\x20-\x7e]/.test(token)) {
    throw new WebError("configuration_error", "BROWSERLESS_API_TOKEN must be ASCII without control characters.");
  }
  return [base, token || undefined];
}

// Browserless /function runs this module in Chrome. The page becomes Markdown inside the
// browser, so the plugin needs no HTML parser. String.raw keeps the escapes for the browser.
const BROWSERLESS_FUNCTION = String.raw`
const toMarkdown = (selector) => {
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { title: document.title, markdown: "", links: [] };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME", "OBJECT", "HEAD", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "NAV", "ASIDE", "FIGURE", "FIGCAPTION", "DL", "DT", "DD", "FORM", "FIELDSET", "DETAILS", "SUMMARY", "ADDRESS"]);
  const fence = "\x60\x60\x60";
  const blocks = [];
  const hidden = (el) => {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const style = getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden";
  };
  const children = (el) => Array.from(el.childNodes, walk).join("");
  // Code inside a list, quote or table is restored early; \u0002 and \u0003 keep its spaces and tabs.
  const nested = (text) =>
    text.replace(/\u0000(\d+)\u0000/g, (_, index) => blocks[Number(index)].replace(/ /g, "\u0002").replace(/\t/g, "\u0003"));
  // Keep the spaces around inline markup that trim() would drop.
  const wrap = (el, open, close) => {
    const raw = children(el);
    const text = raw.trim();
    if (!text) return raw.replace(/\S/g, "");
    return (/^\s/.test(raw) ? " " : "") + open + text + close + (/\s$/.test(raw) ? " " : "");
  };
  const code = (text) => {
    const ticks = text.includes("\x60") ? "\x60\x60" : "\x60";
    return ticks + text + ticks;
  };
  const list = (el) => {
    let index = Number(el.getAttribute("start") || 1);
    const lines = [];
    for (const item of el.children) {
      if (item.tagName !== "LI" || hidden(item)) continue;
      const marker = el.tagName === "OL" ? index++ + ". " : "- ";
      const body = nested(children(item).trim().replace(/\n{2,}/g, "\n"));
      // \u0001 marks indentation that whitespace cleanup must keep.
      lines.push(marker + body.split("\n").join("\n" + "\u0001".repeat(marker.length)));
    }
    return "\n\n" + lines.join("\n") + "\n\n";
  };
  const table = (el) => {
    const rows = Array.from(el.rows, (row) =>
      Array.from(row.cells, (cell) => nested(children(cell)).trim().replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|")),
    ).filter((row) => row.length);
    if (!rows.length) return "";
    const width = Math.max(...rows.map((row) => row.length));
    const line = (row) => "| " + [...row, ...Array(width - row.length).fill("")].join(" | ") + " |";
    return "\n\n" + [line(rows[0]), "|" + " --- |".repeat(width), ...rows.slice(1).map(line)].join("\n") + "\n\n";
  };
  function walk(node) {
    if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, " ");
    if (node.nodeType !== 1) return "";
    const el = node;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag) || hidden(el)) return "";
    if (/^H[1-6]$/.test(tag)) return "\n\n" + "#".repeat(Number(tag[1])) + " " + children(el).trim() + "\n\n";
    switch (tag) {
      case "BR": return "\n";
      case "HR": return "\n\n---\n\n";
      case "PRE": {
        const language = ((el.querySelector("code") || el).className.match(/language-(\S+)/) || [])[1] || "";
        // Code blocks become placeholders so whitespace cleanup cannot touch them.
        blocks.push(fence + language + "\n" + el.textContent.replace(/\n$/, "") + "\n" + fence);
        return "\n\n\u0000" + (blocks.length - 1) + "\u0000\n\n";
      }
      case "CODE": return code(el.textContent);
      case "STRONG": case "B": return wrap(el, "**", "**");
      case "EM": case "I": return wrap(el, "_", "_");
      case "A": return /^https?:/.test(el.href) ? wrap(el, "[", "](" + el.href + ")") : children(el);
      case "IMG": return el.alt ? "![" + el.alt.replace(/\s+/g, " ") + "]" : "";
      case "UL": case "OL": return list(el);
      case "TABLE": return table(el);
      case "BLOCKQUOTE":
        return "\n\n" + nested(children(el).trim()).split("\n").map((line) => "> " + line).join("\n") + "\n\n";
      default: return BLOCK.has(tag) ? "\n\n" + children(el) + "\n\n" : children(el);
    }
  }
  const markdown = walk(root)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\u0001/g, " ")
    .replace(/\u0000(\d+)\u0000/g, (_, index) => blocks[Number(index)])
    .replace(/\u0002/g, " ")
    .replace(/\u0003/g, "\t")
    .trim();
  const links = Array.from(root.querySelectorAll("a[href]"), (a) => a.href);
  return { title: document.title, markdown, links };
};

export default async ({ page, context }) => {
  // 25 s load, 5 s idle and 20 s wait stay under the CLI's 60 s request timeout.
  const response = await page.goto(context.url, { waitUntil: "domcontentloaded", timeout: 25000 });
  if (!response) throw new Error("navigation returned no response");
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => {});
  if (context.waitFor) {
    const js = context.waitFor.startsWith("js:");
    const value = context.waitFor.replace(/^(css|js):/, "");
    // Crawl4AI accepts "js:() => ..."; a function source must be called, not just evaluated.
    const isFunction = /^\s*(async\s+)?(function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/.test(value);
    if (js) await page.waitForFunction(isFunction ? "(" + value + ")()" : value, { timeout: 20000 });
    else await page.waitForSelector(value, { timeout: 20000 });
  }
  const result = await page.evaluate(toMarkdown, context.cssSelector || null);
  return { data: { status: response.status(), url: page.url(), ...result }, type: "application/json" };
};
`;

async function browserlessPage(base: string, token: string | undefined, url: string, options: PageOptions): Promise<Page> {
  const context = { url, cssSelector: options.cssSelector ?? null, waitFor: options.waitFor ?? null };
  let response = await requestJson(base + "/function", "Browserless", token, { code: BROWSERLESS_FUNCTION, context });
  if (response.type === "application/json" && isObject(response.data)) response = response.data;
  const status = response.status;
  if (!Number.isInteger(status) || typeof response.url !== "string" || typeof response.markdown !== "string") {
    throw new WebError("invalid_response", "Browserless returned a malformed page.");
  }
  if ((status as number) < 200 || (status as number) >= 300) {
    throw new WebError("crawl_failed", "Browserless loaded the page with HTTP " + status + ".", {}, { status_code: status });
  }
  if (!response.markdown.trim()) throw new WebError("empty_content", "Browserless returned no meaningful Markdown.");
  const finalUrl = validUrl(response.url, "invalid_response");
  if (response.title !== undefined && typeof response.title !== "string") {
    throw new WebError("invalid_response", "Browserless page title is malformed.");
  }
  if (!Array.isArray(response.links) || !response.links.every((href) => typeof href === "string")) {
    throw new WebError("invalid_response", "Browserless page links must be strings.");
  }
  const links = [...new Set(response.links.flatMap((href) => {
    try {
      return [validUrl(href)];
    } catch {
      return []; // Mail, script and credential-bearing links are not crawl targets.
    }
  }))];
  return toPage(url, finalUrl, (response.title as string | undefined) ?? "", response.markdown, links, options);
}

// Errors that say the Crawl4AI service is unusable, not that one page failed.
const SERVICE_FAILURES = new Set(["configuration_error", "transport_error", "http_error"]);

// A 400 rejects this one request (a blocked URL, a refused option), and /md answers 502 when it could
// not read the page. The next page can still work.
function serviceFailed(error: WebError, endpoint: Endpoint): boolean {
  const status = error.httpStatus;
  return SERVICE_FAILURES.has(error.code) && status !== 400 && !(endpoint === "md" && status === 502);
}

// Reads pages with the configured reader. In auto mode Browserless covers for Crawl4AI,
// and every switch is recorded in warnings and in the page's reader field.
class PageReader {
  private crawl4ai?: [string, string];
  private browserless?: [string, string | undefined];
  private crawl4aiDown?: WebError;

  constructor(
    readonly mode: ReaderMode,
    private readonly warnings: string[],
  ) {
    if (mode === "browserless") {
      this.browserless = browserlessCredentials();
      return;
    }
    if (mode === "auto" && (process.env.BROWSERLESS_API_URL ?? "").trim()) this.browserless = browserlessCredentials();
    try {
      this.crawl4ai = crawlCredentials();
    } catch (error) {
      if (!(error instanceof WebError) || !this.browserless) throw error;
      this.fallback(error, "Crawl4AI is not configured (" + error.message + ")");
    }
  }

  private fallback(error: WebError, reason: string) {
    this.crawl4aiDown = error;
    this.warnings.push(reason + "; Browserless reads the pages instead.");
  }

  async read(url: string, options: PageOptions): Promise<Page> {
    // Crawl4AI 0.9.5 and later refuse JavaScript waits from API clients.
    if (this.crawl4ai && !this.crawl4aiDown && options.waitFor?.startsWith("js:")) {
      const error = new WebError("invalid_input", "Crawl4AI does not accept --wait-for js: from API clients. Use css:SELECTOR, or read with Browserless.");
      if (!this.browserless) throw error;
      this.fallback(error, "Crawl4AI does not accept --wait-for js:");
    }
    let failure = this.crawl4aiDown;
    if (this.crawl4ai && !this.crawl4aiDown) {
      try {
        return { ...(await fetchPage(this.crawl4ai[0], this.crawl4ai[1], url, options)), reader: "crawl4ai" };
      } catch (error) {
        if (!(error instanceof WebError) || !this.browserless || error.code === "out_of_scope") throw error;
        failure = error;
        if (serviceFailed(error, options.endpoint)) {
          this.fallback(error, "Crawl4AI failed (" + described(error) + ")");
        } else {
          this.warnings.push("Crawl4AI could not read " + url + " (" + described(error) + "); trying Browserless instead.");
        }
      }
    }
    if (failure && options.endpoint !== "crawl" && !this.warnings.some((item) => item.startsWith("Browserless ignores"))) {
      this.warnings.push("Browserless ignores --endpoint " + options.endpoint + ", --filter and --query.");
    }
    try {
      return { ...(await browserlessPage(this.browserless![0], this.browserless![1], url, options)), reader: "browserless" };
    } catch (error) {
      if (error instanceof WebError && failure) {
        error.context.fallback_from = { reader: "crawl4ai", code: failure.code, message: failure.message, ...failure.details };
      }
      throw error;
    }
  }
}

function readerMode(flag: ReaderMode | undefined): ReaderMode {
  if (flag) return flag;
  const value = (process.env.STEALTH_SEARCH_READER ?? "").trim() || "auto";
  if (!READER_MODES.includes(value as ReaderMode)) {
    throw new WebError("configuration_error", "STEALTH_SEARCH_READER must be one of " + READER_MODES.join(", ") + ".");
  }
  return value as ReaderMode;
}

// 0.9.5 rejects simulate_user, override_navigator and magic from API clients.
// No user_agent_mode: "random" claims old Chrome versions on Windows, while the server's default
// User-Agent matches the Chromium that really runs.
const STEALTH_BROWSER: Json = {
  type: "BrowserConfig",
  params: {
    enable_stealth: true,
    viewport_width: 1920,
    viewport_height: 1080,
  },
};

function crawlRequest(url: string, options: PageOptions): Json {
  // The server's default page load limit is 60 s, the same as the request timeout. 30 s (as for
  // Browserless) plus the 20 s wait below lets the server report a slow page itself.
  const params: Json = { page_timeout: 30_000 };
  if (options.cssSelector) params.css_selector = options.cssSelector;
  if (options.waitFor) {
    params.wait_for = options.waitFor;
    params.wait_for_timeout = 20_000;
  }
  return { urls: [url], browser_config: STEALTH_BROWSER, crawler_config: { type: "CrawlerRunConfig", params } };
}

async function crawlBatch(base: string, token: string, url: string, options: PageOptions): Promise<Json> {
  const response = await requestJson(base + "/crawl", "Crawl4AI", token, crawlRequest(url, options));
  const results = response.results;
  if (response.success !== true || !Array.isArray(results) || results.length !== 1 || !isObject(results[0])) {
    throw new WebError("invalid_response", "Crawl4AI must return one successful page for the requested URL.");
  }
  return results[0];
}

// /crawl/stream sends one JSON object per line and ends with {"status": "completed"}.
async function crawlStream(base: string, token: string, url: string, options: PageOptions): Promise<Json> {
  const raw = await request(base + "/crawl/stream", "Crawl4AI stream", token, crawlRequest(url, options));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new WebError("invalid_response", "Crawl4AI stream returned invalid UTF-8.");
  }
  const results: Json[] = [];
  let completed = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (completed) throw new WebError("invalid_response", "Crawl4AI stream sent data after its completion marker.");
    const item = decodeObject(line, "Crawl4AI stream");
    if (item.status === "completed") completed = true;
    else if (item.status === "error" || item.error !== undefined) {
      throw new WebError("crawl_failed", "Crawl4AI stream reported an error for the page.", {}, failureDetails(item));
    } else if (item.status === undefined) results.push(item);
  }
  if (!completed) throw new WebError("invalid_response", "Crawl4AI stream ended without a completion marker.");
  if (results.length !== 1) throw new WebError("invalid_response", "Crawl4AI stream must return one page for the requested URL.");
  return results[0]!;
}

async function markdownPage(base: string, token: string, url: string, options: PageOptions): Promise<Page> {
  const body: Json = { url, f: options.filter ?? "fit" };
  if (options.query !== undefined) body.q = options.query;
  const response = await requestJson(base + "/md", "Crawl4AI", token, body);
  if (response.success !== true) throw new WebError("crawl_failed", "Crawl4AI /md reported an unsuccessful page.", {}, failureDetails(response));
  const markdown = response.markdown;
  if (typeof markdown !== "string" || !markdown.trim()) {
    const hint = options.filter === "bm25" ? " Nothing on the page may match --query." : "";
    throw new WebError("empty_content", "Crawl4AI /md returned no meaningful Markdown." + hint);
  }
  return toPage(url, validUrl(response.url, "invalid_response"), "", markdown, [], options);
}

function toPage(requestedUrl: string, url: string, title: string, markdown: string, links: string[], options: PageOptions): Page {
  // Count code points, not UTF-16 units, so truncation never splits a character.
  const chars = Array.from(markdown);
  return {
    requested_url: requestedUrl,
    url,
    title,
    markdown: chars.slice(0, options.maxChars).join(""),
    original_chars: chars.length,
    truncated: chars.length > options.maxChars,
    links,
  };
}

async function fetchPage(base: string, token: string, url: string, options: PageOptions): Promise<Page> {
  if (options.endpoint === "md") return markdownPage(base, token, url, options);
  const result = options.endpoint === "stream" ? await crawlStream(base, token, url, options) : await crawlBatch(base, token, url, options);
  // Checked before the status, so a failed page outside the scope does not reach the fallback.
  if (options.scope && typeof result.redirected_url === "string" && /^https?:/i.test(result.redirected_url)) {
    requireScope(options.scope, validUrl(result.redirected_url, "invalid_response"));
  }
  // After a redirect status_code is the first hop (301) and redirected_status_code the page itself.
  const status = result.redirected_status_code ?? result.status_code;
  if (
    result.success !== true ||
    (status !== undefined && status !== null && (!Number.isInteger(status) || (status as number) < 200 || (status as number) >= 300))
  ) {
    throw new WebError("crawl_failed", "Crawl4AI reported an unsuccessful page.", {}, failureDetails({ ...result, status_code: status }));
  }
  const returnedUrl = validUrl(result.url, "invalid_response");
  const final = result.redirected_url;
  const finalUrl = final === undefined || final === null ? returnedUrl : validUrl(final, "invalid_response");
  const rawMarkdown = isObject(result.markdown) ? result.markdown.raw_markdown : result.markdown;
  if (typeof rawMarkdown !== "string" || !rawMarkdown.trim()) {
    throw new WebError("invalid_response", "Crawl4AI returned no meaningful Markdown.");
  }
  const metadata = result.metadata === undefined || result.metadata === null ? {} : result.metadata;
  // A page without a title has title null.
  const title = isObject(metadata) ? metadata.title ?? "" : undefined;
  if (typeof title !== "string") throw new WebError("invalid_response", "Crawl4AI page metadata is malformed.");
  const linkGroups = result.links;
  if (!isObject(linkGroups)) throw new WebError("invalid_response", "Crawl4AI page links must be an object.");
  const links: string[] = [];
  const seen = new Set<string>();
  for (const group of ["internal", "external"]) {
    const items = linkGroups[group] === undefined ? [] : linkGroups[group];
    if (!Array.isArray(items)) throw new WebError("invalid_response", "Crawl4AI link groups must be arrays.");
    for (const item of items) {
      if (!isObject(item) || typeof item.href !== "string") {
        throw new WebError("invalid_response", "Crawl4AI links must include a string href.");
      }
      let href: string;
      try {
        href = validUrl(new URL(item.href, finalUrl).href);
      } catch {
        continue; // Mail, script and credential-bearing links are not crawl targets.
      }
      if (!seen.has(href)) {
        links.push(href);
        seen.add(href);
      }
    }
  }
  return toPage(url, finalUrl, title, rawMarkdown, links, options);
}

function scopeKey(value: string): [string, string] {
  const url = new URL(value);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let path: string;
  try {
    path = decodeURIComponent(url.pathname || "/");
  } catch {
    path = url.pathname || "/";
  }
  path = posix.normalize(path);
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return [url.protocol + "//" + url.hostname + ":" + port, path];
}

export function inScope(seed: string, candidate: string): boolean {
  const [origin, path] = scopeKey(seed);
  const [candidateOrigin, candidatePath] = scopeKey(candidate);
  return (
    origin === candidateOrigin &&
    (path === "/" || candidatePath === path || candidatePath.startsWith(path.replace(/\/+$/, "") + "/"))
  );
}

function requireScope(seed: string, url: string) {
  if (!inScope(seed, url)) throw new WebError("out_of_scope", "Crawled page redirected outside the seed origin or path subtree.");
}

async function crawl(reader: PageReader, seed: string, options: PageOptions & { maxPages: number; maxDepth: number }, warnings: string[]): Promise<Json> {
  const queue: [string, number][] = [[seed, 0]];
  const seen = new Set([seed]);
  const pages: Page[] = [];
  let limited = false;
  while (queue.length && pages.length < options.maxPages) {
    const [url, depth] = queue.shift()!;
    let current: Page;
    try {
      current = await reader.read(url, { ...options, scope: seed });
      requireScope(seed, current.url);
    } catch (error) {
      if (error instanceof WebError) Object.assign(error.context, { pages, warnings, complete: false });
      throw error;
    }
    pages.push(current);
    for (const link of current.links) {
      if (seen.has(link) || !inScope(seed, link)) continue;
      if (depth === options.maxDepth) {
        limited = true;
        continue;
      }
      seen.add(link);
      queue.push([link, depth + 1]);
    }
  }
  limited ||= queue.length > 0;
  if (limited) warnings.push("Crawl stopped at the configured page or depth limit; this is not a complete site archive.");
  return { ok: true, pages, complete: !limited, warnings };
}

const COMMANDS = ["search", "research", "fetch", "crawl"] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `usage: web.ts {search,research,fetch,crawl} ...

  search QUERY [--limit 1-20 (default 5)]
  research QUERY [--limit 1-20 (default 3)] [page options]
  fetch URL [URL ...] [page options]
  crawl URL [--max-pages 1-100 (default 5)] [--max-depth 0-10 (default 1)] [page options]

page options:
  --reader auto|crawl4ai|browserless (default STEALTH_SEARCH_READER, else auto:
      Crawl4AI first, Browserless as fallback when BROWSERLESS_API_URL is set)
  --endpoint crawl|stream|md (default crawl; crawl command: crawl|stream; Crawl4AI only)
  --max-chars 1-200000 (default 16000)
  --css-selector SELECTOR   (crawl and stream only)
  --wait-for css:SELECTOR   (crawl and stream only; js:EXPRESSION needs Browserless)
  --filter fit|raw|bm25 (md only, default fit), --query TEXT (md with bm25)`;

function boundedInteger(name: string, value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  const number = /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : NaN;
  if (Number.isInteger(number) && number >= minimum && number <= maximum) return number;
  throw new UsageError("argument --" + name + ": must be between " + minimum + " and " + maximum);
}

interface Args extends PageOptions {
  command: Command;
  positionals: string[];
  limit: number;
  maxPages: number;
  maxDepth: number;
}

export function parseCommandLine(argv: string[]): Args | "help" {
  if (argv[0] === "-h" || argv[0] === "--help") return "help";
  const command = argv[0] as Command;
  if (!COMMANDS.includes(command)) throw new UsageError("choose a command: " + COMMANDS.join(", "));
  const options: Record<string, { type: "string" | "boolean"; short?: string }> = { help: { type: "boolean", short: "h" } };
  if (command === "search" || command === "research") options.limit = { type: "string" };
  if (command !== "search") {
    options.reader = { type: "string" };
    options.endpoint = { type: "string" };
    options.filter = { type: "string" };
    options.query = { type: "string" };
    options["max-chars"] = { type: "string" };
    options["css-selector"] = { type: "string" };
    options["wait-for"] = { type: "string" };
  }
  if (command === "crawl") {
    options["max-pages"] = { type: "string" };
    options["max-depth"] = { type: "string" };
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) return "help";
  const positionals = parsed.positionals;
  if (command === "fetch" ? positionals.length < 1 : positionals.length !== 1) {
    throw new UsageError(
      command === "fetch" ? "fetch needs at least one URL" : command + " needs exactly one argument",
    );
  }
  const text = (name: string) => values[name] as string | undefined;
  const endpoint = (text("endpoint") ?? "crawl") as Endpoint;
  if (!ENDPOINTS.includes(endpoint)) throw new UsageError("argument --endpoint: choose " + ENDPOINTS.join(", "));
  const reader = text("reader") as ReaderMode | undefined;
  if (reader !== undefined && !READER_MODES.includes(reader)) throw new UsageError("argument --reader: choose " + READER_MODES.join(", "));
  if (reader === "browserless" && endpoint !== "crawl") throw new UsageError("--endpoint " + endpoint + " needs Crawl4AI, not --reader browserless");
  const filter = text("filter") as MdFilter | undefined;
  const query = text("query");
  if (endpoint === "md") {
    if (command === "crawl") throw new UsageError("crawl cannot use --endpoint md: /md returns no links to follow");
    if (text("css-selector") !== undefined || text("wait-for") !== undefined) {
      throw new UsageError("--css-selector and --wait-for are not supported by --endpoint md");
    }
    if (filter !== undefined && !MD_FILTERS.includes(filter)) throw new UsageError("argument --filter: choose " + MD_FILTERS.join(", "));
    if (query !== undefined && filter !== "bm25") throw new UsageError("--query needs --filter bm25");
  } else if (filter !== undefined || query !== undefined) {
    throw new UsageError("--filter and --query need --endpoint md");
  }
  return {
    command,
    positionals,
    limit: boundedInteger("limit", text("limit"), command === "search" ? 5 : 3, 1, 20),
    maxChars: boundedInteger("max-chars", text("max-chars"), 16000, 1, 200000),
    maxPages: boundedInteger("max-pages", text("max-pages"), 5, 1, 100),
    maxDepth: boundedInteger("max-depth", text("max-depth"), 1, 0, 10),
    cssSelector: text("css-selector"),
    waitFor: text("wait-for")?.trim(),
    endpoint,
    filter,
    query,
    reader,
  };
}

async function run(args: Args): Promise<Json> {
  const searchBase = args.command === "search" || args.command === "research" ? endpoint("SEARXNG_URL") : undefined;
  const query = args.positionals[0]!;
  if (args.command === "search") {
    if (!query.trim()) throw new WebError("invalid_query", "Search query must not be empty.");
    return search(searchBase!, query, args.limit);
  }
  const mode = readerMode(args.reader);
  if (mode === "browserless" && args.endpoint !== "crawl") {
    throw new WebError("invalid_input", "--endpoint " + args.endpoint + " needs Crawl4AI; the Browserless reader has only the default endpoint.");
  }
  const warnings: string[] = [];
  const reader = new PageReader(mode, warnings);
  if (args.command === "crawl") return crawl(reader, validUrl(query), args, warnings);
  let output: Json;
  let urls: string[];
  if (args.command === "research") {
    if (!query.trim()) throw new WebError("invalid_query", "Search query must not be empty.");
    output = await search(searchBase!, query, args.limit);
    urls = (output.results as Json[]).map((item) => item.url as string);
    warnings.unshift(...(output.warnings as string[]));
    output.warnings = warnings;
  } else {
    output = { ok: true, warnings };
    if (args.positionals.length > 20) throw new WebError("invalid_input", "Fetch accepts at most 20 URLs per invocation.");
    urls = [...new Set(args.positionals.map((url) => validUrl(url)))];
  }
  const pages: Page[] = [];
  output.pages = pages;
  for (const url of urls) {
    try {
      pages.push(await reader.read(url, args));
    } catch (error) {
      if (error instanceof WebError) Object.assign(error.context, { pages, warnings: output.warnings, complete: false });
      throw error;
    }
  }
  return output;
}

async function main(): Promise<number> {
  let args: Args | "help";
  try {
    args = parseCommandLine(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(USAGE + "\nweb.ts: error: " + error.message);
    return 2;
  }
  if (args === "help") {
    console.log(USAGE);
    return 0;
  }
  let output: Json;
  let status = 0;
  try {
    output = await run(args);
  } catch (error) {
    if (!(error instanceof WebError)) throw error;
    output = { ok: false, error: { code: error.code, message: error.message, ...error.details }, ...error.context };
    status = 1;
  }
  let serialized = JSON.stringify(output);
  for (const name of ["CRAWL4AI_API_TOKEN", "BROWSERLESS_API_TOKEN"]) {
    const token = (process.env[name] ?? "").trim();
    if (token) serialized = serialized.replaceAll(token, "<REDACTED>");
  }
  console.log(serialized);
  return status;
}

if (import.meta.main) process.exitCode = await main();
