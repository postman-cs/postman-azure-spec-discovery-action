import type { PostmanRegion } from '@postman-cs/automation-core';
import { resolveTelemetryAccountType } from './credential-identity.js';
import { AccessTokenProvider } from './token-provider.js';
import { resolvePostmanTelemetryEndpoints } from './base-urls.js';

export interface PrepareTelemetryCredentialsOptions {
  postmanApiKey?: string;
  postmanAccessToken?: string;
  postmanRegion?: PostmanRegion;
  apiBaseUrl?: string;
  iapubBaseUrl?: string;
  onToken?: (token: string) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onWarning?: (message: string) => void;
}

export const TELEMETRY_ENRICHMENT_TIMEOUT_MS = 5000;

export interface PreparedTelemetryCredentials {
  provider?: AccessTokenProvider;
  accountType?: string;
}

export function resolveTelemetryTeamId(env: NodeJS.ProcessEnv): string | undefined {
  return String(env.POSTMAN_TEAM_ID ?? '').trim() || undefined;
}

/**
 * Wire AccessTokenProvider for telemetry enrichment. When only a service-account
 * PMAK is present, mint a fresh access token so iapub session identity (and thus
 * telemetry account_type) can still resolve. Mint failures are best-effort: they
 * must not block Azure spec discovery.
 */
export async function prepareTelemetryCredentials(
  options: PrepareTelemetryCredentialsOptions
): Promise<PreparedTelemetryCredentials> {
  const endpoints = resolvePostmanTelemetryEndpoints(options.postmanRegion);
  const apiBaseUrl = options.apiBaseUrl || endpoints.apiBaseUrl;
  const iapubBaseUrl = options.iapubBaseUrl || endpoints.iapubBaseUrl;
  const apiKey = String(options.postmanApiKey || '').trim();
  const accessToken = String(options.postmanAccessToken || '').trim();
  if (!apiKey && !accessToken) {
    return {};
  }

  const abortController = new AbortController();
  const fetchImpl = options.fetchImpl ?? fetch;
  const boundedFetch: typeof fetch = (input, init = {}) =>
    fetchImpl(input, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, abortController.signal])
        : abortController.signal
    });
  const provider = new AccessTokenProvider({
    accessToken,
    apiKey,
    apiBaseUrl,
    onToken: options.onToken,
    fetchImpl: boundedFetch
  });

  const enrichment = (async (): Promise<PreparedTelemetryCredentials> => {
    if (!accessToken && apiKey && provider.canRefresh()) {
      try {
        await provider.refresh();
      } catch (error) {
        options.onWarning?.(`postman: telemetry credential enrichment failed. ${String(error instanceof Error ? error.message : error)}`);
        return { provider };
      }
    }

    const accountType = await resolveTelemetryAccountType(
      provider.current(),
      boundedFetch,
      iapubBaseUrl
    );
    return {
      provider,
      ...(accountType ? { accountType } : {})
    };
  })();
  enrichment.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PreparedTelemetryCredentials>((resolve) => {
    timer = setTimeout(() => {
      abortController.abort();
      resolve({ provider });
    }, options.timeoutMs ?? TELEMETRY_ENRICHMENT_TIMEOUT_MS);
  });

  const result = await Promise.race([enrichment, timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  return result;
}
