import { ResilientHttpClient } from "../core/http.js";

export type OsvEcosystem = "npm" | "PyPI" | "Go" | "Maven" | "crates.io" | "NuGet" | "RubyGems";

interface OsvQueryPayload {
  vulns?: Array<{
    id: string;
    aliases?: string[];
    summary?: string;
    details?: string;
    severity?: Array<{ type?: string; score?: string }>;
    database_specific?: { severity?: string };
    affected?: Array<{
      ranges?: Array<{
        events?: Array<{ introduced?: string; fixed?: string }>;
      }>;
    }>;
    references?: Array<{ url?: string }>;
  }>;
}

export interface VulnerabilityFinding {
  id: string;
  aliases: string[];
  severity: string;
  summary: string;
  fixedVersions: string[];
  referenceUrl?: string;
}

export interface OsvCheckResult {
  ok: boolean;
  packageName: string;
  ecosystem: OsvEcosystem;
  version?: string;
  vulnerabilityCount: number;
  vulnerabilities: VulnerabilityFinding[];
  latencyMs: number;
  cached: boolean;
  error?: string;
}

export class OsvClient {
  public static readonly PROVIDER = "osv";

  constructor(private readonly http: ResilientHttpClient) {
    this.http.registerProvider(OsvClient.PROVIDER);
  }

  async checkPackageVulnerabilities(input: {
    packageName: string;
    ecosystem: OsvEcosystem;
    version?: string;
  }): Promise<OsvCheckResult> {
    const pkg = input.packageName.trim();
    const bodyPayload: Record<string, unknown> = {
      package: {
        name: pkg,
        ecosystem: input.ecosystem,
      },
    };
    if (input.version?.trim()) {
      bodyPayload.version = input.version.trim().replace(/^v/, "");
    }

    const res = await this.http.requestJson<OsvQueryPayload>({
      provider: OsvClient.PROVIDER,
      url: "https://api.osv.dev/v1/query",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
      cacheTtlMs: 300_000,
    });

    if (!res.ok || !res.data) {
      return {
        ok: false,
        packageName: pkg,
        ecosystem: input.ecosystem,
        version: input.version,
        vulnerabilityCount: 0,
        vulnerabilities: [],
        latencyMs: res.latencyMs,
        cached: res.cached,
        error: res.error,
      };
    }

    const rawVulns = res.data.vulns ?? [];
    const vulnerabilities: VulnerabilityFinding[] = rawVulns.slice(0, 8).map((v) => {
      const fixedSet = new Set<string>();
      for (const aff of v.affected ?? []) {
        for (const range of aff.ranges ?? []) {
          for (const ev of range.events ?? []) {
            if (ev.fixed) fixedSet.add(ev.fixed);
          }
        }
      }

      const severity =
        v.database_specific?.severity ||
        v.severity?.[0]?.score ||
        "UNSPECIFIED";

      return {
        id: v.id,
        aliases: (v.aliases ?? []).slice(0, 3),
        severity,
        summary: v.summary || v.details?.slice(0, 180) || "Security advisory reported",
        fixedVersions: Array.from(fixedSet).slice(0, 4),
        referenceUrl: v.references?.[0]?.url,
      };
    });

    return {
      ok: true,
      packageName: pkg,
      ecosystem: input.ecosystem,
      version: input.version,
      vulnerabilityCount: rawVulns.length,
      vulnerabilities,
      latencyMs: res.latencyMs,
      cached: res.cached,
    };
  }
}
