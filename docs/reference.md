# Reference

Everything that the [README](../README.md) leaves out: each feature in full, the commands, the layer order of each tool, the setups that the extension reads and its settings.

## What it shows

- Next to a value in a values file: the layer that overrides or deletes it, with the final value (`overridden: 1.27-rc by values-staging.yaml`).
- Next to a value that a later layer sets to the same value: `also set by helm.valuesObject`.
- Next to a value equal to the chart default: `= chart default`.
- Next to a key of an Application that a template renders, where a template action writes the value: the final value, such as `IfNotPresent (= chart default)` after `pullPolicy: {{ include "web.pullPolicy" . }}`.
  A `.Values` read in that place shows its own hint.
- A warning on a key that no chart reads, such as `imgae.tag: read by no chart, ignored by web.`
  Such a key changes nothing in the release and most likely carries a typo or an outdated name.
  Where a release that takes the file did not load, the warning drops to a note, since the extension cannot tell whether its chart reads the key.
- Three faint dots under a key that the charts of some releases read and the charts of others ignore, such as a key of a shared `globals.yaml`: `global.tracing: read by api, ignored by web.`
  The hover of each release that ignores it names its chart.
- Next to each `.Values` read in a chart template: the final value of the release.
  A map shows its first keys, such as `{web, api, 3 more}`.
- Next to each other template action, such as `{{ .Release.Name }}` or `{{ include "web.fullname" . }}`: the text that the last render of the picked release wrote there.
  An assignment such as `{{ $name := include "web.fullname" . }}` shows `$name = web-production`, taken from the first use of `$name`.
  An action shows nothing where the render leaves its text open, such as in a `range` whose items differ or in an `if` that rendered nothing.
  It shows nothing either in a `define`, beside a trim marker such as `{{-`, in output over several lines and in a file with unsaved edits.
- On hover over a key or a `.Values` read: every layer of each release that reads the file, lowest first, each linked to its line.
  The hover covers the one path under the cursor, in a values file, in the values block of an Application and in a template alike.
  The hover of a `.Values` read names the release that renders the template, such as `platform (staging) renders this template with web.replicas = 3`.
  In a template that renders an Application, the keys of its values block belong to that Application, such as `platform (staging) > web`.
  A mark names what became of the layer's value: final, merged, same as final, overridden, replaced, deleted or not set.
  A map that several layers set shows merged at each of them, since each adds its keys to the final map.
  A final map or list follows as YAML, its first lines alone for a long one.
  The layer of the open file shows its name in bold, without a link, marked "this file".
  A values file that a release lists again after its chart defaults, such as the chart's own `values.yaml` under `valueFiles`, gets marked "also the chart defaults".
  A chart default with the same text matches as well.
- A quick fix on a key equal to the chart default, which removes it or every such key of its values file or values block.
  A chart upgrade that changes the default then reaches the release.
  The key itself stays valid: three faint dots under it mark the fix, with no warning.
- A quick fix on a key that no chart reads, which renames it to a key of the chart a typo away or removes it.
- A quick fix on a key that some charts ignore, which moves it to a values file that only the releases reading it take.
  The fix shows up where such a file exists and the move leaves the final values of every release unchanged.
- An error on a key whose final value the `values.schema.json` of the chart rejects, such as `replicas must be >= 1`, where `helm template` would fail.
  The schema of a dependency checks the values under its key.
  A value that no file sets, such as a missing required key, gets its error on the map around it or on the release.
- In the hover of a key: the description, the type and the allowed values from the schema.
- Suggestions while you type a key in a values file or a values block: the keys that the chart defaults, reads in a template or names in its schema.
  Each suggestion shows the description and the default of its key.
  After `key: `, the suggestions hold the values that the schema allows, `true` and `false` for a boolean and the chart default.
- The suggestion `Values` after `.` or `$.` inside a `{{` action of a template.
- Suggestions after `.Values.` or `$.Values.` in a template: the keys of each release that renders it.
  These hold the keys that the chart defaults, reads or names in its schema, and the keys that any values file of the release sets.
  Each suggestion shows the final value of its key.
  Its documentation lists the layers of each release.
  A key that holds a list or a scalar gets no suggestions below it.
  A key that needs `index`, such as `my-key`, stays out.
  A path relative to `with` or `range`, such as `.tag` inside `{{ with .Values.image }}`, gets no suggestions.
- On hover over the line that names a release, such as `metadata.name` of an Application: its chart and its values layers.
- Above the release in its Application, Helmfile, HelmRelease or kustomization: the number of values layers, the chart defaults included, a link named after the chart that opens its files and the state of the last render.
- A problem marker on the release where its chart could not be loaded or `helm template` could not render it.
- Go to Definition (`F12`) on a `.Values` read in a template: the line whose value the release picked in the status bar ends up with.
  With all releases picked, a list holds that line for each release.
- Go to Definition on a key in a values file: the default of the key in the chart's `values.yaml`, or the lowest layer that sets a key without one.
  On that line itself, VS Code opens the references.
- Find All References (`Shift+F12`) on a key or a `.Values` read: every layer of each release that sets it and every template line that reads it.
  A template that reads a map around the key, such as `toYaml .Values.resources`, counts as well.
- A link on each values file that an Application, a Helmfile release, a HelmRelease or a kustomization names, such as `$values/envs/prod.yaml`.
  `Ctrl+click` opens the file.
- Rename Symbol (`F2`) on a key or a `.Values` read: the new name in every layer of each release that sets the key and in every template line that reads it.
  A parameter such as `podAnnotations.team` changes with it.
  Where the rename would leave the old name behind, such as under `toYaml .Values.resources`, it changes nothing and names the cause.

## Use

Open the folder that holds your deployment files.
The extension finds the releases, loads their charts and renders each one with `helm template` in the background.
Each render stays on disk in the extension's storage, shared by every window that holds the release.
After a restart, a save or an update of the extension, helm renders the releases whose values files, chart or helm arguments changed.
Every other release takes its render from disk.
A change inside the `.git` folder of a chart counts as no change of the chart.
The Git support of VS Code runs `git status` on each start, which rewrites the index in that folder after a file of the checkout got a new modification time.
Counted as a change, it would render a chart at the root of a Git repository again on many starts.
A template that reads `.git` through `.Files`, such as to print the commit, keeps its old render until another file of the chart changes.
No known chart reads its own `.git` folder.
A render that no window read for 30 days gets deleted.
Hints update while you type.
The status bar names the resources that a save changed.
While the extension searches the workspace folders, the status bar shows `Finding releases`.
While it reads or renders, the status bar counts the releases done, such as `Reading releases 12/40`.
A chart download or a render that runs for more than a moment while the extension reads the releases shows by name, such as `Downloading web 1.2.0 (+2) · 12/40 releases` or `Rendering platform · 3/7 releases`.
A version range, such as `^1.2.0` or an empty version, shows as `Resolving web ^1.2.0` or `Resolving web (latest)` until helm has picked the version and downloaded it.
The tooltip lists each running download and render with its time.
The output channel `Helm Values Lens` logs each step with its time: the releases read, each chart download and the renders, with how long each took.
A failed render shows the whole error of helm there, such as each value that the schema of the chart refuses.
To see each chart read and each render as well, run `Developer: Set Log Level` and pick `Debug` for `Helm Values Lens`.

Without helm, the hints of a chart in the workspace still work.
A remote chart and the rendered manifests need helm: a message then offers to install it or to set `helmValuesLens.helmPath`.

A chart download that failed, such as one from a registry out of reach, fails again without a new try for an hour, across restarts of VS Code.
To try every failed download again, run `Reload Releases`.
A chart that downloaded but could not move into the cache, such as one that a virus scanner holds open on Windows, downloads again on the next read of the releases.

A chart version range such as `0.*` or `>=1.2 <2`, or no version, resolves to the newest version that the repository offers within it.
The extension resolves each range again once a day and on `Reload Releases`.
Where the repository gives no answer, the release keeps the version that the range resolved to before.
The hover names the version in its chart line.

One values file often feeds several releases, such as one chart deployed to staging and production.
The status bar names the release whose values the hints show, with the number of releases that read the file.
To pick another release or all of them, click it or run `Helm Values Lens: Select Release for Hints`.
The picker marks "All releases" as not recommended, since it puts a hint per release on each line.
Each entry names the chart and its version.
A chart from a folder of a Git source adds the revision that the source names, such as `web 0.0.0 @ v1.2.*`, since such a chart often keeps one version for every revision.
Releases of the same name carry the folder that tells them apart, such as `platform (staging) > web` and `platform (production) > web`.
An Application that a chart renders, such as `platform (staging) > web`, shares the entry of `platform (staging)` whenever both read the file.
Picking that entry shows the values of both.

To apply a quick fix, click the lightbulb next to the key or press `Ctrl+.` on its line.
The fixes work in values files and in the `helm.values` and `helm.valuesObject` blocks of an Application.

The commands, under `Helm Values Lens:` in the command palette:

| Command                                     | Effect                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Show Final Values`                         | Opens the merged values of a release, each line commented with the file and line that set it.            |
| `Show Rendered Manifests`                   | Opens the output of `helm template` for a release.                                                       |
| `Render Release`                            | Renders one release again.                                                                               |
| `Open Chart File`                           | Opens a template or values file of the chart, from the chart cache where it lives outside the workspace. |
| `Select Release for Hints`                  | Lets you pick the release whose values the hints show.                                                   |
| `Add Release from a Chart and Values Files` | Adds a release to the `helmValuesLens.releases` setting.                                                 |
| `Reload Releases`                           | Reads every release and chart again and downloads each chart whose download failed.                      |

The trace of a release lists each value with the layers that set it.
To print the trace of each release without VS Code, run `npm run trace -- <folder> [release]`.

### Give helm access to your charts

A chart outside the workspace downloads with `helm pull`, with the repositories and credentials that you gave helm.
A download that the server refuses names the command for its repository or registry, in the problem on the release and in the status bar tooltip.
After the command, run `Reload Releases` to download again.

For a Helm repository that asks for a sign-in, add it to helm with your user name and type the password at the prompt:

```sh
helm repo add example https://charts.example.com --username <user>
```

To pass a token from a variable, read the password from stdin:

```sh
echo "$CHARTS_TOKEN" | helm repo add example https://charts.example.com --username <user> --password-stdin
```

The extension then pulls each chart of that repository as `example/<chart>`, with the credentials and TLS files of the entry.
Before each download, it refreshes the index of the entry as `helm repo update example` does.
It reads the entries from the file that `helm env HELM_REPOSITORY_CONFIG` names.
For an entry that helm already lists without credentials, add `--force-update` to replace it.

For an OCI registry, sign in once:

```sh
helm registry login registry.example.com --username <user>
```

A cloud registry takes a token from its own CLI:

```sh
# GitHub Container Registry, with a personal access token that may read packages
echo "$GITHUB_TOKEN" | helm registry login ghcr.io --username <user> --password-stdin

# Amazon ECR, whose token expires after 12 hours
aws ecr get-login-password --region eu-central-1 \
  | helm registry login 123456789012.dkr.ecr.eu-central-1.amazonaws.com --username AWS --password-stdin

# Google Artifact Registry, whose token expires after an hour
gcloud auth print-access-token \
  | helm registry login europe-west3-docker.pkg.dev --username oauth2accesstoken --password-stdin

# Azure Container Registry
az acr login --name example --expose-token --output tsv --query accessToken \
  | helm registry login example.azurecr.io --username 00000000-0000-0000-0000-000000000000 --password-stdin
```

Once a token expires, the registry refuses the download: sign in again, then run `Reload Releases`.

A repository whose certificate comes from your own certificate authority needs that authority:

- For a Helm repository, add it to the entry: `helm repo add example https://charts.example.com --ca-file ca.crt`.
- For an OCI registry, add it to the trust store of your system, since the extension pulls with no `--ca-file`.

A chart in the workspace whose `Chart.yaml` or `requirements.yaml` lists dependencies that its `charts/` folder lacks gets them from `helm dependency build`, run on a copy in the storage of the extension.
A `requirements.yaml` replaces the dependencies of the `Chart.yaml`, as helm reads it.
The workspace stays as it was.
A dependency from a private repository or registry downloads with the credentials that you gave helm above, as a chart does.
A dependency in `charts/` wins over the built one of the same name.
The build runs again once `Chart.yaml`, `requirements.yaml`, a lock file or a `file://` dependency changes.
Without a `Chart.lock` or `requirements.lock`, a version range builds again once a day and on `Reload Releases`.
A failed build shows as a problem of the release.
The hints then lack the defaults of the dependencies until the next try.

A chart that an Argo CD Application or a Flux GitRepository takes from a Git repository loads from the checkout of that repository in the workspace, without helm.
Open the checkout in the workspace, or map its URL to a folder in `helmValuesLens.repositories`.

## How it orders the layers

Each tool hands Helm the values of a release in its own order, the last layer winning.
For Argo CD:

1. the defaults of each dependency under its alias, then the defaults of the chart
2. `helm.valueFiles`, in their order
3. `helm.values`, or `helm.valuesObject` once both are set
4. `helm.parameters`, as `--set` and `--set-string`

Helmfile puts `values` before `set` and `setString`.
Flux puts `valuesFrom` without a `targetPath` before `values` and the ones with a `targetPath` after.
Kustomize merges `valuesInline` into `valuesFile` as `valuesMerge` says, then adds each of `additionalValuesFiles`.
A Kustomize chart without `releaseName` or `nameTemplate` renders as `release-name`, the name that `helm template` gives it.

A map merges into the map below it key by key.
A scalar or a list replaces whatever sat at its path.
A `null` deletes the key.
A dependency whose `condition` or `tags` turn it off contributes no defaults.
The test suite compares the merged values with the `COMPUTED VALUES` of `helm install --dry-run=client` for each release.
Where `helmfile` and `kustomize` sit on the `PATH`, it compares with their output as well.

## Where it works

| Setup                        | What gets read                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Argo CD Application          | One source or `sources`. A chart from a Helm repository, an OCI registry or a folder, with or without a `helm` block. `$<ref>/<path>` values files.                                                                                                                                                                                          |
| App of apps                  | The Applications and ApplicationSets in the `helm template` output of a chart, nested a few levels deep.                                                                                                                                                                                                                                     |
| Argo CD ApplicationSet       | The `list`, `git`, `clusters`, `matrix` and `merge` generators. `clusters` reads the cluster Secrets in the workspace. A `templatePatch` gets merged into the template of each Application. Generators that read state outside the repository, such as `pullRequest` or `scmProvider`, yield no release and show a warning on the generator. |
| Helmfile                     | `helmfile.yaml` and `helmfile.yaml.gotmpl`. One release per environment where the environments render it apart.                                                                                                                                                                                                                              |
| Flux HelmRelease             | A chart from a HelmRepository, GitRepository, OCIRepository or HelmChart. `valuesFrom` ConfigMaps and Secrets from the repository or a kustomize generator.                                                                                                                                                                                  |
| Kustomize                    | `helmCharts` with `valuesFile`, `valuesInline`, `valuesMerge` and `additionalValuesFiles`.                                                                                                                                                                                                                                                   |
| A chart that nothing deploys | One release with the chart defaults. One more per `values-<name>.yaml` beside its `values.yaml`. A chart that another chart of the workspace lists as a dependency gets none.                                                                                                                                                                |

For any other order, add a release to the `helmValuesLens.releases` setting.

A repository URL resolves to a folder of the workspace in this order:

1. the `helmValuesLens.repositories` setting
2. the Git remotes of each checkout
3. the one folder whose path ends with the path of the URL

Each checkout shows its files as they stand.
A release warns where the `targetRevision` of an Application names another revision than the checkout holds, such as `targetRevision v1.2.0 differs from the branch main checked out in web`.
The extension resolves the revision as Argo CD does: a branch, a tag, a commit or a version constraint such as `1.2.*` over the tags.
It reads HEAD and the refs from the `.git` folder and starts no `git` process.
An empty `targetRevision`, `HEAD` and a branch or tag that the checkout lacks give no warning.
Each Application of an ApplicationSet warns the same way where the `revision` of its git generator differs from the checkout, such as `git generator revision v1.2.0 differs from the branch main checked out in web`.
A Flux HelmRelease with its chart from a GitRepository warns the same way where `spec.ref` of the GitRepository differs from the checkout.
The extension weighs the fields of `spec.ref` as source-controller does: `commit`, then `name`, `tag`, `semver` and `branch`.
A GitRepository without `spec.ref` takes the branch `master`.
The setting `helmValuesLens.diagnostics.revision` turns the warning off.
Until `helmValuesLens.gitSources` reads the revision itself, the warning names that setting with the value `cache`.
While the setting stays at `workspace`, the reason of a repository that the workspace lacks names it with the value `missing`.

### Read another revision from Git

With `helmValuesLens.gitSources` set to `missing`, a source whose repository the workspace lacks reads the revision that it names from a copy in the extension's storage.
A checkout in the workspace shows its files as they stand, whatever branch you work on.
With `cache`, a source whose checkout holds another revision reads that copy as well.
The hints of a values file in that checkout then leave out each release that reads another revision, such as `main` while you edit the file on a feature branch.
This covers the `targetRevision` of each Argo CD source, `$values` ref sources included, the `revision` of a git generator and the `spec.ref` of a Flux GitRepository.
The extension clones each such repository once with `git clone --mirror`.
It writes out the files of each commit that a release reads into a folder of their own.
Each mirror fetches again once its last fetch lies 10 minutes back, and on `Reload Releases`.
Each fetch reads the default branch of the remote, which an empty `targetRevision` and `HEAD` name, as Argo CD reads it.
The output logs the commit of each revision, such as `web: v1.2.0 resolved to` followed by the commit.
A source whose checkout holds the revision keeps reading the checkout.

Git takes credentials from its credential helper or the SSH agent and never asks for them.
A URL that carries a password, such as `https://ci:token@git.example.com/team/web.git`, does not clone, since the mirror would keep it on disk.
A clone or fetch that fails names its reason as the reason why the release could not load, such as `git has no credentials that the server accepts`.
The next try waits an hour, or until `Reload Releases`.
A fetch that meets a lock of another git process on the mirror, such as the fetch of another window, tries again a few seconds later.
Where the lock stays, the next fetch waits a minute.
A clone that this machine could not move into the cache, such as one that a virus scanner holds open on Windows, waits a minute as well.

A release that reads a revision from the cache takes its chart and its values files from there.
The hints of a values file in the workspace leave out such a release, since the release reads the copy of that file from the commit.
Its hover names the commit after the origin, such as `Argo CD Application (files of commit 4f9c1d2 from the Git cache)`.
Its links open the files in the cache.
An edit in the workspace reaches such a release once a push brings it into the revision and the next fetch reads it.
Quick fixes and Rename leave the files in the cache alone.

Charts from a Helm repository or an OCI registry get pulled once per version into the extension's storage.

A chart of the workspace takes the place of the download where it has the same name and version and comes from the project that publishes the repository.
That holds for a chart in the checkout that `helmValuesLens.repositories` maps the repository to.
It holds as well where a Git remote of the chart's checkout names the same owner on the same host as the repository.
A `home` or `sources` entry of its Chart.yaml counts the same way.
GitHub Pages, `raw.githubusercontent.com` and `ghcr.io` count as `github.com`.
GitLab Pages and `registry.gitlab.com` count as `gitlab.com`.
The hover names such a release with "(chart from the workspace)" after its origin.
Where the download fails, a chart of that project takes its place in another version as well, with a problem that names the version and the folder.
A chart of the same name from another project never takes the place of the download.

These stay out of the trace:

- A values file by URL.
- A parameter setting a list item (`list[0].name`).
- The globals that Helm copies from a parent into its dependencies at render time.
- Helmfile `secrets`.
- A Helmfile state file read with go-yaml v2, as Helmfile v0.x and `HELMFILE_GO_YAML_V3=false` read it.
  The trace reads it as Helmfile v1 does, where a plain `on` stays a text and `0777` gives 511.
- A plain date in a Helmfile state file, such as `2001-12-14`, which Helmfile hands helm as `2001-12-14T00:00:00Z`.
  The trace keeps the text as written.
- Helmfile template expressions beyond `.Environment.Name`, `.Release.Name` and `.Release.Namespace`.
  A layer holding another expression shows a warning on the release.
- Flux `valuesFiles` that leave out `values.yaml`: Flux then drops the chart defaults, which the trace keeps.
- A Flux chart from a Bucket, which sits in object storage such as S3, Google Cloud Storage or Azure Blob Storage, outside the workspace.
  The release shows a warning that names the bucket.
- A list of maps under Kustomize `valuesInline`, which Kustomize merges by a key such as `name`.
  The trace replaces it whole.
- A `$ref` to another file or a URL in a `values.schema.json`.
  The release shows a warning.
  That schema checks nothing.

## Settings

| Setting                               | Default     | Effect                                                                                                                                                                                      |
| ------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helmValuesLens.helmPath`             | `helm`      | The binary that downloads remote charts and renders the releases.                                                                                                                           |
| `helmValuesLens.hover.enabled`        | `true`      | Shows the layers of a key, a `.Values` read or a release in the hover.                                                                                                                      |
| `helmValuesLens.hover.showAllLayers`  | `true`      | Lists every values layer of the release in the hover, the ones that leave the key alone included.                                                                                           |
| `helmValuesLens.inlayHints.enabled`   | `true`      | Shows the final value next to each key and each `.Values` read.                                                                                                                             |
| `helmValuesLens.codeLens.enabled`     | `true`      | Shows the code lens above each release.                                                                                                                                                     |
| `helmValuesLens.completion.enabled`   | `true`      | Suggests keys and values in values files and the keys after `.Values` in a template.                                                                                                        |
| `helmValuesLens.diagnostics.enabled`  | `true`      | Marks unread keys, schema errors and releases that failed to load or render.                                                                                                                |
| `helmValuesLens.diagnostics.revision` | `true`      | Marks a release whose `targetRevision`, GitRepository `spec.ref` or git generator `revision` names another revision than its checkout holds.                                                |
| `helmValuesLens.gitSources`           | `workspace` | `missing` reads a Git source whose repository the workspace lacks from a clone in the extension's storage. `cache` reads a source whose checkout holds another revision from there as well. |
| `helmValuesLens.exclude`              | `[]`        | Folders that the search for releases skips, as globs relative to a workspace folder, such as `archive` or `**/old-charts`.                                                                  |
| `helmValuesLens.renderOnSave`         | `true`      | Renders each release with `helm template` once the workspace opens and after each save.                                                                                                     |
| `helmValuesLens.releases`             | `[]`        | Releases that no deployment file describes, each a chart folder with its values files, lowest first.                                                                                        |
| `helmValuesLens.repositories`         | `{}`        | Repository URLs mapped to folders, for a checkout whose remote and path name neither URL.                                                                                                   |

A path in `helmValuesLens.releases` or `helmValuesLens.repositories` takes one of these forms:

- An absolute path stays as written.
- `${workspaceFolder}` stands for the first workspace folder, `${workspaceFolder:api}` for the folder named `api`.
- A relative path in a `.code-workspace` file starts from the folder of that file.
- Any other relative path starts from the first workspace folder.

In a workspace of several folders, `Add Release from a Chart and Values Files` writes each path from `${workspaceFolder:name}`.

A release in the setting:

```jsonc
// .vscode/settings.json
{
    "helmValuesLens.releases": [
        {
            "name": "web-staging",
            "chart": "charts/web",
            "valueFiles": ["charts/web/values-staging.yaml", "overrides/staging.yaml"],
            "set": { "image.tag": "1.28" }
        }
    ],
    "helmValuesLens.repositories": {
        "https://git.example.com/acme/gitops.git": "gitops"
    }
}
```
