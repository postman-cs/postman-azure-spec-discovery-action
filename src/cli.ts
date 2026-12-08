import { realpathSync } from 'node:fs';
import path from 'node:path';

import { actionSink, createLogger, createTelemetryContext, parsePostmanRegion } from '@postman-cs/automation-core';

import { resolveActionVersion } from './action-version.js';
import {
  ApimSdkClient,
  AppServiceSdkClient,
  AppServiceRuntimeSdkClient,
  CustomApisSdkClient,
  LogicWorkflowsSdkClient,
  LogicAppsNativeSdkClient,
  createAzureCredential,
  ResourceGraphSdkClient,
  SubscriptionsSdkClient,
  TemplateSpecsSdkClient,
  EventGridSdkClient,
  ServiceBusSdkClient,
  FunctionsSdkClient,
  SourceControlSdkClient
} from './lib/azure/clients.js';
import { ApiCenterSdkClient } from './lib/azure/api-center-client.js';
import { formatUserSafeError, sanitizeLogMessage } from './lib/logging/sanitize.js';
import { prepareTelemetryCredentials, resolveTelemetryTeamId } from './lib/postman/telemetry-credentials.js';
import { writeFileWithinRoot } from './lib/utils/resolve-path-within-root.js';
import { defaultWriteSpecFile, execute, getInput, resolveInputs, type AzureDependencies, type ReporterLike } from './runtime.js';

interface CliConfig {
  inputEnv: NodeJS.ProcessEnv;
  resultJsonPath: string;
  dotenvPath?: string;
}

export type ParsedCliArgs =
  | { kind: 'help' }
  | { kind: 'version' }
  | ({ kind: 'run' } & CliConfig);

export interface CliRuntime {
  env?: NodeJS.ProcessEnv;
  writeStdout?: (chunk: string) => void;
  dependencies?: Omit<AzureDependencies, 'core'>;
}

class ConsoleReporter implements ReporterLike {
  public async group<T>(name: string, fn: () => Promise<T>): Promise<T> {
    console.error(`[group] ${name}`);
    return await fn();
  }

  public info(message: string): void {
    console.error(message);
  }

  // Diagnostics stay on stderr so the result JSON on stdout remains parseable.
  // Whether they are emitted at all is the logger's level decision, driven by
  // POSTMAN_ACTIONS_LOG_LEVEL / RUNNER_DEBUG.
  public debug(message: string): void {
    console.error(sanitizeLogMessage(message));
  }

  public warning(message: string): void {
    console.error(`warning: ${sanitizeLogMessage(message)}`);
  }

  public error(message: string): void {
    console.error(`error: ${sanitizeLogMessage(message)}`);
  }
}

const CLI_INPUT_NAMES = [
  'mode',
  'subscription-id',
  'subscription-ids-json',
  'resource-group',
  'api-id',
  'environment',
  'gateway-id',
  'api-version',
  'api-revision',
  'api-center-definition-id',
  'repo-url',
  'repo-slug',
  'git-provider',
  'ref',
  'sha',
  'repo-root',
  'expected-service-name',
  'expected-api-ids-json',
  'api-filter',
  'service-mapping-json',
  'repo-tag-keys-json',
  'output-dir',
  'max-candidates',
  'dry-run',
  'preflight-checks',
  'preflight-permission-probe',
  'request-timeout-ms',
  'max-attempts',
  'postman-api-key',
  'postman-access-token',
  'postman-region',
  'enable-logic-apps-list-swagger',
  'require-logic-apps-native-swagger',
  'enable-app-service-scm-spec-fetch',
  'enable-functions-openapi-extension',
  'enable-runtime-declared-spec-routes',
  'runtime-declared-spec-targets-json'
] as const;

const META_OPTIONS = new Set(['result-json', 'dotenv-path', 'help', 'version']);

const KNOWN_OPTIONS = new Set<string>([...CLI_INPUT_NAMES, ...META_OPTIONS]);

function normalizeCliFlag(name: string): string {
  return `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
}

function printHelp(writeStdout: (chunk: string) => void): void {
  const inputOptions = CLI_INPUT_NAMES.map((name) => `  --${name} <value>`).join('\n');
  writeStdout(`Usage: postman-azure-spec-discovery [options]

Discover Azure-hosted API specs and emit JSON / dotenv artifacts for downstream
Postman onboarding steps.

Options mirror action inputs as --kebab-case flags. Every discovery option expects a value:

${inputOptions}

Meta options:

  --result-json <path>   Write the full result JSON (default: postman-azure-spec-discovery-result.json)
  --dotenv-path <path>   Optional dotenv export for downstream jobs
  --help                 Show this help text and exit
  --version              Print the package version and exit
`);
}

function printVersion(writeStdout: (chunk: string) => void): void {
  writeStdout(`${resolveActionVersion()}\n`);
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  const inputEnv: NodeJS.ProcessEnv = { ...env };
  const seen = new Set<string>();
  let command: 'run' | 'help' | 'version' = 'run';
  let resultJsonPath = normalizeInputish(env.INPUT_RESULT_JSON) ?? 'postman-azure-spec-discovery-result.json';
  let dotenvPath = normalizeInputish(env.INPUT_DOTENV_PATH);

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) {
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    const raw = token.slice(2);
    const equalsIndex = raw.indexOf('=');
    const optionName = equalsIndex >= 0 ? raw.slice(0, equalsIndex) : raw;

    if (!optionName || !KNOWN_OPTIONS.has(optionName)) {
      throw new Error(`Unknown option: --${optionName || raw}`);
    }

    if (seen.has(optionName)) {
      throw new Error(`Duplicate option: --${optionName}`);
    }
    seen.add(optionName);

    if (optionName === 'help' || optionName === 'version') {
      if (equalsIndex >= 0) {
        throw new Error(`Option --${optionName} does not accept a value`);
      }
      command = optionName;
      continue;
    }

    let rawValue: string | undefined;
    if (equalsIndex >= 0) {
      rawValue = raw.slice(equalsIndex + 1);
    } else {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        rawValue = next;
        index += 1;
      } else {
        throw new Error(`Missing value for --${optionName}`);
      }
    }
    if (rawValue === '') {
      throw new Error(`Missing value for --${optionName}`);
    }

    if (optionName === 'result-json') {
      resultJsonPath = rawValue;
      continue;
    }
    if (optionName === 'dotenv-path') {
      dotenvPath = rawValue;
      continue;
    }

    const envName = normalizeCliFlag(optionName);
    const runnerEnvName = `INPUT_${optionName.toUpperCase()}`;
    if (runnerEnvName !== envName) {
      delete inputEnv[runnerEnvName];
    }
    inputEnv[envName] = rawValue;
  }

  if (command !== 'run') {
    if (seen.size !== 1) {
      throw new Error(`Option --${command} cannot be combined with other options`);
    }
    return { kind: command };
  }

  return {
    kind: 'run',
    inputEnv,
    resultJsonPath,
    dotenvPath
  };
}

function normalizeInputish(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function toDotenv(outputs: Record<string, string>): string {
  const envPairs = {
    POSTMAN_AZURE_SPEC_RESOLUTION_JSON: outputs['resolution-json'] ?? '',
    POSTMAN_AZURE_SPEC_RESOLUTION_STATUS: outputs['resolution-status'] ?? '',
    POSTMAN_AZURE_SPEC_SOURCE_TYPE: outputs['source-type'] ?? '',
    POSTMAN_AZURE_SPEC_MAPPING_CONFIDENCE: outputs['mapping-confidence'] ?? '',
    POSTMAN_AZURE_SPEC_PATH: outputs['spec-path'] ?? '',
    POSTMAN_AZURE_SPEC_FILES_JSON: outputs['spec-files-json'] ?? '',
    POSTMAN_AZURE_SPEC_API_ID: outputs['api-id'] ?? '',
    POSTMAN_AZURE_SPEC_SERVICE_NAME: outputs['service-name'] ?? '',
    POSTMAN_AZURE_SPEC_SERVICES_JSON: outputs['services-json'] ?? '',
    POSTMAN_AZURE_SPEC_SERVICE_COUNT: outputs['service-count'] ?? '',
    POSTMAN_AZURE_SPEC_EXPORT_SUMMARY_JSON: outputs['export-summary-json'] ?? '',
    POSTMAN_AZURE_SPEC_CANDIDATES_JSON: outputs['candidates-json'] ?? '',
    POSTMAN_AZURE_SPEC_PROVIDER_TYPE: outputs['provider-type'] ?? '',
    POSTMAN_AZURE_SPEC_FORMAT: outputs['spec-format'] ?? '',
    POSTMAN_AZURE_SPEC_CONTRACT_ORIGIN: outputs['contract-origin'] ?? '',
    POSTMAN_AZURE_SPEC_CONTRACT_METADATA_PATH: outputs['contract-metadata-path'] ?? '',
    POSTMAN_AZURE_SPEC_VARIANT_COUNT: outputs['variant-count'] ?? '',
    POSTMAN_AZURE_SPEC_DERIVED_OPENAPI_PATH: outputs['derived-openapi-path'] ?? '',
    POSTMAN_AZURE_SPEC_DERIVED_OPENAPI_VERSION: outputs['derived-openapi-version'] ?? '',
    POSTMAN_AZURE_SPEC_DERIVED_OPENAPI_COMPLETENESS: outputs['derived-openapi-completeness'] ?? '',
    POSTMAN_AZURE_SPEC_DERIVED_OPENAPI_FORMAT: outputs['derived-openapi-format'] ?? '',
    POSTMAN_AZURE_SPEC_DERIVED_OPENAPI_EVIDENCE_JSON: outputs['derived-openapi-evidence-json'] ?? '',
    POSTMAN_AZURE_SPEC_NARROWING_STRATEGY: outputs['narrowing-strategy'] ?? 'none',
    POSTMAN_AZURE_SPEC_REPOS_JSON: outputs['repos-json'] ?? '',
    POSTMAN_AZURE_SPEC_REPO_COUNT: outputs['repo-count'] ?? ''
  };

  return Object.entries(envPairs)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join('\n');
}

async function writeOptionalFile(filePath: string | undefined, content: string): Promise<void> {
  if (!filePath) {
    return;
  }
  await writeFileWithinRoot(process.cwd(), filePath, content, 'Output path');
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  runtime: CliRuntime = {}
): Promise<void> {
  const env = runtime.env ?? process.env;
  const writeStdout = runtime.writeStdout ?? ((chunk: string) => {
    process.stdout.write(chunk);
  });
  const parsed = parseCliArgs(argv, env);

  if (parsed.kind === 'help') {
    printHelp(writeStdout);
    return;
  }
  if (parsed.kind === 'version') {
    printVersion(writeStdout);
    return;
  }

  const config = parsed;
  const inputs = resolveInputs(config.inputEnv);
  const reporter = new ConsoleReporter();
  const actionVersion = resolveActionVersion();
  const logger = createLogger({
    sink: actionSink(reporter),
    env,
    fields: { action: 'azure-spec-discovery', action_version: actionVersion }
  });
  const telemetry = createTelemetryContext({
    action: 'azure-spec-discovery',
    actionVersion,
    logger: reporter
  });
  telemetry.setTeamId(resolveTelemetryTeamId(config.inputEnv));
  let accountType: string | undefined;
  try {
    const postmanApiKey = getInput('postman-api-key', config.inputEnv) ?? env.POSTMAN_API_KEY;
    const postmanAccessToken =
      getInput('postman-access-token', config.inputEnv) ?? env.POSTMAN_ACCESS_TOKEN;
    const postmanRegion = parsePostmanRegion(getInput('postman-region', config.inputEnv));
    logger.addSecret(postmanApiKey);
    logger.addSecret(postmanAccessToken);
    const prepared = await logger.phase('prepare-telemetry-credentials', async () =>
      prepareTelemetryCredentials({
        postmanApiKey,
        postmanAccessToken,
        postmanRegion,
        onToken: (token) => logger.addSecret(token),
        onWarning: (message) => reporter.warning(message)
      })
    );
    accountType = prepared.accountType;
    const sdkOptions = { requestTimeoutMs: inputs.requestTimeoutMs, maxAttempts: inputs.maxAttempts };
    const injected = runtime.dependencies;
    const credential = injected ? undefined : createAzureCredential();
    const result = await execute(
      inputs,
      injected
        ? { core: reporter, ...injected }
        : {
            core: reporter,
            subscriptions: new SubscriptionsSdkClient(credential!, sdkOptions),
            createApimClient: (subscriptionId) => new ApimSdkClient(credential!, subscriptionId, sdkOptions),
            createAppServiceClient: (subscriptionId) => new AppServiceSdkClient(credential!, subscriptionId, sdkOptions),
            createApiCenterClient: (subscriptionId) => new ApiCenterSdkClient(credential!, subscriptionId, sdkOptions),
            createCustomApisClient: (subscriptionId) => new CustomApisSdkClient(credential!, subscriptionId, sdkOptions),
            createLogicWorkflowsClient: (subscriptionId) => new LogicWorkflowsSdkClient(credential!, subscriptionId, sdkOptions),
            createLogicAppsNativeClient: (subscriptionId) => new LogicAppsNativeSdkClient(credential!, subscriptionId, sdkOptions),
            createAppServiceRuntimeClient: (subscriptionId) => new AppServiceRuntimeSdkClient(credential!, subscriptionId, sdkOptions),
            createTemplateSpecsClient: (subscriptionId) => new TemplateSpecsSdkClient(credential!, subscriptionId, sdkOptions),
            createEventGridClient: (subscriptionId) => new EventGridSdkClient(credential!, subscriptionId, sdkOptions),
            createServiceBusClient: (subscriptionId) => new ServiceBusSdkClient(credential!, subscriptionId, sdkOptions),
            createFunctionsClient: (subscriptionId) => new FunctionsSdkClient(credential!, subscriptionId, sdkOptions),
            createSourceControlClient: (subscriptionId) =>
              new SourceControlSdkClient(credential!, subscriptionId, sdkOptions),
            createResourceGraphClient: () => new ResourceGraphSdkClient(credential!, sdkOptions),
            writeSpecFile: defaultWriteSpecFile
          }
    );

    await writeOptionalFile(config.resultJsonPath, JSON.stringify(result, null, 2));
    await writeOptionalFile(config.dotenvPath, toDotenv(result.outputs));

    writeStdout(`${JSON.stringify(result, null, 2)}\n`);
    telemetry.setAccountType(accountType);
    telemetry.emitCompletion('success');
  } catch (error) {
    telemetry.setAccountType(accountType);
    telemetry.emitCompletion('failure');
    throw error;
  }
}

function shouldRunMain(): boolean {
  const cjsModule = typeof module !== 'undefined' ? module : undefined;
  const cjsRequire = typeof require !== 'undefined' ? require : undefined;
  if (cjsModule && cjsRequire && cjsRequire.main === cjsModule) {
    return true;
  }

  const currentModulePath = typeof __filename === 'string' ? __filename : '';
  const entrypointPath = process.argv[1];
  if (!currentModulePath || !entrypointPath) {
    return false;
  }
  try {
    return realpathSync(currentModulePath) === realpathSync(entrypointPath);
  } catch {
    return path.resolve(currentModulePath) === path.resolve(entrypointPath);
  }
}

if (shouldRunMain()) {
  runCli().catch((error) => {
    const message = formatUserSafeError(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}