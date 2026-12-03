# Helm Values Lens

See next to every line of a Helm values file the value that your release ends up with.

[![Marketplace](https://vsmarketplacebadges.dev/version-short/bjoern621.helm-values-lens.svg?label=Marketplace&color=0f5fb0)](https://marketplace.visualstudio.com/items?itemName=bjoern621.helm-values-lens)
[![Installs](https://vsmarketplacebadges.dev/installs-short/bjoern621.helm-values-lens.svg?label=Installs&color=0f5fb0)](https://marketplace.visualstudio.com/items?itemName=bjoern621.helm-values-lens)
[![CI](https://github.com/bjoern621/helm-values-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/bjoern621/helm-values-lens/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-0f5fb0)](LICENSE)

![A chart's values.yaml with a hint such as "overridden: 1.28 by values-production.yaml" after each key that a later layer sets. Hovering ingress.host and then image.tag lists the chart default, values-production.yaml and the Argo CD valuesObject and marks the final value](docs/hero.gif)

Hover a key to see every layer that sets it, lowest first, each linked to its line.

Your release often sets one value in several files: the chart's `values.yaml`, a `values-production.yaml`, the Argo CD Application.
Each file overrides the ones before it.
Helm Values Lens reads that order from your Argo CD, Helmfile, Flux or Kustomize files.
You set up nothing.

## See what each template renders

![A Deployment template with the final value after each .Values read, such as 1.28 after .Values.image.tag](docs/template.png)

Open a chart template to see the value that your release renders after each `.Values` read.

## Fix a typo in one keystroke

![The quick fix renames the misspelled key resoures to resources](docs/quick-fix.gif)

Helm Values Lens warns on each key that no chart reads.
Its quick fix renames the key to the one a typo away.

## Catch schema errors before the deploy

![The value Sometimes under image.pullPolicy gets an error: it must be one of Always, IfNotPresent, Never](docs/schema-error.png)

Helm Values Lens marks each value that the chart's `values.schema.json` rejects as an error.
`helm template` would fail on the same value.

## Complete keys and values from the chart

![Typing re suggests replicas and resources, with the schema description of replicas](docs/completion-keys.png)

![After pullPolicy: the suggestions hold Always, IfNotPresent and Never from the schema](docs/completion-values.png)

Type a key or a value to get suggestions from the chart defaults, its templates and its schema.

## Find every place a key lives

![Shift+F12 on image.tag lists the template that reads it and each values file that sets it](docs/references.png)

Press `Shift+F12` to list each layer that sets a key and each template line that reads it.
Press `F12` to jump to the line whose value wins.
Press `F2` to rename the key in all of them.

## Open a release's values, chart and manifests

![Above an Argo CD Application, a code lens per release: Final values: 3 layers, Chart web, Rendered 1 resource](docs/code-lens.png)

Click the code lens above each Application, Helmfile release, HelmRelease or kustomization to open its final values, its chart files or its rendered manifests.

## Pick the release for a shared file

![The release picker lists web-production on top, marked current, then All releases and web-staging](docs/release-picker.png)

One values file often feeds staging and production.
Click the release in the status bar to pick the one whose values the hints show.

## See what did not load

A warning icon with a count in the status bar sums up the releases that could not load their chart or render, and the problems of the releases and their files.
Its tooltip lists them by kind.
A click opens the Problems panel.

## Install

Search for Helm Values Lens in the Extensions view or run:

```sh
code --install-extension bjoern621.helm-values-lens
```

To download remote charts and render manifests, put `helm` on your `PATH` or set its path in `helmValuesLens.helmPath`.
The hints of a chart in your workspace work without it.

## Give helm access to your charts

A chart from a private repository or registry downloads with the credentials that you gave helm.
Run the command for each once, then `Helm Values Lens: Reload Releases`:

```sh
# Helm repository
helm repo add example https://charts.example.com --username <user>

# OCI registry
helm registry login registry.example.com --username <user>

# Chart in the workspace with dependencies in its Chart.yaml
helm dependency build charts/web
```

The [reference](docs/reference.md#give-helm-access-to-your-charts) shows tokens, cloud registries and your own certificate authority.

## Where it works

- Argo CD Applications, app of apps and ApplicationSets
- Helmfile
- Flux HelmReleases, except a chart from a Bucket in object storage
- Kustomize `helmCharts`
- A chart that nothing deploys, with one release per `values-<name>.yaml`

For any other setup, add a release to the `helmValuesLens.releases` setting.
The [reference](docs/reference.md) lists every feature, command and setting, the fields that each tool's files may use and the cases that the trace leaves out.

## When nothing shows up

Open the output channel `Helm Values Lens` to see each release found and each chart that failed to load.
Helm Values Lens shows hints only in a values file that a release reads.
To add a release for a file without hints, run `Helm Values Lens: Add Release from a Chart and Values Files`.

## License

MIT
