import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { GitHubClient } from "../integrations/github.js";
import { OsvClient, OsvEcosystem } from "../integrations/osv.js";
import { PackageRegistryClient, RegistryType } from "../integrations/registry.js";
import { StatuspageClient } from "../integrations/statuspage.js";

export interface ToolExecutionTrace {
  toolName: string;
  input: Record<string, unknown>;
  output: unknown;
  ok: boolean;
  cached: boolean;
  latencyMs: number;
}

export interface IntegrationSuite {
  statuspage: StatuspageClient;
  github: GitHubClient;
  osv: OsvClient;
  registry: PackageRegistryClient;
}

const checkVendorSchema = z.object({
  vendor: z.enum(["github", "cloudflare", "vercel", "npm", "atlassian"]),
});

const repoOverviewSchema = z.object({
  repo: z.string().min(3),
});

const searchIssuesSchema = z.object({
  repo: z.string().min(3),
  query: z.string().default(""),
  state: z.enum(["open", "closed", "all"]).default("open"),
});

const createIssueSchema = z.object({
  repo: z.string().min(3),
  title: z.string().min(4).max(200),
  body: z.string().min(4).max(4000),
  labels: z.array(z.string()).optional(),
  confirmWrite: z.boolean().default(false),
});

const osvSchema = z.object({
  packageName: z.string().min(1),
  ecosystem: z.enum(["npm", "PyPI", "Go", "Maven", "crates.io", "NuGet", "RubyGems"]),
  version: z.string().optional(),
});

const registrySchema = z.object({
  registry: z.enum(["npm", "pypi"]),
  packageName: z.string().min(1),
  currentVersion: z.string().optional(),
});

export const CLAUDE_TOOLS: Anthropic.Tool[] = [
  {
    name: "check_vendor_status",
    description:
      "Check live operational status, degraded components, and active incidents for a cloud/developer vendor (github, cloudflare, vercel, npm, atlassian).",
    input_schema: {
      type: "object",
      properties: {
        vendor: {
          type: "string",
          enum: ["github", "cloudflare", "vercel", "npm", "atlassian"],
          description: "Vendor slug to inspect.",
        },
      },
      required: ["vendor"],
    },
  },
  {
    name: "get_github_repo_overview",
    description:
      "Fetch live GitHub repository health, star count, open issue count, archived flag, and latest release tag.",
    input_schema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: 'GitHub repository in "owner/repo" format, e.g. "expressjs/express".',
        },
      },
      required: ["repo"],
    },
  },
  {
    name: "search_github_issues",
    description:
      "Search GitHub issues in a repository for error messages, symptoms, or bug keywords.",
    input_schema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: 'GitHub repository in "owner/repo" format.',
        },
        query: {
          type: "string",
          description: "Keywords to match in issue titles and bodies.",
        },
        state: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "Filter by issue state.",
        },
      },
      required: ["repo", "query"],
    },
  },
  {
    name: "check_package_vulnerabilities",
    description:
      "Query OSV.dev for known security vulnerabilities (CVEs / GHSAs) affecting an open-source package and version.",
    input_schema: {
      type: "object",
      properties: {
        packageName: { type: "string", description: "Package name, e.g. express or lodash." },
        ecosystem: {
          type: "string",
          enum: ["npm", "PyPI", "Go", "Maven", "crates.io", "NuGet", "RubyGems"],
          description: "Package ecosystem.",
        },
        version: {
          type: "string",
          description: "Optional exact version string, e.g. 4.17.1.",
        },
      },
      required: ["packageName", "ecosystem"],
    },
  },
  {
    name: "lookup_package_registry",
    description:
      "Query npm or PyPI registry to check latest stable version, deprecation status, release date, and whether the current version is outdated.",
    input_schema: {
      type: "object",
      properties: {
        registry: { type: "string", enum: ["npm", "pypi"] },
        packageName: { type: "string", description: "Package name." },
        currentVersion: {
          type: "string",
          description: "Optional version currently deployed by the user.",
        },
      },
      required: ["registry", "packageName"],
    },
  },
  {
    name: "draft_or_create_github_issue",
    description:
      "Draft a structured triage GitHub issue (or publish it live only when GITHUB_TOKEN is configured and confirmWrite is explicitly true).",
    input_schema: {
      type: "object",
      properties: {
        repo: { type: "string", description: 'Target "owner/repo".' },
        title: { type: "string", description: "Concise issue title." },
        body: { type: "string", description: "Markdown triage details." },
        labels: { type: "array", items: { type: "string" } },
        confirmWrite: {
          type: "boolean",
          description: "Keep false unless the user explicitly requested creating a live issue.",
        },
      },
      required: ["repo", "title", "body"],
    },
  },
];

export class ToolRegistry {
  constructor(private readonly integrations: IntegrationSuite) {}

  getToolDefinitions(): Anthropic.Tool[] {
    return CLAUDE_TOOLS;
  }

  async execute(toolName: string, rawInput: unknown): Promise<ToolExecutionTrace> {
    const start = Date.now();
    const safeInput =
      rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};

    try {
      switch (toolName) {
        case "check_vendor_status": {
          const parsed = checkVendorSchema.parse(safeInput);
          const result = await this.integrations.statuspage.checkVendor(parsed.vendor);
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: result.cached,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        case "get_github_repo_overview": {
          const parsed = repoOverviewSchema.parse(safeInput);
          const result = await this.integrations.github.getRepositoryOverview(parsed.repo);
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: result.cached,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        case "search_github_issues": {
          const parsed = searchIssuesSchema.parse(safeInput);
          const result = await this.integrations.github.searchIssues(
            parsed.repo,
            parsed.query,
            parsed.state
          );
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: result.cached,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        case "check_package_vulnerabilities": {
          const parsed = osvSchema.parse(safeInput);
          const result = await this.integrations.osv.checkPackageVulnerabilities({
            packageName: parsed.packageName,
            ecosystem: parsed.ecosystem as OsvEcosystem,
            version: parsed.version,
          });
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: result.cached,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        case "lookup_package_registry": {
          const parsed = registrySchema.parse(safeInput);
          const result = await this.integrations.registry.lookupPackage({
            registry: parsed.registry as RegistryType,
            packageName: parsed.packageName,
            currentVersion: parsed.currentVersion,
          });
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: result.cached,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        case "draft_or_create_github_issue": {
          const parsed = createIssueSchema.parse(safeInput);
          const result = await this.integrations.github.createTriageIssue(parsed);
          return {
            toolName,
            input: parsed,
            output: result,
            ok: result.ok,
            cached: false,
            latencyMs: result.latencyMs || Date.now() - start,
          };
        }
        default:
          return {
            toolName,
            input: safeInput,
            output: { ok: false, error: `Unknown tool: ${toolName}` },
            ok: false,
            cached: false,
            latencyMs: Date.now() - start,
          };
      }
    } catch (err) {
      return {
        toolName,
        input: safeInput,
        output: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        ok: false,
        cached: false,
        latencyMs: Date.now() - start,
      };
    }
  }
}
