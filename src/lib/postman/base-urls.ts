import {
  POSTMAN_ENDPOINTS,
  resolvePostmanEndpoints,
  type PostmanRegion
} from '@postman-cs/automation-core';

export interface PostmanEndpointProfile {
  apiBaseUrl: string;
  iapubBaseUrl: string;
}

export const POSTMAN_ENDPOINT_PROFILES: Record<'prod', PostmanEndpointProfile> = {
  prod: {
    apiBaseUrl: POSTMAN_ENDPOINTS.prod.us.apiBaseUrl,
    iapubBaseUrl: POSTMAN_ENDPOINTS.prod.us.iapubBaseUrl
  }
};

export function resolvePostmanTelemetryEndpoints(
  region: PostmanRegion = 'us'
): PostmanEndpointProfile {
  const endpoints = resolvePostmanEndpoints('prod', region);
  return {
    apiBaseUrl: endpoints.apiBaseUrl,
    iapubBaseUrl: endpoints.iapubBaseUrl
  };
}
