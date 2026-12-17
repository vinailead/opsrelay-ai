import { ResilientHttpClient } from "../core/http.js";

export type RegistryType = "npm" | "pypi";

export interface PackageMetadataResult {
  ok: boolean;
  registry: RegistryType;
  packageName: string;
  requestedVersion?: string;
  latestVersion?: string;
  isOutdated?: boolean;
  deprecated?: string | null;
  lastPublishedAt?: string;
  license?: string;
  homepage?: string;
  latencyMs: number;
  cached: boolean;
  error?: string;
}

export class PackageRegistryClient {
  public static readonly PROVIDER = "package-registry";

  constructor(private readonly http: ResilientHttpClient) {
    this.http.registerProvider(PackageRegistryClient.PROVIDER);
  }

  async lookupPackage(input: {
    registry: RegistryType;
    packageName: string;
    currentVersion?: string;
  }): Promise<PackageMetadataResult> {
    const pkg = input.packageName.trim();
    const currentClean = input.currentVersion?.trim().replace(/^v/, "");

    if (input.registry === "npm") {
      const encoded = encodeURIComponent(pkg);
      const res = await this.http.requestJson<{
        name?: string;
        "dist-tags"?: { latest?: string };
        time?: Record<string, string>;
        license?: string;
        homepage?: string;
        versions?: Record<string, { deprecated?: string }>;
      }>({
        provider: PackageRegistryClient.PROVIDER,
        url: `https://registry.npmjs.org/${encoded}`,
        cacheTtlMs: 300_000,
      });

      if (!res.ok || !res.data) {
        return {
          ok: false,
          registry: "npm",
          packageName: pkg,
          requestedVersion: currentClean,
          latencyMs: res.latencyMs,
          cached: res.cached,
          error: res.error,
        };
      }

      const latestVersion = res.data["dist-tags"]?.latest;
      const versionInfo = currentClean ? res.data.versions?.[currentClean] : undefined;
      const latestInfo = latestVersion ? res.data.versions?.[latestVersion] : undefined;

      return {
        ok: true,
        registry: "npm",
        packageName: res.data.name || pkg,
        requestedVersion: currentClean,
        latestVersion,
        isOutdated: Boolean(currentClean && latestVersion && currentClean !== latestVersion),
        deprecated: versionInfo?.deprecated || latestInfo?.deprecated || null,
        lastPublishedAt: latestVersion ? res.data.time?.[latestVersion] : undefined,
        license: typeof res.data.license === "string" ? res.data.license : undefined,
        homepage: res.data.homepage,
        latencyMs: res.latencyMs,
        cached: res.cached,
      };
    }

    // PyPI lookup
    const encoded = encodeURIComponent(pkg);
    const res = await this.http.requestJson<{
      info?: {
        name?: string;
        version?: string;
        license?: string;
        home_page?: string;
        project_urls?: Record<string, string>;
      };
      releases?: Record<string, Array<{ upload_time_iso_8601?: string }>>;
    }>({
      provider: PackageRegistryClient.PROVIDER,
      url: `https://pypi.org/pypi/${encoded}/json`,
      cacheTtlMs: 300_000,
    });

    if (!res.ok || !res.data?.info) {
      return {
        ok: false,
        registry: "pypi",
        packageName: pkg,
        requestedVersion: currentClean,
        latencyMs: res.latencyMs,
        cached: res.cached,
        error: res.error,
      };
    }

    const latestVersion = res.data.info.version;
    const latestFiles = latestVersion ? res.data.releases?.[latestVersion] : undefined;

    return {
      ok: true,
      registry: "pypi",
      packageName: res.data.info.name || pkg,
      requestedVersion: currentClean,
      latestVersion,
      isOutdated: Boolean(currentClean && latestVersion && currentClean !== latestVersion),
      deprecated: null,
      lastPublishedAt: latestFiles?.[0]?.upload_time_iso_8601,
      license: res.data.info.license || undefined,
      homepage:
        res.data.info.home_page ||
        res.data.info.project_urls?.Homepage ||
        res.data.info.project_urls?.Repository,
      latencyMs: res.latencyMs,
      cached: res.cached,
    };
  }
}
