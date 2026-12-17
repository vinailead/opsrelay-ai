import { ResilientHttpClient } from "../core/http.js";

export type SupportedVendor = "github" | "cloudflare" | "vercel" | "npm" | "atlassian";

const VENDOR_ENDPOINTS: Record<SupportedVendor, { name: string; url: string }> = {
  github: { name: "GitHub", url: "https://www.githubstatus.com/api/v2/summary.json" },
  cloudflare: { name: "Cloudflare", url: "https://www.cloudflarestatus.com/api/v2/summary.json" },
  vercel: { name: "Vercel", url: "https://www.vercel-status.com/api/v2/summary.json" },
  npm: { name: "npm Registry", url: "https://status.npmjs.org/api/v2/summary.json" },
  atlassian: { name: "Atlassian", url: "https://status.atlassian.com/api/v2/summary.json" },
};

interface StatuspageSummaryPayload {
  page?: { name?: string; url?: string; updated_at?: string };
  status?: { indicator?: string; description?: string };
  components?: Array<{ name?: string; status?: string }>;
  incidents?: Array<{
    name?: string;
    status?: string;
    impact?: string;
    shortlink?: string;
    updated_at?: string;
  }>;
}

export interface VendorStatusResult {
  vendor: SupportedVendor;
  displayName: string;
  ok: boolean;
  indicator: string;
  description: string;
  degradedComponents: Array<{ name: string; status: string }>;
  activeIncidents: Array<{
    name: string;
    status: string;
    impact: string;
    url?: string;
    updatedAt?: string;
  }>;
  statusPageUrl?: string;
  updatedAt?: string;
  latencyMs: number;
  cached: boolean;
  error?: string;
}

export class StatuspageClient {
  public static readonly PROVIDER = "statuspage";
  public static readonly SUPPORTED_VENDORS = Object.keys(VENDOR_ENDPOINTS) as SupportedVendor[];

  constructor(private readonly http: ResilientHttpClient) {
    this.http.registerProvider(StatuspageClient.PROVIDER);
  }

  async checkVendor(vendorInput: string): Promise<VendorStatusResult> {
    const normalized = vendorInput.toLowerCase().trim() as SupportedVendor;
    const target = VENDOR_ENDPOINTS[normalized];

    if (!target) {
      return {
        vendor: "github",
        displayName: vendorInput,
        ok: false,
        indicator: "unknown",
        description: `Unsupported vendor "${vendorInput}". Supported: ${StatuspageClient.SUPPORTED_VENDORS.join(", ")}`,
        degradedComponents: [],
        activeIncidents: [],
        latencyMs: 0,
        cached: false,
        error: "Unsupported vendor",
      };
    }

    const res = await this.http.requestJson<StatuspageSummaryPayload>({
      provider: StatuspageClient.PROVIDER,
      url: target.url,
      cacheTtlMs: 60_000,
      maxRetries: 2,
    });

    if (!res.ok || !res.data) {
      return {
        vendor: normalized,
        displayName: target.name,
        ok: false,
        indicator: "unreachable",
        description: "Unable to fetch vendor status page",
        degradedComponents: [],
        activeIncidents: [],
        latencyMs: res.latencyMs,
        cached: res.cached,
        error: res.error,
      };
    }

    const degradedComponents = (res.data.components ?? [])
      .filter((c) => c.status && c.status !== "operational")
      .slice(0, 8)
      .map((c) => ({ name: c.name ?? "Unknown component", status: c.status ?? "degraded" }));

    const activeIncidents = (res.data.incidents ?? []).slice(0, 5).map((inc) => ({
      name: inc.name ?? "Active incident",
      status: inc.status ?? "investigating",
      impact: inc.impact ?? "minor",
      url: inc.shortlink,
      updatedAt: inc.updated_at,
    }));

    return {
      vendor: normalized,
      displayName: res.data.page?.name || target.name,
      ok: true,
      indicator: res.data.status?.indicator ?? "none",
      description: res.data.status?.description ?? "All Systems Operational",
      degradedComponents,
      activeIncidents,
      statusPageUrl: res.data.page?.url,
      updatedAt: res.data.page?.updated_at,
      latencyMs: res.latencyMs,
      cached: res.cached,
    };
  }
}
