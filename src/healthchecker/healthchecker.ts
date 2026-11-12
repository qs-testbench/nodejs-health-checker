import {
  ApplicationConfig,
  ApplicationHealthDetailed,
  ApplicationHealthSimple,
  Defaults,
  HealthIntegration,
  HealthTypes,
  HTTPChecker,
  Integration,
  IntegrationConfig,
} from "../interfaces/types";
import { checkWebIntegration } from "../services/web-service";

// The Redis, Memcached, Dynamo and Database services are reached through
// loadOptional below rather than imported here. Their drivers (sequelize,
// redis, memcached, @aws-sdk/client-dynamodb) are optional peer dependencies,
// so a static import would pull every driver into every consumer's tree -- and
// fail at import time for the many consumers that only run Web and Custom
// checks. Web stays statically imported: it is the common path and node-fetch
// is a real dependency.

/**
 * HealthcheckerSimpleCheck perform a simple application check
 * @returns ApplicationHealthSimple
 */
export function HealthcheckerSimpleCheck(): ApplicationHealthSimple {
  return {
    overallStatus: "fully functional",
  };
}
/**
 * HealthcheckerDetailedCheck perform a check for each integration informed
 *
 * @param config ApplicationConfig
 * @return ApplicationHealthDetailed
 */
export async function HealthcheckerDetailedCheck(config: ApplicationConfig): Promise<ApplicationHealthDetailed> {
  const promisesList: Promise<Integration>[] = [];
  const start = new Date().getTime();
  config.integrations.forEach((item) => {
    switch (item.type) {
      case HealthTypes.Redis:
        promisesList.push(redisCheck(item));
        break;
      case HealthTypes.Memcached.toString():
        promisesList.push(memcacheCheck(resolveHost(item)));
        break;
      case HealthTypes.Web:
        promisesList.push(webCheck(resolveHost(item)));
        break;
      case HealthTypes.Dynamo:
        promisesList.push(dynamoCheck(resolveHost(item)));
        break;
      case HealthTypes.Database:
        promisesList.push(databaseCheck(resolveHost(item)));
        break;
      case HealthTypes.Custom:
        promisesList.push(customCheck(item));
        break;
    }
  });
  const results = await Promise.all(promisesList);
  const integrations = results.map((item) => item);
  return {
    name: config.name || "",
    version: config.version || "",
    overallStatus: !integrations.some(({ status: Status }) => Status === false),
    date: new Date(),
    duration: getDeltaTime(start),
    integrations,
  };
}
/**
 * redisCheck used to check all redis integrations informed
 * @param config IntegrationConfig with redis parameters
 */
async function redisCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  const result = await loadOptional("redis", () => import("../services/redis-service"), (m) => m.checkRedisClient(config));
  config.port = config.port || Defaults.RedisPort;
  config.db = config.db || Defaults.RedisDB;
  return {
    name: config.name,
    kind: HealthIntegration.RedisIntegration,
    status: result.status,
    response_time: getDeltaTime(start),
    url: resolveHost(config).host,
    error: result.error,
  };
}
/**
 * memcacheCheck used to check all Memcached integrations informed
 * @param config IntegrationConfig with memcached parameters
 */
async function memcacheCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  config.timeout = config.timeout || Defaults.MemcachedTimeout;
  const check = await loadOptional("memcached", () => import("../services/memcache-service"), (m) => m.checkMemcachedClient(config));
  return {
    name: config.name,
    kind: HealthIntegration.MemcachedIntegration,
    status: check.status,
    response_time: getDeltaTime(start),
    url: config.host,
    error: check.error,
  };
}
/**
 * memcacheCheck used to check all Memcached integrations informed
 * @param config IntegrationConfig with memcached parameters
 */
async function webCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  config.timeout = config.timeout || Defaults.WebTimeout;
  const result = await checkWebIntegration(config);
  return {
    name: config.name,
    kind: HealthIntegration.WebServiceIntegration,
    status: result.status,
    response_time: getDeltaTime(start),
    url: config.host,
    error: result.error,
  };
}

async function dynamoCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  config.timeout = config.timeout || Defaults.WebTimeout;
  const result = await loadOptional("@aws-sdk/client-dynamodb", () => import("../services/dynamodb-service"), (m) => m.checkDynamodbClient(config));
  return {
    name: config.name,
    kind: HealthIntegration.DynamoDbIntegration,
    status: result.status,
    response_time: getDeltaTime(start),
    url: config.host,
    error: result.error,
  };
}

async function databaseCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  config.timeout = config.timeout || Defaults.WebTimeout;
  const result = await loadOptional("sequelize", () => import("../services/database-service"), (m) => m.checkDatabaseClient(config));
  return {
    name: config.name,
    kind: HealthIntegration.DatabaseIntegration,
    status: result.status,
    response_time: getDeltaTime(start),
    url: config.host,
    error: result.error,
  };
}

/**
 * Runs the custom checker function.
 * Any exceptions are caught and error is sent as part of
 * @param config IntegrationConfig for the custom function check
 * @returns Integration result
 */
async function customCheck(config: IntegrationConfig): Promise<Integration> {
  const start = new Date().getTime();
  config.timeout = config.timeout || Defaults.WebTimeout;
  try {
    const result = config.customCheckerFunction ? await config.customCheckerFunction() : { status: false, error: "No custom function present" };
    return {
      name: config.name,
      kind: HealthIntegration.CustomIntegration,
      status: result.status,
      response_time: getDeltaTime(start),
      url: config.host,
      error: result.error,
    };
  } catch (error) {
    return {
      name: config.name,
      kind: HealthIntegration.CustomIntegration,
      status: false,
      response_time: getDeltaTime(start),
      url: config.host,
      error,
    };
  }
}

/**
 * Loads a service module on demand and runs the check inside it.
 *
 * The driver each of these modules imports is an optional peer dependency, so
 * it may legitimately be absent. A missing driver is reported as a failed
 * check naming the package to install, which keeps one unconfigured
 * integration from taking down the whole health report.
 *
 * @param pkg the driver package to name in the error when the load fails
 * @param load imports the service module
 * @param run invokes the check exported by that module
 */
async function loadOptional<M>(pkg: string, load: () => Promise<M>, run: (service: M) => Promise<HTTPChecker>): Promise<HTTPChecker> {
  let service: M;
  try {
    service = await load();
  } catch (error) {
    return {
      status: false,
      // Carry the original error: the load also fails if the driver is
      // installed but broken, and that must not read as "not installed".
      error: { message: `${pkg} could not be loaded; install it to use this integration type`, cause: error },
    };
  }
  return run(service);
}

/**
 * used to concat host:port
 * @param config IntegrationConfig
 */
function resolveHost(config: IntegrationConfig): IntegrationConfig {
  if (config.port) {
    config.host += ":" + config.port;
  }
  return config;
}
/**
 * Used to calculate all time deltas
 * @param time is a Date().getTime()
 */
function getDeltaTime(time: number): number {
  return (new Date().getTime() - time) / 1000;
}
