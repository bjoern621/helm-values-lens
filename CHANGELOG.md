# Changelog

## Unreleased

## v1.21.4 (2026-12-04)

### Fixed

- A chart at the root of a Git checkout takes its renders from disk after a restart (ran helm on every start, 32 s on one PC).
  The check for changed chart files skips the `.git` folder, which each `git status` may rewrite.
- `Reload Releases` and the first read of a day resolve each version range once (pulled `surrealdb 0.*` three times on one PC).
- The line `Rendering 4 releases with helm` names why each render ran again, such as `(4 with changed chart files)`.

## v1.21.3 (2026-12-04)

### Fixed

- A packaged dependency in `charts/` unpacks on Windows (failed with `tar: could not chdir to` where the path in the cache passed 260 characters).
- A chart deep in a Git repository checks out of the Git cache on Windows past 260 characters as well.
- An archive that does not unpack names its file and the words of tar (showed `Command failed: tar -xzf …`).
- The renders kept on disk show up sooner after a read on a busy VS Code (took 21.5 s for 109 renders).
  Each chart folder gets checked for changes once per read, all folders in one go.
- A chart of a version range such as `1.*` shows up at the version that it resolved to before, on `Reload Releases` and on the first read of a day (waited for the repository: 140 s on one PC).
  The range resolves again behind it, as does a build of dependencies with a range.
  A newer version reads the releases again.

## v1.21.2 (2026-12-04)

### Fixed

- Reading the releases takes seconds while other extensions keep VS Code busy (took minutes, such as 154 s for the walk over 493 folders).
  The walk over the workspace and the check of each chart's files for changes run beside VS Code in a thread of their own.
  The releases of the last start show up at once (took 9 s).
- The Helm Values Lens output names what changed for a render that ran again, such as `Renders on disk: 2 with changed values` (said `with changed inputs`).
- The times after a read name how long other work held VS Code, such as `Event loop blocked: 9.0 s in all, longest 290 ms`.
- The line of the walk names the folders that it covered, such as `Workspace walk: 46 ms for 44 folders`.

## v1.21.1 (2026-12-04)

### Fixed

- A template action beside a `.Values` read on one line shows the text that the render wrote, such as `{{ .Release.Name }}` in `key: tenants/{{ .Values.env.cluster }}/{{ .Release.Name }}/token` (showed nothing).

## v1.21.0 (2026-12-04)

### Added

- A start shows the releases of the last start at once, with their hints, while the releases get read again in the background.
  Quick fixes and rename wait until that read ends, since a line may have moved since.
- The Helm Values Lens output names what started each read of the releases, such as `a save of apps/web.yaml`.
  After the read, it lists how long each step took and the release or repository that took longest, such as `Git fetches: 120.0 s for web`.
- The Helm Values Lens output names the versions of the extension, VS Code and helm on each start.

### Fixed

- Reading the releases on a start with every render on disk takes about half as long, such as 2.8 s for 21 repositories (took 5.3 s).

## v1.20.0 (2026-12-04)

### Added

- A template action other than a `.Values` read shows the text that the render wrote, such as `web-production` after `{{ .Release.Name }}`.
  An assignment shows the value of its variable, such as `$name = web-production`.
- `helmValuesLens.gitSources` set to `missing` loads a Git source whose repository the workspace lacks from the Git cache, while a checkout in the workspace keeps its hints as you edit on a branch other than the one that the source names.
- The hover marks a values file that a release lists again after its chart defaults, such as the chart's own `values.yaml` under `valueFiles`, with "also the chart defaults".

### Changed

- A key in the values block of an Application that a template renders shows the value that a template action wrote, such as `IfNotPresent (= chart default)` after `pullPolicy: {{ include "web.pullPolicy" . }}` (showed `= chart default` or nothing).
- The hover of a `.Values` read names the release that renders the template, such as `platform (staging) renders this template with web.replicas = 3`, which tells it apart from a key of an Application that the template renders.
- The release picker and the hover of a release name the revision of a chart that comes from a folder of a Git source, such as `web 0.0.0 @ v1.2.*` (showed `web 0.0.0`).
- A map in a hint and in the hover shows its first keys, such as `{web, api, 3 more}` (showed `{5 keys}`).
  The hover of a map or a list shows its final value as YAML.
- A release whose repository the workspace lacks names `helmValuesLens.gitSources` with the value `missing`, such as `https://git.example.com/acme/web.git is not checked out in the workspace. Open its checkout in the workspace, or set helmValuesLens.gitSources to missing.` (named `cache`).

### Fixed

- The hover of a map that several layers set marks each of those layers as merged (marked each one final).

## v1.19.2 (2026-12-03)

### Fixed

- An Argo CD Application or a Flux resource reads a number in a text field as written, such as `targetRevision: 1.10` for chart version 1.10 (asked for version 1.1).
- A chart whose `templates` folder holds a link to a folder loads, with each linked folder read once (failed with `EISDIR: illegal operation on a directory`, or with `ELOOP` for a link back up the chart).
- A Git source that the cache cannot fetch without git names the cause as `git did not start. Install it and put it on the PATH of VS Code.` (showed `Error: git did not start.`).
- A `--set` parameter whose name starts with a member that every JavaScript object holds, such as `constructor.a` or `toString[0]`, sets its value (refused as `constructor holds no map`).
- `toJson` in an ApplicationSet with `goTemplate` writes a line separator (U+2028) or a paragraph separator (U+2029) as `\u2028` or `\u2029`, as Argo CD does (wrote the character as it stands).
- A chart with a folder named `values.yaml` or `values.schema.json`, or a file named `charts`, loads as helm reads it, without defaults, schema or dependencies from that entry (failed with `EISDIR: illegal operation on a directory` or `ENOTDIR: not a directory`, or showed the schema as broken).
- A dependency that `charts/` holds as a link to a chart folder loads as helm loads it (got left out with its defaults and its schema).
- A Helmfile release whose `chart` names a file, such as a chart archive, says that the reader reads no chart from a file (read the file as a chart folder and failed).
- A kustomize `helmCharts` entry whose local chart path leads to a file pulls the chart from its `repo`, as kustomize does (read the file as a chart folder and failed).
- An ApplicationSet with `goTemplate` reads a Go escape such as `"\x41"` in a string of an action. A string with an octal escape gives a release whose chart names that string as the reason (every ApplicationSet of the file went missing, with `Bad escaped character in JSON` in the output channel).
- A render on Windows waits a moment where a virus scanner or the search indexer holds a file of its scratch folder open (failed with `EBUSY` or `EPERM` after helm had rendered).
- An Argo CD Application with an empty `sources` list beside `source` reads its `source`, as Argo CD does (gave no release).
- A refused rename quotes a key with a dot or a slash in its name, such as `podAnnotations."example.com/team"`, as the hover does (wrote `podAnnotations.example.com/team`, which reads as three keys).
- A values file or a `--set` parameter with a key named `__proto__` keeps that key in the final values, as helm does (dropped the key and handed the keys below it to every object of the extension).
- A schema that requires a key named after a member of every object, such as `constructor`, marks the values that lack it, as helm does (passed them).

## v1.19.1 (2026-12-03)

### Fixed

- A rename that a values file blocks names that file as the hover does, such as `envs/prod.yaml` (showed the entry as the Application writes it, such as `$values/envs/prod.yaml`).
- On Windows, Open Chart File, Add Release and the Helmfile problems write a path with `/` between folders, such as `templates/deployment.yaml` (showed `templates\deployment.yaml`).
- The release picker and the output channel name the settings file of a release from `helmValuesLens.releases`, such as `.vscode/settings.json`, or the user settings (showed `charts/app/Chart.yaml:1`).
- A release whose chart folder lacks a `Chart.yaml` names the file from its workspace folder, such as `charts/web/Chart.yaml does not exist` (showed `ENOENT: no such file or directory` with the absolute path).

## v1.19.0 (2026-12-03)

### Changed

- The release picker marks "All releases" as not recommended, since it puts a hint per release on each line.

### Fixed

- In a workspace of several folders, the release picker, the Add Release picker, the final values view and the output channel name a file from its own workspace folder, such as `infra/apps/web.yaml` (showed `../../../infra/apps/web.yaml`).
  A file outside every workspace folder starts with `~` for your home folder, such as `~/infra/apps/web.yaml`.
- A Helmfile state file that two other state files include names them in its release names from their shared folder, such as `web (default, eu/helmfile.yaml)` (showed `web (default, ../eu/helmfile.yaml)`).

## v1.18.0 (2026-12-03)

### Added

- Typing `.Values.` in a chart template suggests the keys of the release, the keys that only your values files set included, such as `podAnnotations.team` from `values-production.yaml`.
  Each suggestion shows the final value of its key.
  Typing `.` inside `{{` suggests `Values` to start the read.
- The setting `helmValuesLens.completion.enabled` turns the suggestions off.
- The setting `helmValuesLens.hover.enabled` turns the hover off, while the hovers of other extensions stay.

## v1.17.1 (2026-12-03)

### Fixed

- A chart with a packaged dependency under `charts/` loads without holding the other extensions of the window while tar unpacks the dependency (held them until tar ended).
- A window closed while tar unpacked a dependency leaves no half chart behind (later reads took the half chart as unpacked and missed its files).
- Two windows that download one chart or one version range at once share the download that finished first (the later one failed with `ENOTEMPTY` or replaced the folder that the other read).
- A clone of the Git cache that this machine could not move into place, such as one that a virus scanner held open on Windows, gets tried again after a minute (waited an hour, as for a remote out of reach).
- A render kept on disk removes the half writes that a closed or crashed window left in the folder of renders (kept them for 30 days).
- A chart repository shares one download and one failed try whatever its trailing slash, such as `https://charts.example.com/` (downloaded each spelling apart and tried each again).
  A registry with and without `oci://` shares them as well.
- A Helmfile chart or a Flux OCIRepository that names an OCI chart with two trailing slashes, such as `oci://registry.example.com/charts/web//`, downloads the chart `web` (asked for a chart without a name).
- The other extensions of the window keep running while each release looks for its render on disk (each look held them for the time it took to list the files of its chart, about 2 ms for a chart of 300 files).
- A chart repository whose URL carries a password names the URL without it in the log, in the problems and in the cache (wrote the password into each of them).
- With `helmValuesLens.gitSources` set to `cache`, an Argo CD source with an empty `targetRevision` or `HEAD` follows a remote that makes another branch its default, on the next fetch (kept the default branch of the clone with git 2.47 and earlier).
- Two windows of VS Code that fetch one repository of the Git cache at once both get the new commits (the later one could fail on a lock of the other and skip fetches for an hour).
  A lock that stays, such as one that a crashed git process left behind, holds the next fetch for a minute.
- A chart whose dependencies got built in the storage of the extension renders as fast as a chart that holds them in `charts/` (copied the whole chart folder on each render, 0.5 s for a chart beside 3000 files).
- A version range of a dependency keeps its last build while each daily refresh fails (the cleanup of builds that no window read for 30 days could delete it).
- A failed chart download or dependency build names the cause that helm prints on a line of its own, such as `line 6: key "version" already set in map` under `yaml: unmarshal errors:` (named the line above it alone).
- A failed dependency build names why helm could not reach each repository, such as `connection refused` (named the index that helm missed afterwards, `no cached repository for helm-manager-...`).
- Under helm 3, a failed download names why the index of its repository did not download (named `helm repo update example did not download the index`).
- The problem marker and the output channel show every line of the error of a chart that does not load, such as the cause that `tar` prints for a broken archive in `charts/` (showed `Command failed: tar -xzf ...` alone).
  The status bar tooltip keeps the first line.
- A `helm template` that runs out of time names the wait, `no answer within 60 s` (showed `Command failed: helm template ...`).
- A command of the Git cache on the mirror alone, such as writing out the files of a commit, names the 60 s that it waited (named 120 s).
- A `helm env` that hangs holds a chart download or a dependency build for 10 s at most (held it until helm ended).
- A broken archive in `charts/` fails its chart on each read of the releases (the next read left the dependency out without a word).
  An archive that `tar` cannot unpack within 30 s fails its chart (`tar` held the extension host for as long as it ran).
  A missing `tar` gets named (showed `spawnSync tar ENOENT`).
- A `Chart.yaml` that does not parse gets named in the error, such as `charts/cache/Chart.yaml does not parse: Map keys must be unique at line 3, column 1:` (named the line and the column alone).
- The hints of two releases of one name open on the title that tells them apart, such as `platform (staging): ` and `platform (production): ` (both opened on `platform: `).
- The note on an `elementsYaml` or a file of a Git generator that does not parse names the cause alone, such as `elementsYaml does not parse: Missing closing "quote at line 1, column 7:` (put `YAMLParseError: ` in front of it).
- A values file, an Argo CD Application and a kustomization merge a `<<` key as helm, Argo CD and kustomize do: a merged key wins over the same key above the `<<` key (kept the key above).
  A second `<<` key in one map wins over the first (kept the first).
- A key that a `<<` key or an alias brings into a map of values shows its hints at the key that holds the `<<` key or the alias (showed them at the anchored map, or recorded the key under the path `Symbol(<<)`).
  A rename of such a key leaves the anchored map alone.
- A dependency in a Chart.yaml of the workspace takes the fields of a `<<` key below its own keys, as helm reads it (kept the keys above the `<<` key).
- A quoted `"<<"` key stays a key of its own (merged the map under it).
- The note on a `templatePatch` that does not parse names the cause on one line, such as `templatePatch does not parse as YAML (Flow sequence in block collection must be sufficiently indented and end with a ] at line 1, column 9)` (put the lines of the patch around the error into the note).
- A Flux HelmRelease reads `spec.values` as kustomize-controller builds it: `mode: 0777` gives 511 (gave 777).
- The "Chart defaults" release of a Chart.yaml that quotes its `"name"` key points at that key (pointed at the first line).
- An Argo CD Application, an ApplicationSet or a Helmfile state file that holds a YAML error names the error and its line in the output, as a Flux HelmRelease does (showed nothing).
- A kustomize `helmCharts` entry takes the fields that a `<<` key merges into it (missed them: a merged `name` left the chart unresolved).
- A Helmfile state file and its environment values read as Helmfile v1 reads them, with go-yaml v3.
  A plain `0777` reads as 511, `1_000` as 1000 and `0X1F` as 31 (read 777 and the texts `1_000` and `0X1F`).
  A release with `installed: off` or an `installedTemplate` that renders `"no"` stays out (showed the release, or a problem).
  A label keeps its text as written, such as `0777`.
- An ApplicationSet reads `elementsYaml` and the files of a git files generator as Argo CD does, with go-yaml v2: a plain `on` reads as `true` and `1_000` as 1000 (kept the texts `on` and `1_000`).
  `toYaml` quotes a text such as `"on"` (wrote it bare, which Argo CD reads back as `true`).
- The final values view quotes a text such as `"on"` (wrote it bare, which helm reads back as `true`).
- Under `goTemplate: true`, a matrix generator keeps the value of its first generator where both set one key, as Argo CD does (took the value of the second).
- Without `goTemplate`, a matrix generator yields no Application where its two generators give one key different values, as in Argo CD (took the value of the second).
  A note at the generator names the key.
- In a Helmfile state file, a `null` in a later entry of one `values:` list replaces the value of an earlier entry, as helmfile does (kept the earlier value).
  A `null` in the top-level `values:` of a later part replaces the earlier value as well.
- A Helmfile list of environment values such as `[null, c]` merges item by item over the defaults or an earlier part, as helmfile v1 does (replaced the list whole).
  A `null` item keeps the item of the earlier list.
- A chart that lists its dependencies in a `requirements.yaml` gets them built and shows their defaults, as helm does (read the `Chart.yaml` alone).
  A `requirements.yaml` replaces the dependencies of the `Chart.yaml`.
  A `requirements.lock` pins them as a `Chart.lock` does.

## v1.17.0 (2026-12-03)

### Added

- The message of a failed `helm template` offers `Show Output`.
- With `helmValuesLens.gitSources` set to `cache`, a Git source renders the revision that it names where the checkout holds another one or the workspace lacks the repository (showed a revision warning or no release).
  That covers Argo CD Applications, ApplicationSet git generators and Flux GitRepositories.
  Git clones the repository into the storage of the extension and takes credentials from its credential helper or the SSH agent.
  The hover names the commit, such as `(files of commit 4f9c1d2 from the Git cache)`.
  The hints of a values file in the workspace leave out a release that reads another revision of that file.
- While `helmValuesLens.gitSources` stays at `workspace`, a revision warning and the reason of a repository that the workspace lacks name that setting, such as `https://git.example.com/acme/web.git is not checked out in the workspace. Open its checkout in the workspace, or set helmValuesLens.gitSources to cache.` (named the missing checkout or the other revision alone).

### Fixed

- The output channel shows the whole error of a failed `helm template`, such as each value that the schema of the chart refuses (showed its first line, `values don't meet the specifications of the schema(s) in the following chart(s):`).
- The output channel shows the failed render of a chart that renders Applications (showed it as a problem marker alone).
- The problem marker, the message and the status bar tooltip of a failed render name the error of helm where helm logs a line before it (named that line, such as `level=INFO msg="warning: ..."`).
- On Windows, a chart download moves into the cache while a virus scanner or the search indexer holds a file of it open (failed with `EPERM: operation not permitted, rename`).
- A chart download that cannot move into the cache downloads again on the next read of the releases (blocked the chart for an hour, as a failed download does).
- Two windows of VS Code that download the same chart at once keep their downloads apart (could remove or move each other's half download).
- A chart of the workspace that another chart lists under `dependencies`, by name or by a `file://` path, gets no release with its own defaults (showed one whose render failed where its schema asks the parent for values).
  A release with the defaults of a chart that nothing deploys logs a failed render at the info level (logged a warning).
- An Argo CD source with `path: .` renders the chart at the root of its checkout (looked for `NaN/Chart.yaml`).
  An ApplicationSet template with `path: .` and a kustomization with `helmGlobals.chartHome: .` find their charts as well.
- An Argo CD source field set to null, such as `chart: ~` or `releaseName: ~`, counts as missing, since Kubernetes drops it (read the text `null`).
- A plain `.`, `-.` or `.e3` in a values file or a manifest reads as text, as helm and Argo CD read it (read NaN).
- A plain `0X1F`, `0B101` or `0O12` in a values file or a manifest reads as a number, as helm and Argo CD read it (read text).
- A Helmfile release with `version: 1.10` asks for chart version `1.10`, as Helmfile reads it (asked for `1.1`).
  A name, a namespace or another text field keeps a plain number as written as well.
- A chart of the workspace whose `charts/` folder lacks the dependencies that its `Chart.yaml` lists renders with them (stopped with `found in Chart.yaml, but missing in charts/ directory` until you ran `helm dependency build`).
  The hints show the defaults of those dependencies.
  The extension runs the build on a copy in its storage and leaves the workspace as it was.
  A refused download names the command that gives helm credentials, as a chart download does.

## v1.16.0 (2026-12-03)

### Added

- A warning icon with a count in the status bar sums up the releases that could not load their chart or render, and the problems of the releases and their files.
  Its tooltip lists them by kind, such as `api: chart download refused` under "2 releases could not load the chart", whichever file the editor holds.
  A click opens the Problems panel (showed them in the Problems panel and the output alone).

## v1.15.0 (2026-12-01)

### Added

- An ApplicationSet that a chart renders shows a release for each Application that it generates, at `template.metadata.name` in the chart template, and its reason for yielding fewer as a problem of the release of the chart, such as `ApplicationSet previews, generator 0: the pullRequest generator reads state outside the workspace (templates/sets.yaml)` (showed nothing).
- An ApplicationSet with a `clusters` generator shows a release for each cluster Secret in the workspace that its selector matches, plus `in-cluster` where Argo CD adds it (showed none).
- An ApplicationSet with a `templatePatch` shows the value files and values that the patch sets for each element (showed no release).
- An Argo CD Application, or one that an ApplicationSet generates, whose `targetRevision` names another branch, tag or commit than its checkout holds shows a problem, such as `targetRevision v1.2.0 differs from the branch main checked out in web` (showed the values of the checkout as those of the release).
- A Flux HelmRelease whose chart comes from a GitRepository with a `spec.ref` that names another branch, tag or commit than the checkout holds shows a problem, such as `spec.ref.tag v1.2.0 of the GitRepository web differs from the branch main checked out in web` (showed the values of the checkout as those of the release).
- Each Application of an ApplicationSet whose git generator names a `revision` other than the checkout holds shows a problem, such as `git generator revision v1.2.0 differs from the branch main checked out in web` (showed the Applications of the checkout as those of the revision).
- The setting `helmValuesLens.diagnostics.revision` turns off the problem for a `targetRevision`, `spec.ref` or git generator `revision` that differs from the checkout.
- A path in `helmValuesLens.releases` or `helmValuesLens.repositories` may start with `${workspaceFolder}` or `${workspaceFolder:api}`.
- A chart download that the repository or registry refuses names the command that gives helm credentials, such as `helm repo add <name> https://charts.example.com --username <user>` or `helm registry login registry.example.com`.
- The tooltip of the status bar lists each running download and render with its time.

### Changed

- The status bar names the chart that downloads, the version range that resolves or the release that renders while the extension reads the releases, such as `Downloading web 1.2.0 (+2) · 12/40 releases` (showed `Reading releases 12/40` throughout).
- A render of `helm template` survives an update of the extension and serves every window that holds the release, a window without a folder included (rendered every release again after each update and once per workspace).
- A relative path in the settings of a `.code-workspace` file starts from the folder of that file, as the `folders` of that file do (started from the first workspace folder, which `${workspaceFolder}/` in front of the path keeps).
- In a workspace of several folders, `Add Release from a Chart and Values Files` writes each path from `${workspaceFolder:name}`.
- The hover names the layer of the open file in bold, marked "(this file)" (showed its name in green).

### Fixed

- A packaged dependency of a packaged dependency in a folder with a long path loads (stopped the release with `ENAMETOOLONG`).
- A chart version range such as `0.*`, or no version, downloads the newest matching version once a day and on `Reload Releases` (stayed at the version of its first download).
- A chart from a Helm repository that `helm repo add` lists downloads with the credentials and TLS files of that entry (downloaded without them, which a private repository refused with `401 Unauthorized`).
- A helmfile release whose chart comes from a repository with a template expression in its URL, such as `{{ requiredEnv "REPO" }}`, names that expression as the reason its chart stays unresolved (looked the chart up at a broken URL).
- A state file run from a `helmfiles:` entry with `inherits: [environments]` starts from the environment values, the top-level values and the kube context of its caller and runs in an environment that it does not declare itself (named the environments as left out).
- A helmfile state file whose parts each set `kubeContext` for the environment takes the one of the first part, as helmfile does (took the last).
- A state file run from a `helmfiles:` entry with `inherits:` takes the repositories, `helmDefaults.kubeContext`, common labels and templates of its caller where it lacks its own (named each as left out).
- A helmfile `helmfiles:` entry with a key under `inherits:` that helmfile refuses, such as `repos`, runs no state file and shows a warning on it that lists the keys helmfile takes (ran the state file).
- A helmfile values glob such as `values/*.yaml` matches a file that the editor holds unsaved (named the file missing until it got saved).
- A helmfile values file whose path or glob leads to a folder names the folder in the problems of each release (stopped the reader with `EISDIR`).
- A values file or a file parameter whose path leads to a folder shows the problem `the path leads to a folder` on its release (dropped the release with `EISDIR`).
- A helmfile `helmfiles:` glob such as `work*` that matches a folder shows the releases of each `*.y*ml` and `*.y*ml.gotmpl` file in it, as helmfile reads them (showed none).
- A file such as `helmfile.d/values.gotmpl` shows no releases, as helmfile reads `*.y*ml` and `*.y*ml.gotmpl` files of `helmfile.d` alone (read it as a state file).
- A helmfile `helmfiles:` entry whose path matches no file or folder shows the warning `no matches for path: missing/*.yaml` on it, as helmfile stops with that error (showed nothing).
- A helmfile `helmfiles:` entry with a selector label that helmfile refuses, such as `tier = worker`, or with `selectorsInherited: true` beside `selectors` shows a warning on it and runs no state file (matched the label with its blanks trimmed, or took the selectors of the entry).
- A helmfile state file that a `helmfiles:` entry names two levels down or deeper shows its releases with the values and the selectors handed down the chain, as helmfile runs it (showed releases that the selectors drop, without the values of the state files further up).
- A helmfile `helmfiles:` entry with `selectors: []` shows every release of the state file it names, as helmfile filters by a list with selectors alone (showed none).
- A helmfile `releases:` that holds a map in place of a list, an entry of it that holds no map, and a missing base of a state file without releases each show a warning on their line (showed nothing).
- A plain `off`, `on`, `yes` or `no` in the `valuesObject` of an Argo CD Application or in a kustomize `valuesInline` reads as a boolean, the way kubectl and kustomize read it (read as text).
- An alias such as `*base` or a merge key `<<: *base` in an Argo CD Application, an ApplicationSet, a Flux HelmRelease or a kustomization resolves to the values that its anchor marks (showed the alias as a map with a `source` key and `<<` as a key of its own).
- A kustomize `helmCharts` entry without a `name` shows the problem `chart name cannot be empty`, as kustomize refuses it (showed a release of a chart with no name or of the whole `charts` folder).
- An Argo CD Application, or one that an ApplicationSet generates, whose source has no `helm` block and leads to a folder with a `Chart.yaml` shows a release, as Argo CD renders the folder with Helm (showed none, or the chart alone with its defaults).
- An Argo CD Application or a Flux HelmRelease with a `spec` but without `metadata.name` shows a warning on its `kind`, such as `the HelmRelease sets no metadata.name` (showed nothing, or a release without a name).
- A Flux HelmRelease or a kustomization with `helmCharts` that holds a YAML error names the error and its line in the output, such as `the HelmRelease holds a YAML error: Nested mappings are not allowed in compact mappings (apps/web.yaml:8)` (showed nothing).
- A file that a reader of Argo CD, Flux, Helmfile or kustomize fails on names the reader and its error in the output, such as `readFluxHelmReleases failed: ... (apps/web.yaml:1)` (dropped the error in silence).
- An Application or ApplicationSet that a chart renders from a template that does not parse as YAML, even with its actions blanked out, takes the code lens and the links of the release that renders it (took the first line of the template).
- A kustomize `helmCharts` entry that holds no map, or a `helmCharts` that holds no list, shows a warning on it (showed nothing).
- A plain `off`, `on`, `yes`, `no`, `y` or `n` in a values file shows as a boolean in the hints and the trace, the way Helm reads it (showed the text).
- A quick fix that moves or renames a key, and a value completion, quote a string such as `"off"` that Helm would read as a boolean (wrote it bare).
- The render keeps a string `"off"`, `"on"`, `"yes"` or `"no"` from inline values, `valuesObject` or Flux `values` a string (turned it into a boolean).
- An ApplicationSet that yields fewer Applications than it describes shows why, as a warning on the generator or on the name of the set, such as `ApplicationSet previews, generator 0: the pullRequest generator reads state outside the workspace` (showed nothing, in the editor and in the output).
- An ApplicationSet generator with a `selector` shows a release for each parameter set that the selector matches, inside a matrix as well (showed no release).
- An Argo CD Application with several Helm sources shows a release for each, such as `web/web` and `web/api`, with its code lens on the line of its source (showed the first source alone).
- Ctrl+Click on a values file of an Argo CD Application opens the file of that Application's chart (opened the file of another chart where two named the same path, such as `./values.yaml`).
- On Windows, a click on a file in a hover opens that file (did nothing).
- A click on a file with `#` or `?` in its name opens that file (opened none).
- On Windows, a file whose path differs in case from the one a release names, such as `C:\git` against `c:\git` or `Values.yaml` against `values.yaml`, shows its hints, code lens and problems (showed none).
- An Application with `ignoreMissingValueFiles: true` shows no problem for a values file that does not exist (warned that the file does not exist).
- Each file in `helm.fileParameters` sets its key to the text of the file, in the hints and in the render (left the key out).
- An open "Final values" document shows the values after each change to a values file (kept the values from when it opened).
- A chart reads its dependencies and its schema again after `helm dependency update` or a change to `values.schema.json` outside VS Code (waited for `Reload Releases`).
- The search for releases reads the remotes of each checkout from its Git config (started `git` once per checkout and held the window, most of all on Windows).
- Typing in a large workspace reads and parses a release file once per change (read and parsed every Argo CD, Flux, Helmfile and kustomize file on each pause in typing).
- Typing in a workspace of many ApplicationSets parses each ApplicationSet file once per change (parsed all of them on each pause in typing).
- A Flux `valuesFrom` entry with `optional: true` shows no problem where its ConfigMap or Secret does not exist (warned about it).
- An ApplicationSet with `goTemplate: true` and without `missingkey=error` writes `<no value>` for a key that a generator element lacks, as Argo CD does (left the Application out).
- A `values` entry of a generator inside a matrix that names a parameter of that generator, such as `{{ .server }}` or `{{ .path.basename }}`, takes the value of that generator, as Argo CD renders it (wrote `<no value>`).
- An Argo CD parameter or a Flux `targetPath` value in braces, such as `{a,b}`, shows up as a list, as Helm reads it (showed the text).
- An Argo CD parameter with a comma, such as `a,b`, renders as one value, as Argo CD passes it (the render failed with `key "b" has no value`).
- A Helmfile `set` value keeps its braces, commas and backslashes, as Helmfile passes it (the render read `{a,b}` as a list and failed on `a,b`).
- A Helmfile `set` or `setString` entry with `values:` sets its key to that list, as Helmfile passes it (left the key out with a problem).
- A Helmfile `set` entry with `file:` sets its key to the text of the file, as `--set-file` does (left the key out with a problem).
- A Helmfile state file ending in `.gotmpl` fills `.Values` from `values:` and the environment (left each layer that read it unread).
- A Helmfile template reads `.StateValues`, `.Environment.Values`, `default`, `quote`, `get` and `toJson` (left the layer unread).
- A Helmfile values file ending in `.gotmpl` reads `.Release.Labels`, `.Release.Chart` and the values of the state file (left the layer unread).
- A Helmfile state file split by `---` takes the releases of the last part that lists any, as Helmfile does (showed the releases of every part).
- A Helmfile state file with `bases:` shows the releases, environments and values of each base, as Helmfile merges them (left the bases out).
- A Helmfile base that does not exist, or that names a base of its own, shows a problem on each release (left the base out without a word).
- A Helmfile state file that a `helmfiles:` entry names, through a path, a folder or a glob, shows its releases with the values of the entry and in each environment of the calling state file, as Helmfile runs it (ignored the values, and showed nothing for a file not named `helmfile.yaml`).
- A `helmfiles:` entry with `selectors` shows the releases that its selectors pick (showed every release of the file).
- A Helmfile release that merges a template through `<<: *name` shows the chart, the namespace and the values of the template (showed none of them).
- A Helmfile values map that holds an alias such as `*common` or a `<<` key reads the values that the anchor marks (read a key `source` or a key `<<` in their place).
- A Helmfile environment, `helmDefaults` or `commonLabels` that takes its keys through `<<` passes them on, as Helmfile does (left them out).
- A Helmfile release with `inherit:`, or a state file with `defaultInherit:`, shows the values, `set` entries and labels of each template that it names, except those that `except:` drops (left the template out).
- A Helmfile release whose `condition`, `conditionTemplate` or `installedTemplate` turns it off drops out, as `helmfile template` skips it (showed it with its values).
- A Helmfile release whose `condition` reads values that the extension cannot read, such as a remote values file, stays with a problem that names them (dropped out where the readable values turned it off).
- A Helmfile `condition` that Helmfile refuses, such as one that does not end in `.enabled` or names a key that the values lack, shows a problem on its release.
- A Helmfile release with `valuesPathPrefix` reads each values file from behind that prefix, as Helmfile does (warned that the file does not exist).
- A Helmfile values path with a glob, such as `values/web*.yaml`, reads the file that it matches (warned that the file does not exist).
- A Helmfile glob under the `values` of an environment reads each file that it matches (left the environment values unread).
- A Helmfile values glob of a release that matches several files shows a problem, as Helmfile refuses it.
- A Helmfile values template that reads `.Release.KubeContext` gets `helmDefaults.kubeContext` where the release sets none, as Helmfile fills it (got an empty text).
- An entry of the legacy Helmfile field `env` shows up as a layer that names its environment variable, such as `IMAGE_TAG`, which the trace leaves out (left the entry out without a word).
- A Helmfile `set` entry in a state file without `.gotmpl` passes `{{ }}` as written, as Helmfile does (rendered it).
- The problem of a Helmfile layer that the trace leaves out names why, such as "which reads the environment variable REGION" or "which fails, since nothing sets .Values.region".
- A Flux `targetPath` value with a bare comma, such as `a,replicas=2`, sets both values, as Flux hands them to Helm (showed the text).
- A parameter with a list index, such as `hosts[1]`, sets that item of the list from the values files, as Helm does (left the parameter out).
- An Argo CD parameter with `forceString: true` wins over a plain parameter of the same name, since Helm applies every `--set-string` after every `--set` (the lower parameter won).
- A parameter that Helm refuses, such as an index into a text, names Helm's reason in the release.
- A hover shows a description from `values.schema.json` as written (rendered its links, images and HTML, which a remote chart controls).
- A hover or a suggestion shows a value with a backtick in full (cut its code span short).
- A bare link, `www.` name or mail address in a schema description shows as text (turned into a link).
- A checkout whose remote names a port, such as `ssh://git@git.example.com:2222/team/web.git`, serves an Application that names `https://git.example.com/team/web.git` (fell back to a folder of the same name).
- A `repoURL` ending in `.git/` finds its checkout (found none).
- A release takes a chart of the workspace in place of the download only where that chart comes from the project that publishes the repository, with "(chart from the workspace)" in its hover (took any chart of the same name and version, whose templates may differ).
- A release whose chart does not download shows why in the list of releases that did not load (took a chart of the same name from the workspace, whose templates may differ from the chart of the release).
- A checkout whose remote takes a `url.<base>.insteadOf` rule from `~/.gitconfig`, `~/.config/git/config` or a file they include, such as `ex:team/web.git`, serves the Application that names the rewritten URL (found no checkout).
- A repository that the workspace lacks matches no folder deep inside another repository that shares its last name (loaded the chart from that folder).
- A Kustomize chart without `releaseName` renders as `release-name`, as `kustomize build` names it, or as its `nameTemplate` (rendered as the name of the chart).
- An Argo CD Application that a dependency packaged under `charts/` renders shows up as a release, with its hints on the lines of its template (showed no release).
- A Flux chart from a Bucket names the bucket that holds it, which the workspace cannot read (said that a Bucket gets no lookup).
- A dependency of a dependency, such as `charts/web/charts/cache` as a folder or as a `.tgz`, adds its defaults under `web.cache` and checks them against its `values.schema.json` (was left out).
- A dependency of a dependency turns on and off by its `condition` and `tags`, as Helm decides (was left out).
- An Argo CD Application that a dependency of a dependency renders shows up as a release (showed no release).

## v1.14.0 (2026-12-01)

### Changed

- A hint sets the final value off with a colon: `overridden: 3 by values-production.yaml` (read `overridden to 3 by values-production.yaml`).

## v1.13.0 (2026-12-01)

### Changed

- A hint names the final value before the file that sets it: `overridden to 3 by values-production.yaml` (VS Code cuts a long hint at its end, which hid the value).
- A values file far from the current file shows up by its path from the workspace folder, such as `envs/prod/values.yaml` (showed `../../../envs/prod/values.yaml` or its entry in `valueFiles`).

### Fixed

- On Windows, a hint names a values file by its path (showed a row of `..\`).
- On Windows, a chart template shows the final value after each `.Values` read (showed none).

## v1.12.0 (2026-12-01)

### Added

- Settings that turn off the inlay hints, the code lens or the problem markers: `helmValuesLens.inlayHints.enabled`, `helmValuesLens.codeLens.enabled` and `helmValuesLens.diagnostics.enabled`.
- `helmValuesLens.exclude` lets you skip folders in the search for releases, such as `archive` or `**/old-charts`.

### Fixed

- The search for releases runs in the background (froze the window in a workspace of many folders).
- Typing reuses the last search for releases until a file gets created or deleted (searched every folder again on each pause).
- A missing helm binary shows one message with buttons to install Helm or open `helmValuesLens.helmPath` (each release showed `spawn helm ENOENT`).
- A remote chart downloads as soon as helm works (waited an hour after a missing helm).
- The release pickers say why they hold no release and offer to add one (opened empty).
- Adding a release for a chart alone in the workspace skips the list of values files (opened empty).
- On Windows, adding a release lists the values files near the chart first.
- On Windows, a refused rename names the chart that holds the key.

## v1.11.0 (2026-12-01)

### Changed

- The status bar shows "Finding releases" while the extension searches the workspace folders.

### Fixed

- The extension starts when VS Code's search for YAML files times out, as in a workspace of many root folders (left it without hints).

## v1.10.2 (2026-11-23)

### Changed

- One entry of the release picker covers an Application and the Applications that its chart renders (listed each apart).
- The release picker shows the entry that the hints follow on top, marked "current".

## v1.10.1 (2026-11-23)

### Removed

- The "Rendered in" line of the hover, which matched the value as text in the manifests and named resources that never read the key.

## v1.10.0 (2026-11-23)

### Added

- The extension comes from the VS Code Marketplace, with an icon of its own.
- Next to each key of a values file, a hint names the layer that overrides it and the value that the release ends up with.
- Next to each `.Values` read in a chart template, a hint shows the final value.
- The hover over a key or a read lists every layer of each release that reads the file, lowest first, each linked to its line.
- A warning marks a key that no chart reads, with a quick fix that renames it to the key a typo away.
- An error marks a value that the chart's `values.schema.json` rejects.
- Suggestions while you type a key or a value come from the chart defaults, its templates and its schema.
- `F12`, `Shift+F12` and `F2` jump to, list and rename a key across values files and templates.
- The layer order comes from Argo CD Applications and ApplicationSets, Helmfile, Flux HelmReleases and Kustomize.

### Changed

- The code lens above a release counts every values layer, the chart defaults included, and names the chart in its link.

### Fixed

- A hint, a hover or a log line names one key, item, resource or release in the singular, such as "{1 key}" (showed "{1 keys}").
- The hover over a key that one other release reads says "1 other release reads this file" (showed "read").
- `Reload Releases` reads a chart's `values.schema.json` and `values.yaml` again after an edit outside VS Code.
