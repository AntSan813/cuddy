import { existsSync, readFileSync } from "fs";
import { basename } from "path";
import yaml from "js-yaml";
import { type CuddyConfig, type ServiceConfig } from "./config";

/**
 * Minimal shape for generating CLAUDE.md from raw cuddy.yaml
 * (before full config validation in `cuddy init`).
 */
interface RawConfig {
  project: {
    name: string;
    workspaces_dir: string;
    base_branch?: string;
  };
  services: Record<string, {
    path: string;
    port: number;
    depends_on?: string[];
  }>;
}

/**
 * Generate a repo-level CLAUDE.md from cuddy.yaml (Layer 1).
 * Called during `cuddy init`. This file lives in the repo root and travels
 * with every worktree, giving Claude Code immediate codebase context.
 */
export function generateRepoClaude(repoRoot: string, wsYamlPath: string): string {
  // If cuddy.yaml exists and is parseable, generate from it
  if (existsSync(wsYamlPath)) {
    try {
      const raw = yaml.load(readFileSync(wsYamlPath, "utf8")) as RawConfig;
      if (raw?.project?.name && raw?.services) {
        return buildRepoClaude(raw);
      }
    } catch {
      // Fall through to generic template
    }
  }

  // Generic template if cuddy.yaml isn't ready yet
  const name = basename(repoRoot);
  return `# ${name}

## Architecture

<!-- Describe your project structure here -->

## Services

<!-- This project uses \`cuddy\` for workspace management. Run \`cuddy svc ps\` to see service status. -->

## Development

\`\`\`bash
cuddy workspace create <branch>   # create a workspace
cuddy workspace cd <branch>       # switch to it
cuddy svc start            # start all services
cuddy svc ps               # check status
cuddy svc stop             # stop all services
\`\`\`

## Conventions

<!-- Add coding conventions, patterns, and important context here -->
`;
}

function buildRepoClaude(config: RawConfig): string {
  const { project, services } = config;
  const serviceNames = Object.keys(services);

  let md = `# ${project.name}\n\n`;

  // Architecture section
  md += `## Architecture\n\n`;
  md += `| Service | Path | Port |\n`;
  md += `|---------|------|------|\n`;
  for (const [name, svc] of Object.entries(services)) {
    md += `| ${name} | \`${svc.path}\` | ${svc.port} |\n`;
  }
  md += `\n`;

  // Dependencies
  const deps = Object.entries(services).filter(([_, svc]) => svc.depends_on?.length);
  if (deps.length > 0) {
    md += `### Service Dependencies\n\n`;
    for (const [name, svc] of deps) {
      md += `- **${name}** depends on: ${svc.depends_on!.join(", ")}\n`;
    }
    md += `\n`;
  }

  // Development section
  md += `## Development\n\n`;
  md += `This project uses [\`cuddy\`](https://github.com/AntSan813/cuddy) for workspace management. `;
  md += `Each workspace is an isolated git worktree.\n\n`;
  md += `\`\`\`bash\n`;
  md += `cuddy workspace create <branch>   # create a workspace\n`;
  md += `cuddy workspace cd <branch>       # switch to it\n`;
  md += `cuddy svc start            # start all services\n`;
  md += `cuddy svc ps               # check status\n`;
  md += `cuddy svc logs <service>   # view logs\n`;
  md += `cuddy svc stop             # stop all services\n`;
  md += `\`\`\`\n\n`;

  md += `Each service uses the port declared in \`cuddy.yaml\`. Run services in one workspace at a time, or stop the holding workspace before starting another.\n\n`;

  // Conventions placeholder
  md += `## Conventions\n\n`;
  md += `<!-- Add coding conventions, patterns, and important context here -->\n`;

  return md;
}

/**
 * Generate a project-level CLAUDE.md for the workspaces_dir (Layer 2).
 * This file sits at the workspaces_dir root (parent of all workspace dirs),
 * so Claude Code auto-loads it for every workspace via parent-directory traversal.
 *
 * Accepts CuddyConfig (from `cuddy workspace create`) or RawConfig (from `cuddy init`).
 */
export function generateProjectClaude(config: CuddyConfig | RawConfig): string {
  const { project, services } = config;
  const serviceNames = Object.keys(services);

  let md = `# ${project.name} — Workspace Context\n\n`;
  md += `This directory contains [\`cuddy\`](https://github.com/AntSan813/cuddy)-managed workspaces for **${project.name}**. `;
  md += `Each subdirectory is an isolated git worktree for a feature branch.\n\n`;

  md += `## Quick Reference\n\n`;
  md += `\`\`\`bash\n`;
  md += `cuddy svc ps                # service status\n`;
  md += `cuddy svc start [svc...]    # start services\n`;
  md += `cuddy svc stop  [svc...]    # stop services\n`;
  md += `cuddy svc logs <svc> -f     # tail logs\n`;
  md += `cuddy svc env               # regenerate .env files\n`;
  md += `cuddy workspace list               # list all workspaces\n`;
  md += `\`\`\`\n\n`;

  md += `## Project Info\n\n`;
  md += `- **Base branch**: \`${project.base_branch ?? "main"}\`\n`;
  md += `- **Services**: ${serviceNames.join(", ")}\n`;

  return md;
}
