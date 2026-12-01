import { normalizeRepoURL } from "./argo"

/**
 * True if a chart repository plausibly comes from the project at `projectURL`, such as a Git remote or the `home` of a Chart.yaml.
 * Both match where one URL leads into the other.
 * They match as well where both name the same owner on one host.
 * The pages and registries of GitHub and GitLab count as their forge: `example.github.io/charts`, `raw.githubusercontent.com/example/charts` and `ghcr.io/example` belong to `github.com/example`.
 * Two hosts under one domain, such as `charts.example.com` and `git.example.com`, match nothing.
 */
export function publishedBy(chartRepoURL: string, projectURL: string): boolean {
    const chart = onForge(normalizeRepoURL(chartRepoURL))
    const project = onForge(normalizeRepoURL(projectURL))
    if (chart === "" || project === "") return false
    if (chart === project || chart.startsWith(project + "/") || project.startsWith(chart + "/"))
        return true
    const [chartHost, chartOwner] = chart.split("/")
    const [projectHost, projectOwner] = project.split("/")
    return chartOwner !== undefined && chartHost === projectHost && chartOwner === projectOwner
}

/** Writes a URL of the pages or the registry of GitHub or GitLab as the path of the project on the forge itself. */
function onForge(url: string): string {
    const [host = "", ...path] = url.split("/")
    const pages = /^([^.]+)\.(github|gitlab)\.io$/.exec(host)
    if (pages !== null) return [`${pages[2]}.com`, pages[1], ...path].join("/")
    if (host === "raw.githubusercontent.com" || host === "ghcr.io")
        return ["github.com", ...path].join("/")
    if (host === "registry.gitlab.com") return ["gitlab.com", ...path].join("/")
    return url
}
