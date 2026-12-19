import { decode, isValid } from 'js-base64';
import dns from 'dns';
import { APP_CONSTANTS } from '@/shared/constants';
import { VlessConfig } from '@/shared/types';
import { logger } from './LoggerService';
import { parseJsonConfigs } from './subscription/jsonParsing';
import {
  HAPP_ENCRYPTED_LINK_ERROR,
  containsHappEncryptedLink,
  extractSupportedLinks,
  parseDirectLinksFromText,
} from './subscription/linkParsing';
import {
  decodeHtmlEntities,
  findBase64Candidates,
  htmlToText,
  looksLikeHtml,
} from './subscription/htmlResponse';
import { redactUrl } from '@/main/utils/redactUrl';
import { isPrivateOrReservedHost } from '@/shared/networkAddresses';
import { isYandexSubscriptionProxy } from '@/shared/subscriptionUrls';
import {
  subscriptionDeviceHeaders,
  subscriptionUserAgent,
} from './subscription/deviceHeaders';
import {
  checkHwidResponse,
  HWID_PROXY_ERROR,
  isPlaceholderSubscriptionServer,
  PLACEHOLDER_SERVERS_ERROR,
} from './subscription/hwidResponse';

export interface SubscriptionFetchOptions {
  sendHwid?: boolean;
}

/** translate.yandex.ru often expects a browser-like client for the full HTML body. */
const YANDEX_TRANSLATE_FETCH_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
};

function isYandexTranslateHost(hostname: string): boolean {
  return hostname === 'translate.yandex.ru';
}

async function fetchWithTimeout(
  url: string,
  ms: number,
  init?: RequestInit,
): Promise<Response> {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (error) {
    // fetch reports the timeout as "This operation was aborted" and every
    // network failure as "fetch failed", with the reason only in `cause`.
    if (ctrl.signal.aborted) {
      throw new Error(
        `Subscription server did not respond within ${ms / 1000}s`,
        { cause: error },
      );
    }
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    if (error instanceof TypeError && typeof code === 'string') {
      throw new Error(`Could not reach the subscription server (${code})`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(id);
  }
}

async function lookupPublicHostAddresses(
  hostname: string,
  timeoutMs = 1000,
): Promise<dns.LookupAddress[] | null> {
  const attempt = async (): Promise<dns.LookupAddress[] | null> => {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      return await Promise.race([
        dns.promises.lookup(hostname, { all: true }),
        timeoutPromise,
      ]);
    } catch {
      return null;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  };

  return (await attempt()) ?? (await attempt());
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  return isPrivateOrReservedHost(hostname);
}

export class SubscriptionService {
  private static readonly MAX_RESPONSE_BODY_LENGTH = 5_000_000;
  private static readonly FETCH_TIMEOUT_MS =
    APP_CONSTANTS.TIMEOUTS.SUBSCRIPTION_FETCH;
  private static readonly MAX_REDIRECTS = 5;

  public extractSupportedLinksFromText(input: string): string[] {
    return extractSupportedLinks(input);
  }

  /** True when the input is a single valid http(s) URL (a remote subscription). */
  private isSingleHttpUrlInput(input: string): boolean {
    const trimmed = input.trim();
    if (!trimmed || /\s/.test(trimmed)) return false;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  public parseDirectLinksFromText(input: string): VlessConfig[] {
    return parseDirectLinksFromText(input);
  }

  private async validateRemoteSubscriptionUrl(rawUrl: string): Promise<URL> {
    if (containsHappEncryptedLink(rawUrl)) {
      throw new Error(HAPP_ENCRYPTED_LINK_ERROR);
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error('Invalid subscription URL');
    }

    // HTTPS only. A subscription response defines the outbound, the transport and
    // (for JSON payloads) parts of the routing that the elevated core will run,
    // so a cleartext fetch lets any on-path attacker choose that configuration.
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Only HTTPS subscription URLs are allowed');
    }

    if (isPrivateOrLoopbackHost(parsedUrl.hostname)) {
      throw new Error('Subscription URL host is not allowed');
    }

    // Resolve and check ALL addresses returned by DNS so a domain cannot mix
    // public and private records to bypass the check (a subset of DNS
    // rebinding). A TOCTOU window between validation and the actual fetch
    // remains possible — `fetchValidatedResponse` re-validates each redirect,
    // but a malicious authoritative DNS could still flip records with TTL=0.
    // For full protection, the fetch agent would need to pin to one of the
    // pre-validated IPs (out of scope here).
    const lookupResults = await lookupPublicHostAddresses(parsedUrl.hostname);

    // Fail closed: when DNS resolution fails or times out we cannot prove the
    // host is public, so refuse the fetch instead of skipping the SSRF check.
    if (!lookupResults) {
      throw new Error(
        'Could not verify the subscription host address (DNS lookup failed or timed out)',
      );
    }
    if (lookupResults.length === 0) {
      throw new Error('Subscription URL did not resolve to any address');
    }
    for (const result of lookupResults) {
      if (isPrivateOrLoopbackHost(result.address)) {
        throw new Error('Subscription URL resolves to a private IP');
      }
    }

    return parsedUrl;
  }

  private async fetchValidatedResponse(
    url: URL,
    deviceHeaders?: Record<string, string>,
  ): Promise<Response> {
    let currentUrl = url;

    for (
      let redirectCount = 0;
      redirectCount <= SubscriptionService.MAX_REDIRECTS;
      redirectCount += 1
    ) {
      const response = await fetchWithTimeout(
        currentUrl.toString(),
        SubscriptionService.FETCH_TIMEOUT_MS,
        {
          headers: {
            ...(isYandexTranslateHost(currentUrl.hostname)
              ? YANDEX_TRANSLATE_FETCH_HEADERS
              : { 'User-Agent': subscriptionUserAgent() }),
            // Never disclose a device identifier to a different origin, including mirrors.
            ...(currentUrl.origin === url.origin &&
            !isYandexSubscriptionProxy(currentUrl.href)
              ? deviceHeaders
              : undefined),
          },
          redirect: 'manual',
        },
      );

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(
            `Redirect response missing Location header: HTTP ${response.status}`,
          );
        }
        currentUrl = await this.validateRemoteSubscriptionUrl(
          new URL(location, currentUrl).toString(),
        );
        continue;
      }

      return response;
    }

    throw new Error(
      `Too many redirects while fetching subscription (max ${SubscriptionService.MAX_REDIRECTS})`,
    );
  }

  public async fetchAndParseDetailed(
    url: string,
    options: SubscriptionFetchOptions = {},
  ): Promise<{ configs: VlessConfig[]; extractedLinks: string[] }> {
    logger.info('SubscriptionService', 'fetchAndParse called', {
      redactedUrl: redactUrl(url),
    });
    try {
      const result = await this.fetchAndParseDetailedUnchecked(url, options);
      if (this.isSingleHttpUrlInput(url)) {
        const configs = result.configs.filter(
          (config) => !isPlaceholderSubscriptionServer(config),
        );
        if (result.configs.length > 0 && configs.length === 0) {
          throw new Error(PLACEHOLDER_SERVERS_ERROR);
        }
        return { ...result, configs };
      }
      return result;
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      logger.error('SubscriptionService', 'fetchAndParse failed', e);
      throw e;
    }
  }

  private async fetchAndParseDetailedUnchecked(
    url: string,
    options: SubscriptionFetchOptions,
  ): Promise<{ configs: VlessConfig[]; extractedLinks: string[] }> {
    // Treat the input as direct links only when it is NOT a single valid
    // http(s) URL — a remote subscription URL may incidentally contain a
    // substring matching the link regex (e.g. in a query parameter) and must
    // still be fetched.
    if (!this.isSingleHttpUrlInput(url)) {
      const directLinksFromInput = this.extractSupportedLinksFromText(url);
      if (directLinksFromInput.length > 0) {
        const directConfigs = this.parseDirectLinksFromText(url);
        logger.info('SubscriptionService', 'Detected direct link input', {
          count: directConfigs.length,
        });
        return {
          configs: directConfigs,
          extractedLinks: directLinksFromInput,
        };
      }
    }

    const validatedUrl = await this.validateRemoteSubscriptionUrl(url);
    const viaProxy = isYandexSubscriptionProxy(validatedUrl.href);
    if (options.sendHwid && viaProxy) throw new Error(HWID_PROXY_ERROR);
    const yandexHtml = isYandexTranslateHost(validatedUrl.hostname);
    if (yandexHtml) {
      logger.info(
        'SubscriptionService',
        'Subscription URL is Yandex Translate; fetching HTML with browser headers',
      );
    }
    const response = await this.fetchValidatedResponse(
      validatedUrl,
      options.sendHwid
        ? await subscriptionDeviceHeaders(validatedUrl)
        : undefined,
    );
    checkHwidResponse(response.headers, options.sendHwid === true, viaProxy);
    if (!response.ok) {
      throw new Error(`Subscription request failed: HTTP ${response.status}`);
    }

    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (
        !Number.isNaN(contentLength) &&
        contentLength > SubscriptionService.MAX_RESPONSE_BODY_LENGTH
      ) {
        throw new Error('Subscription response is too large');
      }
    }

    const rawText = await response.text();
    if (rawText.length > SubscriptionService.MAX_RESPONSE_BODY_LENGTH) {
      throw new Error('Subscription response is too large');
    }
    if (!rawText.trim()) {
      throw new Error('Empty response from subscription URL');
    }

    const trimmed = rawText.trim();
    let body: string | unknown[] | Record<string, unknown>;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        body = JSON.parse(trimmed) as unknown[] | Record<string, unknown>;
      } catch {
        body = rawText;
      }
    } else {
      body = rawText;
    }

    if (Array.isArray(body)) {
      logger.info('SubscriptionService', 'Detected JSON array format', {
        count: body.length,
      });
      return {
        configs: parseJsonConfigs(body),
        extractedLinks: [],
      };
    }

    // Single Xray configuration object (e.g. a full `{ outbounds: [...] }` export).
    // `body` is typed as `string | unknown[] | Record<string, unknown>` — the array case
    // is handled above, so `typeof === 'object'` uniquely identifies the Record branch.
    if (typeof body === 'object') {
      logger.info('SubscriptionService', 'Detected single JSON object format');
      return {
        configs: parseJsonConfigs([body]),
        extractedLinks: [],
      };
    }

    // Reaching here means `body` was not array/object, so it is the raw text response.
    // Mirrors like raw.githack.com and translate.yandex.ru sometimes serve the
    // subscription wrapped in HTML and/or with entity-escaped characters
    // (`&amp;`, `&#61;`, `&amp;amp;`), so normalise before looking for links.
    const rawBody = body.trim();
    const isHtml = yandexHtml || looksLikeHtml(rawBody);
    if (isHtml) {
      logger.info('SubscriptionService', 'Parsing HTML response for links', {
        approxLength: rawBody.length,
        yandexHtml,
      });
    }
    const textBody = isHtml
      ? htmlToText(rawBody).trim()
      : decodeHtmlEntities(rawBody);
    // Visible text first; for HTML also try the raw markup so links that only
    // appear inside attributes (e.g. `href`) are still found.
    const linkSources = isHtml
      ? [textBody, decodeHtmlEntities(rawBody)]
      : [textBody];
    for (const source of linkSources) {
      const directLinksFromBody = this.extractSupportedLinksFromText(source);
      if (directLinksFromBody.length > 0) {
        logger.info(
          'SubscriptionService',
          'Detected direct links in response body',
          {
            count: directLinksFromBody.length,
            yandexHtml,
            isHtml,
          },
        );
        return {
          configs: this.parseDirectLinksFromText(source),
          extractedLinks: directLinksFromBody,
        };
      }
    }

    if (textBody.startsWith('[') || textBody.startsWith('{')) {
      try {
        const parsed = JSON.parse(textBody);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        logger.info('SubscriptionService', 'Detected JSON string format', {
          count: arr.length,
        });
        return {
          configs: parseJsonConfigs(arr),
          extractedLinks: [],
        };
      } catch {
        // Not valid JSON, try base64
      }
    }

    if (isHtml) {
      return this.parseBase64FromHtmlText(textBody);
    }

    const cleanBase64 = textBody.replace(/\s/g, '');
    if (!isValid(cleanBase64)) {
      throw new Error('Invalid Base64 response');
    }
    const decoded = decode(cleanBase64);
    return {
      configs: this.parseBase64(textBody),
      extractedLinks: this.extractSupportedLinksFromText(decoded),
    };
  }

  /** A Base64 subscription rendered inside an HTML page (e.g. in `<pre>`). */
  private parseBase64FromHtmlText(text: string): {
    configs: VlessConfig[];
    extractedLinks: string[];
  } {
    const blocks = findBase64Candidates(text);
    for (const block of blocks) {
      if (!isValid(block)) continue;
      const decoded = decode(block);
      const extractedLinks = this.extractSupportedLinksFromText(decoded);
      if (extractedLinks.length > 0) {
        logger.info('SubscriptionService', 'Detected Base64 inside HTML', {
          count: extractedLinks.length,
        });
        return {
          configs: parseDirectLinksFromText(decoded),
          extractedLinks,
        };
      }
    }
    throw new Error(
      'Subscription URL returned an HTML page without proxy links',
    );
  }

  public async fetchAndParse(
    url: string,
    options?: SubscriptionFetchOptions,
  ): Promise<VlessConfig[]> {
    const result = await this.fetchAndParseDetailed(url, options);
    return result.configs;
  }

  private parseBase64(base64Body: string): VlessConfig[] {
    const cleanBase64 = base64Body.replace(/\s/g, '');
    if (!isValid(cleanBase64)) {
      throw new Error('Invalid Base64 response');
    }

    let decoded: string;
    try {
      decoded = decode(cleanBase64);
      logger.info('SubscriptionService', 'Decoded base64', {
        length: decoded.length,
      });
    } catch (error) {
      const decodeError =
        error instanceof Error ? error : new Error('Base64 decode failed');
      logger.error('SubscriptionService', 'Decode failed', decodeError);
      throw decodeError;
    }

    const configs = parseDirectLinksFromText(decoded);
    logger.info('SubscriptionService', 'Parsed base64 configs', {
      count: configs.length,
    });
    return configs;
  }
}

export const subscriptionService = new SubscriptionService();
