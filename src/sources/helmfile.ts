import { existsSync, readdirSync } from "node:fs"
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path"
import {
    goYamlV3Bool,
    isMap,
    isScalar,
    isSeq,
    type Node,
    parse,
    positionsOf,
    resolvedIn,
    type YAMLMap
} from "../yaml"
import type { ChartRef, LayerSource, Parameter, ReleaseSpec } from "../argo"
import { hasOciScheme, helmRepository, splitOciChart } from "../chart"
import { isPlainMap, sameValue } from "../coalesce"
import { fromSharedFolder, isFolder, pathFrom, sameFile } from "../paths"
import { countOf } from "../text"
import type { KeySite } from "../yamlPaths"
import { renderTemplate, type Rendering, type TemplateData, type UnreadAction } from "./goTemplate"
import type { SourceContext, SourceReader, WorkspaceFile } from "./types"
import {
    addNote,
    type At,
    existsInWorkspace,
    lineOf,
    mapAt,
    mapDocuments,
    mapsAt,
    missingLayer,
    nodeAt,
    objectLayer,
    parameterSite,
    pushNote,
    readWorkspaceText,
    scalarAt,
    scalarText,
    textAt
} from "./yamlNodes"

const HELMFILE_NAME = /^helmfile\.ya?ml(\.gotmpl)?$/
/** The state files of a folder, as `findDesiredStateFiles` of helmfile globs `*.y*ml` and `*.y*ml.gotmpl` in it. */
const HELMFILE_D_ENTRY = /\.y.*ml(\.gotmpl)?$/
/** Helmfile splits a state file into parts at each line that holds `---` alone, and renders each part on its own. */
const PART_SEPARATOR = /\r?\n---\r?\n/g
/**
 * Stands in for a template expression that the reader leaves unrendered, to keep the YAML parseable.
 * It keeps the length of the expression where it can. The columns after it stay in place.
 */
const PLACEHOLDER = /§(\d+)§+/g
const PLACEHOLDER_MARK = "§"
const DEFAULT_ENVIRONMENT = "default"
/** The keys that `inherits:` of a `helmfiles:` entry takes, as `allowedInherits` of helmfile lists them. */
const INHERITS = [
    "repositories",
    "helmDefaults",
    "commonLabels",
    "apiVersions",
    "kubeVersion",
    "templates",
    "environments"
]
/** How often helmfile renders the fields of a release before it gives up on a field that keeps changing. */
const RELEASE_PASSES_MAX_COUNT = 6
const LEFT_OUT = "which the trace leaves out"

/**
 * Finds the releases of a helmfile and the layers that helmfile hands Helm, in the order of
 * `namespaceAndValuesFlags` in `pkg/state/state.go` of helmfile v1:
 * - `valuesTemplate`, which helmfile puts in front of `values`.
 * - `values` in their order. A string names a file relative to the helmfile and a map holds the values.
 * - `secrets`, which helm-secrets decrypts and the trace leaves out.
 * - `setTemplate` and `set` as `--set`, then `setString` as `--set-string`, then each `set` entry with a `file` as `--set-file`.
 *   Helm applies the flags in that order, whatever their order on the command line.
 * - `env`, which sets each key from an environment variable of the shell that runs helmfile and which the trace leaves out.
 *
 * Helmfile reads a state file in two passes, which the reader follows:
 * - The state pass renders each part of a state file ending in `.gotmpl` as a Go template.
 *   `.Values` holds the values of `values:` and of the environment, as the parts before it set them.
 * - The release pass renders the name, chart, namespace, version and labels of each release, its `values` paths,
 *   `valuesTemplate`, `setTemplate`, `secrets` and every `.gotmpl` values file. It leaves `set` and `setString` as they stand.
 *   `.Release` holds the fields of the release.
 *
 * An expression that the reader cannot render leaves its layer unread with a problem, or its chart unresolved.
 *
 * A release takes the keys of each map that `<<` merges into it and of each template that `inherit` or `defaultInherit` names.
 * The lists of a template come before those of the release.
 *
 * A state file that a `helmfiles:` entry of another names runs once per run of that other state file,
 * with the values of the entry over its own environment values.
 * An entry without `selectors` hands down the selectors of the run that holds it, at any depth.
 * A state file that no entry names runs on its own, once per environment of its own.
 * A release that every run renders alike stays one release.
 * One that they render apart turns into one release per run, its name and id carrying the environment and the calling state file.
 */
export const readHelmfile: SourceReader = (file, context) => {
    const runs: Run[] = invocationsOf(file, context, new Set()).map(({ environment, caller }) => ({
        environment,
        caller,
        ...readState(file, context, environment, caller)
    }))
    const releases = releasesOf(file, runs)
    // A problem of the state file reaches the editor through its releases, and here where it has none.
    if (releases.length === 0)
        for (const { message, site } of runs.flatMap((run) => run.problems)) {
            const { fsPath, node, at }: Site = site ?? { fsPath: file.fsPath, at: () => START }
            addNote(context.notes, fsPath, node, at, message)
        }
    return releases
}

/** Merges the runs into one release each where every run renders it alike. */
function releasesOf(file: WorkspaceFile, runs: Run[]): ReleaseSpec[] {
    const first = runs[0]
    if (first === undefined) return []
    if (runs.every((run) => signature(run.releases) === signature(first.releases)))
        return first.releases
    const named = new Set(runs.map((run) => run.caller?.chain.join(">"))).size > 1
    const callerFiles = named ? runs.flatMap((run) => run.caller?.chain ?? []) : []
    const sharedNames = fromSharedFolder(callerFiles)
    const callerNames = new Map(callerFiles.map((fsPath, at) => [fsPath, sharedNames[at]!]))
    return runs.flatMap(({ environment, caller, releases }) =>
        releases.map((release) => {
            const by = named && caller !== undefined ? caller.chain : undefined
            const place = by?.map((fsPath) => callerNames.get(fsPath)).join(" > ")
            return {
                ...release,
                id: `${release.id}:${environment}${by === undefined ? "" : `:${by.join(">")}`}`,
                name: `${release.name} (${place === undefined ? environment : `${environment}, ${place}`})`
            }
        })
    )
}

/** The releases of one run of a state file. */
interface Run {
    environment: string
    caller?: Caller
    releases: ReleaseSpec[]
    problems: Problem[]
}

/** A problem of a state file, with the node that it names where the reader has one. */
interface Problem {
    message: string
    site: Site | undefined
}

/** A place in a state file or a base, for a note. */
interface Site {
    fsPath: string
    node?: Node
    at: At
}

const START = { line: 0, column: 0 }

/** One way that helmfile runs a state file: on its own in one environment, or from a `helmfiles:` entry. */
interface Invocation {
    environment: string
    caller?: Caller
}

/**
 * The runs of a state file: once per run of each entry that names it, as `processNestedHelmfiles` of helmfile does.
 * A state file that no entry names runs once per environment of its own where its name marks it as a state file.
 * `visiting` holds the state files whose runs the reader looks for, which a cycle of entries leads back to.
 */
function invocationsOf(
    file: WorkspaceFile,
    context: SourceContext,
    visiting: Set<string>
): Invocation[] {
    const callers = callersOf(file, context, visiting)
    if (callers.length > 0) return callerInvocations(file, context, callers)
    if (!isHelmfile(file.fsPath)) return []
    return environmentNames(file, context).map((environment) => ({ environment }))
}

/**
 * Helmfile skips a state file that lacks the environment of its caller.
 * It runs one that names no environment where the entry passes values or inherits the environments.
 */
function callerInvocations(
    file: WorkspaceFile,
    context: SourceContext,
    callers: Caller[]
): Invocation[] {
    const declared = declaredEnvironments(file, context)
    return callers.flatMap((caller) => {
        const environment = caller.state.environment.name
        const runs =
            environment === DEFAULT_ENVIRONMENT ||
            declared.includes(environment) ||
            (declared.length === 0 &&
                (caller.values.length > 0 || caller.inherits.includes("environments")))
        return runs ? [{ environment, caller }] : []
    })
}

/** A `helmfiles:` entry of another state file after its state pass in one run. */
interface Caller {
    state: State
    /** The absolute path or glob of the entry. */
    path: string
    values: Node[]
    /**
     * Each selector picks the releases whose labels match it, or every release where none applies.
     * An entry without `selectors` takes those of the run of its own state file, as helmfile hands down the selectors of the command line.
     */
    selectors: string[] | undefined
    inherits: string[]
    /** The state files from the one that runs first down to the one that holds the entry. */
    chain: string[]
}

/** The entries of `helmfiles:` that each state file holds, across its runs, by its path. */
const callerIndexes = new WeakMap<SourceContext, Map<string, Caller[]>>()

/** The `helmfiles:` entries of the workspace that name `file`, in each run of the state file that holds them. */
function callersOf(file: WorkspaceFile, context: SourceContext, visiting: Set<string>): Caller[] {
    return context.files
        .filter((holder) => mayName(holder, file.fsPath))
        .flatMap((holder) => entriesOf(holder, context, visiting))
        .filter((caller) => names(caller.path, file.fsPath))
}

/**
 * Whether a `helmfiles:` entry of `holder` may name `fsPath`, as written.
 * It keeps the search for the callers of one state file from running every other state file, which would then look for its own callers.
 */
function mayName(holder: WorkspaceFile, fsPath: string): boolean {
    if (!holder.text.includes("helmfiles:")) return false
    const dir = dirname(holder.fsPath)
    return writtenEntryPaths(holder).some(
        (raw) =>
            raw === undefined || names(normalize(isAbsolute(raw) ? raw : join(dir, raw)), fsPath)
    )
}

const writtenPaths = new WeakMap<WorkspaceFile, (string | undefined)[]>()

/** The path of each `helmfiles:` entry, or undefined for one that a template writes. */
function writtenEntryPaths(holder: WorkspaceFile): (string | undefined)[] {
    const known = writtenPaths.get(holder)
    if (known !== undefined) return known
    const paths = partsOf(holder.text).flatMap((part) => {
        const text = isTemplated(holder.fsPath)
            ? renderTemplate(part.text, undefined, (action) => placeholderText(0, action)).text
            : part.text
        return mapDocuments(text, "goYamlV3").roots.flatMap((root) =>
            itemsAt(root, "helmfiles").map((entry) => {
                const raw = isMap(entry)
                    ? textAt(entry, "path")
                    : isScalar(entry)
                      ? entry.value
                      : undefined
                return typeof raw === "string" && !raw.includes(PLACEHOLDER_MARK) ? raw : undefined
            })
        )
    })
    writtenPaths.set(holder, paths)
    return paths
}

function entriesOf(holder: WorkspaceFile, context: SourceContext, visiting: Set<string>): Caller[] {
    let index = callerIndexes.get(context)
    if (index === undefined) callerIndexes.set(context, (index = new Map()))
    const known = index.get(holder.fsPath)
    if (known !== undefined) return known
    if (visiting.has(holder.fsPath)) return []
    visiting.add(holder.fsPath)
    const callers = invocationsOf(holder, context, visiting).flatMap(({ environment, caller }) => {
        const pass = statePass(holder, context, environment, caller)
        return pass.helmfiles.flatMap(({ entry }) => callerOf(pass.state, entry, caller) ?? [])
    })
    visiting.delete(holder.fsPath)
    index.set(holder.fsPath, callers)
    return callers
}

function callerOf(state: State, entry: Node, parent: Caller | undefined): Caller | undefined {
    const raw = entryPath(state, entry)
    if (raw === undefined || entryProblem(entry) !== undefined) return undefined
    const strings = (key: string) =>
        isMap(entry)
            ? itemsAt(entry, key).flatMap((node) =>
                  isScalar(node) ? [scalarText(node) ?? ""] : []
              )
            : []
    const own = isMap(entry) && isSeq(nodeAt(entry, "selectors")) ? strings("selectors") : undefined
    const inherited = isMap(entry) && goYamlV3Bool(scalarAt(entry, "selectorsInherited")) === true
    return {
        state,
        path: normalize(isAbsolute(raw) ? raw : join(state.dir, raw)),
        values: isMap(entry) ? itemsAt(entry, "values") : [],
        selectors: own === undefined || inherited ? parent?.selectors : own,
        inherits: strings("inherits"),
        chain: [...(parent?.chain ?? []), state.file.fsPath]
    }
}

/** The path of a `helmfiles:` entry as written, or undefined for a remote one or one that the reader cannot render. */
function entryPath(state: State, entry: Node): string | undefined {
    const raw = isScalar(entry) ? entry.value : isMap(entry) ? textAt(entry, "path") : undefined
    // The reader leaves out a remote state file, such as `git::https://example.com/web.git@helmfile.yaml`.
    if (typeof raw !== "string" || raw.includes("::") || unrenderedIn(state, raw) !== undefined)
        return undefined
    return raw
}

/** What makes helmfile refuse a `helmfiles:` entry, as `UnmarshalYAML` of `SubHelmfileSpec` and `ParseLabels` of helmfile check it. */
function entryProblem(entry: Node): { node: Node; message: string } | undefined {
    if (!isMap(entry)) return undefined
    const selectors = itemsAt(entry, "selectors")
    const inherited = entry.items.find(
        (pair) => isScalar(pair.key) && pair.key.value === "selectorsInherited"
    )
    if (
        inherited !== undefined &&
        goYamlV3Bool(scalarAt(entry, "selectorsInherited")) === true &&
        selectors.length > 0
    )
        return {
            node: inherited.key as Node,
            message: "helmfile refuses selectorsInherited: true beside selectors of the entry"
        }
    for (const node of itemsAt(entry, "inherits")) {
        const key = isScalar(node) ? (scalarText(node) ?? "") : undefined
        if (key?.includes(PLACEHOLDER_MARK) || INHERITS.includes(key ?? "")) continue
        return {
            node,
            message: `helmfile refuses ${key ?? "an entry"} under inherits:, which takes ${INHERITS.join(", ")}`
        }
    }
    for (const node of selectors) {
        if (!isScalar(node)) continue
        const text = scalarText(node) ?? ""
        if (text.includes(PLACEHOLDER_MARK)) continue
        const label = text.split(",").find((each) => labelTerm(each) === undefined)
        if (label !== undefined)
            return {
                node,
                message: `helmfile refuses the selector label ${label} without the form key=value or key!=value`
            }
    }
    return undefined
}

/**
 * A `helmfiles:` entry whose path matches no file or folder, as `ExpandedHelmfiles` of helmfile words it.
 * The reader counts the unsaved files of the workspace as well.
 */
function missingEntry(state: State, entry: Node): { node: Node; message: string } | undefined {
    const raw = entryPath(state, entry)
    if (raw === undefined) return undefined
    const path = normalize(isAbsolute(raw) ? raw : join(state.dir, raw))
    if (state.context.files.some((each) => names(path, each.fsPath))) return undefined
    if (globMatches(path, state.context).length > 0) return undefined
    const node = isMap(entry) ? (nodeAt(entry, "path") ?? entry) : entry
    return { node, message: `no matches for path: ${raw}` }
}

const LABEL_MISMATCH = /^[a-zA-Z0-9_./+-]+!=[a-zA-Z0-9_./+-]+$/
const LABEL_MATCH = /^[a-zA-Z0-9_./+-]+=[a-zA-Z0-9_./+-]+$/

/** One label of a selector, as `parseOneLabel` of helmfile reads it, or undefined where helmfile refuses it. */
function labelTerm(label: string): { key: string; value: string; negated: boolean } | undefined {
    const separator = LABEL_MISMATCH.test(label) ? "!=" : LABEL_MATCH.test(label) ? "=" : undefined
    if (separator === undefined) return undefined
    const [key, value] = label.split(separator) as [string, string]
    return { key, value, negated: separator === "!=" }
}

/**
 * Whether the path of a `helmfiles:` entry names `fsPath`, as `findDesiredStateFiles` and `ExpandPaths` of helmfile read it.
 * A folder, or a glob that matches one, names each `*.y*ml` and `*.y*ml.gotmpl` file right inside it.
 */
function names(path: string, fsPath: string): boolean {
    const inFolder = HELMFILE_D_ENTRY.test(basename(fsPath))
    if (/[*?[]/.test(path)) {
        const pattern = globPattern(path)
        return pattern.test(fsPath) || (inFolder && pattern.test(dirname(fsPath)))
    }
    if (sameFile(path, fsPath)) return true
    return inFolder && sameFile(path, dirname(fsPath))
}

/**
 * Lists the files and folders that an absolute glob names, sorted, as `ExpandPaths` of helmfile does.
 * It counts each file of the workspace as well, since the editor may hold one that has not reached the disk.
 */
function globMatches(glob: string, context: SourceContext): string[] {
    const pattern = globPattern(normalize(glob))
    const open = context.files.map((file) => file.fsPath).filter((fsPath) => pattern.test(fsPath))
    const onDisk = diskGlobMatches(glob).filter(
        (path) => !open.some((fsPath) => sameFile(fsPath, path))
    )
    return [...onDisk, ...open].sort()
}

function diskGlobMatches(glob: string): string[] {
    const [root, ...segments] = normalize(glob).split(sep)
    let paths = [root + sep]
    for (const segment of segments) {
        paths = paths.flatMap((dir) => {
            if (!/[*?[]/.test(segment)) return [join(dir, segment)]
            const pattern = globPattern(segment)
            try {
                return readdirSync(dir)
                    .filter((name) => pattern.test(name))
                    .map((name) => join(dir, name))
            } catch {
                return []
            }
        })
    }
    return paths.filter((path) => existsSync(path)).sort()
}

/** Reads a glob as `filepath.Glob` of Go does: `*` and `?` stay inside one folder, `**` included. */
function globPattern(glob: string): RegExp {
    const separators = sep === "/" ? "/" : "\\\\/"
    let pattern = ""
    for (let index = 0; index < glob.length; index++) {
        const char = glob[index]!
        if (char === "*") pattern += `[^${separators}]*`
        else if (char === "?") pattern += `[^${separators}]`
        else if (char === "/" || char === "\\") pattern += `[${separators}]`
        else pattern += char.replace(/[.+^${}()|]/g, (special) => `\\${special}`)
    }
    try {
        return new RegExp(`^${pattern}$`, process.platform === "win32" ? "i" : "")
    } catch {
        // Go refuses a glob with an open `[` as malformed.
        return /$^/
    }
}

/** The values of a `helmfiles:` entry, which helmfile loads from the folder of the calling state file. */
interface Overrides {
    values: Record<string, unknown>
    incomplete: string | undefined
}

function overridesOf(caller: Caller): Overrides {
    // Helmfile loads the values with an empty environment of the same name.
    const state: State = {
        ...caller.state,
        environment: {
            name: caller.state.environment.name,
            kubeContext: "",
            values: {},
            defaults: {},
            incomplete: undefined
        }
    }
    const values = loadValues(state, caller.values, "Error", stateData(state))
    return { values, incomplete: state.environment.incomplete }
}

/**
 * Whether the labels match any selector, as `LabelFilter` of helmfile reads `key=value` and `key!=value`, joined by commas.
 * An empty list picks every release, as `processFilteredReleases` of helmfile filters only by a list with selectors.
 */
function selected(selectors: string[] | undefined, labels: Record<string, string>): boolean {
    if (selectors === undefined || selectors.length === 0) return true
    return selectors.some((selector) =>
        selector.split(",").every((each) => {
            const term = labelTerm(each)
            if (term === undefined) return false
            return (labels[term.key] === term.value) !== term.negated
        })
    )
}

function isHelmfile(fsPath: string): boolean {
    const name = basename(fsPath)
    if (HELMFILE_NAME.test(name)) return true
    return basename(dirname(fsPath)) === "helmfile.d" && HELMFILE_D_ENTRY.test(name)
}

function isTemplated(fsPath: string): boolean {
    return fsPath.endsWith(".gotmpl")
}

function signature(releases: ReleaseSpec[]): string {
    return JSON.stringify(releases, (_, value: unknown) =>
        value instanceof Map ? [...value.entries()] : value
    )
}

interface Part {
    text: string
    /** The offset of the part in the state file. */
    start: number
}

function partsOf(text: string): Part[] {
    const parts: Part[] = []
    let start = 0
    for (const separator of text.matchAll(PART_SEPARATOR)) {
        parts.push({ text: text.slice(start, separator.index), start })
        start = separator.index + separator[0].length
    }
    parts.push({ text: text.slice(start), start })
    return parts
}

/** The keys of `environments:` across every part of the state file and of its bases, or `default` if they name none. */
function environmentNames(file: WorkspaceFile, context: SourceContext): string[] {
    const names = declaredEnvironments(file, context)
    return names.length === 0 ? [DEFAULT_ENVIRONMENT] : names
}

function declaredEnvironments(file: WorkspaceFile, context: SourceContext): string[] {
    const names = new Set<string>()
    const add = (text: string, fsPath: string, withBases: boolean) => {
        for (const part of partsOf(text)) {
            const rendered = isTemplated(fsPath)
                ? renderTemplate(part.text, undefined, (action) => placeholderText(0, action)).text
                : part.text
            for (const root of mapDocuments(rendered, "goYamlV3").roots) {
                const environments = mapAt(resolvedIn(root, root, "goYamlV3"), "environments")
                for (const pair of environments?.items ?? [])
                    if (isScalar(pair.key)) names.add(String(pair.key.value))
                if (!withBases) continue
                for (const base of itemsAt(root, "bases")) {
                    if (!isScalar(base) || typeof base.value !== "string") continue
                    const path = join(dirname(file.fsPath), base.value)
                    const baseText = readWorkspaceText(path, context)
                    if (baseText !== undefined) add(baseText, path, false)
                }
            }
        }
    }
    add(file.text, file.fsPath, true)
    return [...names]
}

function placeholderText(index: number, action: UnreadAction): string {
    return `${PLACEHOLDER_MARK}${index}${PLACEHOLDER_MARK}`.padEnd(
        action.expression.length,
        PLACEHOLDER_MARK
    )
}

interface Repository {
    url: string
    oci: boolean
    /** Why the reader cannot read the URL, named in the state file that writes it. */
    unread: string | undefined
}

/** The environment of a state file, as `environment.Environment` of helmfile holds it. */
interface Environment {
    name: string
    kubeContext: string
    /** The values of `environments.<name>.values`, which `.Environment.Values` shows. */
    values: Record<string, unknown>
    /** The values of `values:` at the top level, which `.Values` shows below the environment values. */
    defaults: Record<string, unknown>
    /** Why the values may lack a key: a source of them that the reader leaves unread. */
    incomplete: string | undefined
}

interface State {
    file: WorkspaceFile
    context: SourceContext
    /** The folder of the state file, which every path of the state file and of its bases starts from. */
    dir: string
    environment: Environment
    /** The values of the `helmfiles:` entry that runs the state file, which win over every environment value. */
    overrides: Record<string, unknown>
    /** The expressions that stayed unrendered, by the index in their placeholder, shared by every text of the state file. */
    unread: UnreadAction[]
    repositories: Map<string, Repository>
    missingFileHandler: string | undefined
    /** `helmDefaults.kubeContext`, which a release without a `kubeContext` of its own takes. */
    kubeContext: string | undefined
    commonLabels: Record<string, string>
    /** The entries of `templates:` by name, a later part or the part after a base winning. */
    templates: Map<string, Placed>
    /** Why the reader leaves out each template of the caller that `inherits:` takes, by its name. */
    leftOutTemplates: Map<string, string>
    /** The templates of `defaultInherit`, which every release inherits first. */
    defaultInherit: string[]
    /** What keeps helmfile from reading the state file as the reader does, for each of its releases. */
    problems: string[]
    /** The node that each problem names, for a note where the state file yields no release. */
    problemSites: Map<string, Site>
}

/** An entry of `releases:` or `helmfiles:` with the file and the positions of the part that holds it. */
interface Placed<Entry extends Node = YAMLMap> {
    entry: Entry
    file: WorkspaceFile
    at: At
}

/** What one part of a state file adds, before its values get loaded. */
interface Content {
    releases: Placed[]
    /** The entries of `values:`. */
    defaults: Node[]
    /** The entries of `environments.<name>.values`. */
    environmentValues: Node[]
    environmentHandler: string | undefined
    kubeContext: string | undefined
    /** The entries of `helmfiles:`. */
    helmfiles: Placed<Node>[]
}

function emptyContent(): Content {
    return {
        releases: [],
        defaults: [],
        environmentValues: [],
        environmentHandler: undefined,
        kubeContext: undefined,
        helmfiles: []
    }
}

/** A state file after its state pass in one environment. */
interface StatePass {
    state: State
    releases: Placed[]
    helmfiles: Placed<Node>[]
}

/**
 * Reads the parts of a state file in their order, as `load` of helmfile does.
 * A part sees the environment that the parts before it set up.
 * Each part with releases replaces the releases of the parts before it, and each part with `helmfiles:` those entries.
 */
function statePass(
    file: WorkspaceFile,
    context: SourceContext,
    environment: string,
    caller?: Caller
): StatePass {
    const overrides =
        caller === undefined ? { values: {}, incomplete: undefined } : overridesOf(caller)
    // Helmfile loads the first part on top of the environment of the caller, as on top of a part before it.
    const inherited = caller?.inherits.includes("environments")
        ? caller.state.environment
        : undefined
    const state: State = {
        file,
        context,
        dir: dirname(file.fsPath),
        environment: {
            name: environment,
            kubeContext: inherited?.kubeContext ?? "",
            values: merged(inherited?.values ?? {}, overrides.values),
            defaults: inherited?.defaults ?? {},
            incomplete: overrides.incomplete ?? inherited?.incomplete
        },
        overrides: overrides.values,
        unread: [],
        repositories: new Map(),
        missingFileHandler: undefined,
        kubeContext: undefined,
        commonLabels: {},
        templates: new Map(),
        leftOutTemplates: new Map(),
        defaultInherit: [],
        problems: [],
        problemSites: new Map()
    }
    let releases: Placed[] = []
    let helmfiles: Placed<Node>[] = []
    for (const content of partContents(state, file, true)) {
        loadContent(state, content)
        if (content.releases.length > 0) releases = content.releases
        if (content.helmfiles.length > 0) helmfiles = content.helmfiles
    }
    if (caller !== undefined) mergeInherited(state, caller)
    return { state, releases, helmfiles }
}

/**
 * Fills what the state file lacks from the state file of its caller, as `MergeInherited` of helmfile does for each key of `inherits:`.
 * The reader leaves out `apiVersions` and `kubeVersion`, which it reads from no state file.
 */
function mergeInherited(state: State, caller: Caller): void {
    const parent = caller.state
    const inherits = new Set(caller.inherits)
    if (inherits.has("repositories"))
        state.repositories = new Map([...parent.repositories, ...state.repositories])
    if (inherits.has("helmDefaults")) state.kubeContext ||= parent.kubeContext
    if (inherits.has("commonLabels"))
        state.commonLabels = { ...parent.commonLabels, ...state.commonLabels }
    if (!inherits.has("templates")) return
    for (const [name, template] of parent.templates) {
        if (state.templates.has(name)) continue
        // A placeholder names an expression by its index in the state file that holds it.
        if (JSON.stringify(template.entry.toJSON()).includes(PLACEHOLDER_MARK))
            state.leftOutTemplates.set(
                name,
                `the reader leaves out the template ${name} of ${pathFrom(state.dir, parent.file.fsPath)}, which holds a template expression`
            )
        else state.templates.set(name, template)
    }
}

function readState(
    file: WorkspaceFile,
    context: SourceContext,
    environment: string,
    caller?: Caller
): { releases: ReleaseSpec[]; problems: Problem[] } {
    const pass = statePass(file, context, environment, caller)
    const { state, releases } = pass
    for (const { entry, file: holder, at } of pass.helmfiles) {
        const problem = entryProblem(entry) ?? missingEntry(state, entry)
        if (problem !== undefined)
            addNote(context.notes, holder.fsPath, problem.node, at, problem.message)
    }
    const problems = state.problems.map((message) => ({
        message,
        site: state.problemSites.get(message)
    }))
    return { releases: stateReleases(state, releases, caller), problems }
}

function stateReleases(
    state: State,
    releases: Placed[],
    caller: Caller | undefined
): ReleaseSpec[] {
    return releases.flatMap((placed) => {
        const inherited = inheritedSources(state, placed)
        const fields = releaseFields(state, inherited.sources)
        if (caller !== undefined && !selected(caller.selectors, fields.Labels)) return []
        const skip = skipped(state, inherited.sources, fields)
        if (skip === true) return []
        if (skip !== false) inherited.problems.push(skip)
        return [readRelease(state, inherited, fields)]
    })
}

/**
 * Whether helmfile leaves the release out, as `Desired` and `ConditionEnabled` of helmfile decide.
 * A problem stands in for the answer where helmfile refuses the fields or the reader cannot render them.
 */
function skipped(state: State, sources: Source[], fields: ReleaseFields): boolean | string {
    const installed = templatedBool(state, sources, "installedTemplate", fields)
    if (typeof installed === "string") return installed
    if ((installed ?? goYamlV3Bool(scalarOf(sources, "installed"))) === false) return true
    const condition = templatedBool(state, sources, "conditionTemplate", fields)
    if (typeof condition === "string") return condition
    const text =
        condition === undefined ? (stringOf(sources, "condition") ?? "") : String(condition)
    const enabled = conditionEnabled(text, stateValues(state.environment))
    if (enabled === true) return false
    // Values that the reader leaves unread may hold the key that turns the release on.
    const { incomplete } = state.environment
    if (incomplete === undefined || /^(true|false)?$/i.test(text))
        return typeof enabled === "string" ? enabled : true
    return `the condition ${text} stays unread, since ${incomplete}`
}

/**
 * Renders `key` with the fields of the release and reads it as a bool, as `updateBoolTemplatedValues` of helmfile does.
 * Its YAML parser takes `yes`, `on` and the like for a bool, quoted or plain.
 * It takes an empty text for false.
 */
function templatedBool(
    state: State,
    sources: Source[],
    key: "installedTemplate" | "conditionTemplate",
    fields: ReleaseFields
): boolean | string | undefined {
    const text = stringOf(sources, key)
    if (text === undefined) return undefined
    const raw = renderField(state, text, releaseData(state, fields))
    const unread = unrenderedIn(state, raw)
    if (unread !== undefined) return `${key} holds ${described(unread)}`
    let value: unknown
    try {
        value = parse(raw, "goYamlV3")
    } catch {
        value = raw
    }
    if (value === null) return false
    const bool = goYamlV3Bool(value)
    if (bool !== undefined) return bool
    return `helmfile refuses ${key}, which renders as ${raw.trim()} in place of true or false`
}

/**
 * Reads a condition as `ConditionEnabled` of helmfile does: `true`, `false` or a key path ending in `enabled`.
 * A missing or non-bool `enabled` reads as false. A missing key on the way names why helmfile refuses the condition.
 */
function conditionEnabled(condition: string, values: Record<string, unknown>): boolean | string {
    if (condition === "") return true
    if (condition.toLowerCase() === "true") return true
    if (condition.toLowerCase() === "false") return false
    const keys = condition.split(".")
    if (keys.at(-1) !== "enabled")
        return `helmfile refuses the condition ${condition}, which must end in .enabled`
    let current: Record<string, unknown> = values
    for (const [index, key] of keys.slice(0, -1).entries()) {
        const value = current[key]
        const path = keys.slice(0, index + 1).join(".")
        if (value === undefined)
            return `helmfile refuses the condition ${condition}, since the values lack ${path}`
        if (!isPlainMap(value))
            return `helmfile refuses the condition ${condition}, since ${path} holds no map`
        current = value
    }
    return current.enabled === true
}

/** A release entry or a template that it inherits. */
interface Source extends Placed {
    /** The keys that `except` of `inherit` drops from the template. */
    except: string[]
}

/** The keys that `except` may drop, as `releaseWithInheritedTemplate` of helmfile allows them. */
const EXCEPTABLE_KEYS = [
    "labels",
    "values",
    "valuesTemplate",
    "setTemplate",
    "set",
    "setString",
    "secrets"
]

interface Inherited {
    placed: Placed
    /** The templates first, in the order that the release inherits them, then the release. */
    sources: Source[]
    /** What keeps helmfile from merging a template into the release. */
    problems: string[]
}

/**
 * Lists the templates that a release inherits, as `ExecuteTemplates` of helmfile merges them into the release.
 * The templates of `defaultInherit` come first, except one that the release names itself.
 */
function inheritedSources(state: State, placed: Placed): Inherited {
    const own = inheritsOf(placed.entry)
    const defaults = state.defaultInherit
        .filter((template) => !own.some((each) => each.template === template))
        .map((template) => ({ template, except: [] }))
    const problems: string[] = []
    const sources = templateSources(state, placed, [...defaults, ...own], [], problems)
    return { placed, sources, problems }
}

/**
 * Lists each template of `inherits`, its own templates in front of it, then `placed`.
 * A template that `templates:` lacks, or one that inherits itself, adds a problem in place of its keys.
 */
function templateSources(
    state: State,
    placed: Placed,
    inherits: { template: string; except: string[] }[],
    path: string[],
    problems: string[]
): Source[] {
    const sources: Source[] = []
    for (const { template, except } of inherits) {
        // `releaseWithInheritedTemplate` returns the entry as written once it meets an empty name.
        if (template === "") return [{ ...placed, except: [] }]
        const found = state.templates.get(template)
        const refused = except.find((key) => !EXCEPTABLE_KEYS.includes(key))
        if (path.includes(template))
            problems.push(
                `helmfile refuses to inherit ${[...path, template].join(" -> ")} in a cycle`
            )
        else if (found === undefined)
            problems.push(
                state.leftOutTemplates.get(template) ??
                    `helmfile refuses to inherit the template ${template}, which templates: lacks`
            )
        else if (refused !== undefined)
            problems.push(`helmfile refuses ${refused} under except: of the template ${template}`)
        else
            for (const source of templateSources(
                state,
                found,
                inheritsOf(found.entry),
                [...path, template],
                problems
            ))
                sources.push({ ...source, except: [...source.except, ...except] })
    }
    sources.push({ ...placed, except: [] })
    return sources
}

function inheritsOf(entry: YAMLMap): { template: string; except: string[] }[] {
    return (mapsAt(entry, "inherit") ?? []).map((inherit) => ({
        template: (textAt(inherit, "template") ?? "").trim(),
        except: namesAt(inherit, "except")
    }))
}

/** The names under `key`, which may hold one name or a list of them. Blank names drop out. */
function namesAt(map: YAMLMap | undefined, key: string): string[] {
    const node = nodeAt(map, key)
    const nodes = isSeq(node) ? (node.items as Node[]) : node === undefined ? [] : [node]
    return nodes.flatMap((each) => {
        const name = isScalar(each) ? scalarText(each)?.trim() : undefined
        return name === undefined || name === "" ? [] : [name]
    })
}

/** The node under `key` of the last source that sets it, as the merge of helmfile lets a later source win. */
function fieldOf(sources: Source[], key: string): Node | undefined {
    for (const source of [...sources].reverse()) {
        if (source.except.includes(key)) continue
        const node = nodeAt(source.entry, key)
        // Mergo passes over an empty value.
        if (node === undefined || (isScalar(node) && (node.value === null || node.value === "")))
            continue
        return node
    }
    return undefined
}

function scalarOf(sources: Source[], key: string): unknown {
    const node = fieldOf(sources, key)
    return isScalar(node) ? node.value : undefined
}

function stringOf(sources: Source[], key: string): string | undefined {
    const node = fieldOf(sources, key)
    return isScalar(node) ? scalarText(node) : undefined
}

/** The items of the list under `key` of every source, in the order of the sources. */
function itemsOf(sources: Source[], key: string): { node: Node; source: Source }[] {
    return sources.flatMap((source) =>
        source.except.includes(key)
            ? []
            : itemsAt(source.entry, key).map((node) => ({ node, source }))
    )
}

/** The labels of every source, a later source winning a label of the same name. */
function labelsOf(sources: Source[]): Record<string, string> {
    const labels: Record<string, string> = {}
    for (const source of sources) {
        const node = nodeAt(source.entry, "labels")
        if (!source.except.includes("labels") && isMap(node)) Object.assign(labels, stringMap(node))
    }
    return labels
}

/**
 * Renders each part of `file` and reads what it adds.
 * Each part yields its content before the next part renders, to let `readState` load its values first.
 */
function* partContents(state: State, file: WorkspaceFile, withBases: boolean): Generator<Content> {
    const positions = positionsOf(file.text)
    for (const part of partsOf(file.text)) {
        const rendered = isTemplated(file.fsPath)
            ? render(state, part.text, stateData(state))
            : { text: part.text, sourceOffset: (offset: number) => offset }
        const at: At = (offset) => positions(part.start + rendered.sourceOffset(offset))
        const { roots, broken } = mapDocuments(rendered.text, "goYamlV3")
        for (const { offsets, message } of broken)
            pushNote(state.context.logs, {
                fsPath: file.fsPath,
                start: at(offsets[0]),
                end: at(offsets[1]),
                message: `the Helmfile state file holds a YAML error: ${message}`
            })
        yield partContent(state, roots, file, at, withBases)
    }
}

/**
 * Reads the repositories, the values, the environment and the releases of one part.
 * The bases that the part names come first, as `loadBases` of helmfile merges them.
 */
function partContent(
    state: State,
    roots: YAMLMap[],
    file: WorkspaceFile,
    at: At,
    withBases: boolean
): Content {
    const content = emptyContent()
    const resolvedRoots = roots.map((root) => resolvedIn(root, root, "goYamlV3"))
    for (const root of resolvedRoots) {
        for (const node of itemsAt(root, "bases")) {
            const base = isScalar(node) ? restored(state, scalarText(node) ?? "") : "a base"
            const site = { fsPath: file.fsPath, node, at }
            if (withBases) addContent(content, baseContent(state, base, site))
            else addProblem(state, `helmfile refuses the base ${base} inside a base`, site)
        }
    }
    for (const root of resolvedRoots) {
        for (const repository of mapsAt(root, "repositories") ?? []) {
            const name = textAt(repository, "name")
            if (name === undefined) continue
            const url = textAt(repository, "url") ?? ""
            const unread = unrenderedIn(state, url)
            state.repositories.set(name, {
                url,
                oci: goYamlV3Bool(scalarAt(repository, "oci")) === true,
                unread: unread === undefined ? undefined : described(unread)
            })
        }
        state.missingFileHandler = textAt(root, "missingFileHandler") ?? state.missingFileHandler
        state.kubeContext = textAt(mapAt(root, "helmDefaults"), "kubeContext") ?? state.kubeContext
        const labels = nodeAt(root, "commonLabels")
        if (isMap(labels)) Object.assign(state.commonLabels, stringMap(labels))
        for (const pair of mapAt(root, "templates")?.items ?? []) {
            if (isScalar(pair.key) && isMap(pair.value))
                state.templates.set(String(pair.key.value), { entry: pair.value, file, at })
        }
        const defaultInherit = namesAt(root, "defaultInherit")
        if (defaultInherit.length > 0) state.defaultInherit = defaultInherit
        const spec = mapAt(mapAt(root, "environments"), state.environment.name)
        for (const secret of itemsAt(spec, "secrets"))
            state.environment.incomplete ??= `helm-secrets decrypts ${textOf(secret)}`
        addContent(content, {
            releases: releaseEntries(state, root, file, at).map((entry) => ({ entry, file, at })),
            defaults: itemsAt(root, "values"),
            environmentValues: itemsAt(spec, "values"),
            environmentHandler: textAt(spec, "missingFileHandler"),
            kubeContext: textAt(spec, "kubeContext"),
            helmfiles: itemsAt(root, "helmfiles").map((entry) => ({ entry, file, at }))
        })
    }
    return content
}

/** Appends the lists of `added` to `content`, and lets each field that `added` sets win. */
function addContent(content: Content, added: Content): void {
    content.releases.push(...added.releases)
    content.defaults.push(...added.defaults)
    content.environmentValues.push(...added.environmentValues)
    content.environmentHandler = added.environmentHandler ?? content.environmentHandler
    content.kubeContext = added.kubeContext ?? content.kubeContext
    content.helmfiles.push(...added.helmfiles)
}

/**
 * Reads a base as helmfile does: each part renders with the environment of the parts of its own before it.
 * Its paths start from the folder of the state file that names it.
 * The environment of the state file stays as it was, since helmfile loads the values of the base again with those of the part.
 */
function baseContent(state: State, base: string, site: Site): Content {
    const content = emptyContent()
    const fsPath = normalize(isAbsolute(base) ? base : join(state.dir, base))
    const text =
        unrenderedIn(state, base) === undefined
            ? readWorkspaceText(fsPath, state.context)
            : undefined
    if (text === undefined) {
        addProblem(state, `the base ${base} does not exist`, site)
        return content
    }
    const environment = state.environment
    state.environment = { ...environment }
    let releases: Placed[] = []
    let helmfiles: Placed<Node>[] = []
    for (const part of partContents(state, { fsPath, text }, false)) {
        loadContent(state, part)
        addContent(content, { ...part, releases: [], helmfiles: [] })
        if (part.releases.length > 0) releases = part.releases
        if (part.helmfiles.length > 0) helmfiles = part.helmfiles
    }
    state.environment = environment
    return { ...content, releases, helmfiles }
}

/** Loads the values of a part into the environment, as `LoadEnvValues` of helmfile does. */
function loadContent(state: State, content: Content): void {
    // Both lists render with the environment of the parts before this one.
    const data = stateData(state)
    const values = loadValues(state, content.environmentValues, content.environmentHandler, data)
    const added = loadValues(state, content.defaults, "Error", data)
    const environment = state.environment
    environment.values = merged(environment.values, values)
    environment.defaults = overridden(environment.defaults, added)
    environment.values = merged(environment.values, state.overrides)
    // `loadEnvValues` of helmfile keeps the kube context of the parts before, where one set it.
    environment.kubeContext ||= content.kubeContext ?? ""
}

function addProblem(state: State, message: string, site: Site): void {
    state.problems.push(message)
    if (!state.problemSites.has(message)) state.problemSites.set(message, site)
}

/** The entries of `releases:`, with a note on a value that helmfile refuses to read as a list of releases. */
function releaseEntries(state: State, root: YAMLMap, file: WorkspaceFile, at: At): YAMLMap[] {
    const notes = state.context.notes
    const entries = nodeAt(root, "releases")
    if (entries === undefined || (isScalar(entries) && entries.value === null)) return []
    if (!isSeq(entries)) {
        addNote(notes, file.fsPath, entries, at, "releases holds no list of releases")
        return []
    }
    return entries.items.flatMap((entry, index) => {
        if (isMap(entry)) return [entry]
        addNote(
            notes,
            file.fsPath,
            entry as Node,
            at,
            `releases entry ${index} holds no map of release fields`
        )
        return []
    })
}

function itemsAt(map: YAMLMap | undefined, key: string): Node[] {
    const node = nodeAt(map, key)
    return isSeq(node) ? (node.items as Node[]) : []
}

function textOf(node: Node): string {
    return isScalar(node) ? (scalarText(node) ?? "") : "a values entry"
}

/** The texts of a map, as go-yaml v3 decodes a `map[string]string`: each scalar as written, a null as empty. */
function stringMap(map: YAMLMap): Record<string, string> {
    const texts: Record<string, string> = {}
    for (const pair of map.items)
        if (isScalar(pair.key) && isScalar(pair.value))
            texts[scalarText(pair.key) ?? ""] = scalarText(pair.value) ?? ""
    return texts
}

/**
 * Merges the entries of an environment or of `values:`, as `LoadEnvironmentValues` of helmfile does.
 * A string names a values file relative to the state file, a map holds values.
 * An entry that the reader cannot read marks the environment incomplete.
 */
function loadValues(
    state: State,
    nodes: Node[],
    handler: string | undefined,
    data: TemplateData
): Record<string, unknown> {
    let values: Record<string, unknown> = {}
    const environment = state.environment
    for (const node of nodes) {
        if (isMap(node)) {
            const unread = unrenderedIn(state, JSON.stringify(node.toJSON()))
            if (unread !== undefined) environment.incomplete ??= `a map holds ${described(unread)}`
            else values = overridden(values, node.toJSON() as Record<string, unknown>)
            continue
        }
        if (!isScalar(node) || typeof node.value !== "string") continue
        const raw = node.value
        const unread = unrenderedIn(state, raw)
        if (unread !== undefined) {
            environment.incomplete ??= `the path ${restored(state, raw)} holds ${described(unread)}`
            continue
        }
        if (/^[a-z0-9+]+:\/\//i.test(raw) || raw.includes("::")) {
            environment.incomplete ??= `the reader leaves the values file ${raw} unread`
            continue
        }
        const path = normalize(isAbsolute(raw) ? raw : join(state.dir, raw))
        const matches = /[*?[]/.test(raw) ? globMatches(path, state.context) : [path]
        // Helmfile fails on a folder with `is a directory`, whatever `missingFileHandler` says.
        const folder = matches.find(isFolder)
        if (folder !== undefined) {
            environment.incomplete ??=
                folder === path
                    ? `the values file ${raw} leads to a folder`
                    : `the values file ${raw} matches the folder ${pathFrom(state.dir, folder)}`
            continue
        }
        const texts = matches.map((fsPath) => readWorkspaceText(fsPath, state.context))
        if (texts.length === 0 || texts.includes(undefined)) {
            // Helmfile fails on a missing file under `Error` and skips it under `Warn`, `Info` or `Debug`.
            if ((handler ?? state.missingFileHandler ?? "Error") === "Error")
                environment.incomplete ??= `the values file ${raw} does not exist`
            continue
        }
        for (const [index, text] of texts.entries()) {
            const read = valuesFileData(state, text!, isTemplated(matches[index]!), data)
            if (typeof read === "string")
                environment.incomplete ??= `the values file ${raw} ${read}`
            else values = overridden(values, read)
        }
    }
    return values
}

/** The values that one values file of an environment holds, or why the reader cannot read them. */
function valuesFileData(
    state: State,
    text: string,
    templated: boolean,
    data: TemplateData
): Record<string, unknown> | string {
    const rendered = templated ? render(state, text, data) : undefined
    const first = rendered?.unread[0]
    if (first !== undefined) return `holds ${described(first)}`
    try {
        const parsed: unknown = parse(rendered?.text ?? text, "goYamlV3")
        return isPlainMap(parsed) ? parsed : {}
    } catch {
        return "holds no valid YAML"
    }
}

/**
 * Merges `over` into `base` as `MergeMaps` of `pkg/maputil` in helmfile v1.8.6 does: maps key by key, a scalar in place of the old one.
 * A null leaves a key of `base` alone.
 * A list over a list goes through `mergedList`.
 */
function merged(
    base: Record<string, unknown>,
    over: Record<string, unknown>
): Record<string, unknown> {
    const result: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(over)) {
        const old = result[key]
        if (value === null || value === undefined) {
            if (!(key in result)) result[key] = null
        } else if (isPlainMap(value) && isPlainMap(old)) result[key] = merged(old, value)
        else if (Array.isArray(value) && Array.isArray(old)) result[key] = mergedList(old, value)
        else result[key] = value
    }
    return result
}

/**
 * Merges a list as `mergeSlices` of helmfile v1.8.6 does under `ArrayMergeStrategySparse`.
 * A list without a null item replaces `base` whole.
 * A list with one merges item by item: a null keeps the item of `base`, and a map merges into a map at its index.
 */
function mergedList(base: unknown[], over: unknown[]): unknown[] {
    if (!over.some((item) => item === null || item === undefined)) return over
    const result = Array.from({ length: Math.max(base.length, over.length) }, (_, index) =>
        index < base.length ? base[index] : null
    )
    for (const [index, item] of over.entries()) {
        if (item === null || item === undefined) continue
        const old = result[index]
        result[index] = isPlainMap(item) && isPlainMap(old) ? merged(old, item) : item
    }
    return result
}

/**
 * Merges `over` into `base` as `mergo.Merge` with `mergo.WithOverride` does.
 * Helmfile merges this way the entries of one `values:` list (`mapMerge` in `pkg/state/envvals_loader.go`) and the top-level `values:` of each part (`LoadEnvValues`).
 * Maps merge key by key, and every other value replaces the old one, a null and a list included.
 */
function overridden(
    base: Record<string, unknown>,
    over: Record<string, unknown>
): Record<string, unknown> {
    const result: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(over)) {
        const old = result[key]
        result[key] = isPlainMap(value) && isPlainMap(old) ? overridden(old, value) : value
    }
    return result
}

/** The values that `.Values` shows: the defaults of `values:`, then the environment values. */
function stateValues(environment: Environment): Record<string, unknown> {
    return merged(environment.defaults, environment.values)
}

function environmentFields(environment: Environment): Record<string, unknown> {
    return {
        Name: environment.name,
        KubeContext: environment.kubeContext,
        Values: environment.values,
        Defaults: environment.defaults
    }
}

/** The fields of `EnvironmentTemplateData`, which a state file and an environment values file see. */
function stateData(state: State): TemplateData {
    const values = stateValues(state.environment)
    return {
        fields: {
            Environment: environmentFields(state.environment),
            Namespace: "",
            Values: values,
            StateValues: values
        },
        absent: {
            Release: "which fails, since helmfile renders the state file before it reads a release"
        },
        incomplete: state.environment.incomplete
    }
}

interface ReleaseFields {
    Name: string
    Namespace: string
    Labels: Record<string, string>
    Chart: string
    ChartVersion: string
    KubeContext: string
}

/** The fields of `releaseTemplateData`, which the release pass and a `.gotmpl` values file see. */
function releaseData(state: State, release: ReleaseFields): TemplateData {
    const values = stateValues(state.environment)
    return {
        fields: {
            Environment: environmentFields(state.environment),
            KubeContext: "",
            Namespace: "",
            Chart: "",
            Values: values,
            StateValues: values,
            Release: release
        },
        incomplete: state.environment.incomplete
    }
}

/** Renders a template text and puts a placeholder in place of every expression that stays unread. */
function render(state: State, text: string, data: TemplateData): Rendering {
    return renderTemplate(text, data, (action) => {
        let index = state.unread.findIndex(
            (each) => each.expression === action.expression && each.reason === action.reason
        )
        if (index === -1) index = state.unread.push(action) - 1
        return placeholderText(index, action)
    })
}

/** Renders a field of a release, for the release pass. */
function renderField(state: State, text: string, data: TemplateData): string {
    return text.includes("{{") ? render(state, text, data).text : text
}

/** The first expression that a placeholder in `text` stands in for. */
function unrenderedIn(state: State, text: string): UnreadAction | undefined {
    const match = new RegExp(PLACEHOLDER.source).exec(text)
    if (match === null) return undefined
    return state.unread[Number(match[1])] ?? { expression: match[0], reason: undefined }
}

/** Puts the expressions back in place of their placeholders, for a name that the editor shows. */
function restored(state: State, text: string): string {
    return text.replace(
        PLACEHOLDER,
        (match, index: string) => state.unread[Number(index)]?.expression ?? match
    )
}

/** Names an unread expression and why it stays unread. */
function described(action: UnreadAction): string {
    return `the template expression ${action.expression}, ${action.reason ?? LEFT_OUT}`
}

/**
 * Renders the fields of a release as `ExecuteTemplates` of helmfile does.
 * Each pass sees the fields that the pass before it rendered, until they stop changing.
 */
function releaseFields(state: State, sources: Source[]): ReleaseFields {
    const chart = stringOf(sources, "chart") ?? ""
    const name = stringOf(sources, "name") ?? ""
    const namespace = stringOf(sources, "namespace") ?? ""
    let fields: ReleaseFields = {
        Name: name,
        Namespace: namespace,
        // `GetReleasesWithLabels` adds the name, namespace and chart from the fields as written.
        // `ExecuteTemplates` then puts `commonLabels` over every label.
        Labels: {
            ...labelsOf(sources),
            name,
            namespace,
            chart: chart.split("/").pop() ?? "",
            ...state.commonLabels
        },
        Chart: chart,
        ChartVersion: stringOf(sources, "version") ?? "",
        KubeContext: stringOf(sources, "kubeContext") ?? state.kubeContext ?? ""
    }
    for (let pass = 0; pass < RELEASE_PASSES_MAX_COUNT; pass++) {
        const data = releaseData(state, fields)
        const next: ReleaseFields = {
            Name: renderField(state, fields.Name, data).trim(),
            Namespace: renderField(state, fields.Namespace, data).trim(),
            Labels: Object.fromEntries(
                Object.entries(fields.Labels).map(([key, value]) => [
                    key,
                    renderField(state, value, data)
                ])
            ),
            Chart: renderField(state, fields.Chart, data).trim(),
            ChartVersion: renderField(state, fields.ChartVersion, data).trim(),
            KubeContext: fields.KubeContext
        }
        if (sameValue(next, fields)) break
        fields = next
    }
    return fields
}

function readRelease(state: State, inherited: Inherited, release: ReleaseFields): ReleaseSpec {
    const { entry, file, at } = inherited.placed
    const name = restored(state, release.Name)
    const layers = valueLayers(state, inherited.sources, releaseData(state, release))
    const problems = [...state.problems, ...inherited.problems]
    const appLine = lineOf(nodeAt(entry, "name"), at)
    // Two state files may name one base.
    const namedBy = file === state.file ? "" : `:${state.file.fsPath}`
    return {
        id: `${file.fsPath}:${appLine}:${name}${namedBy}`,
        name,
        origin: "Helmfile release",
        appFile: file.fsPath,
        appLine,
        releaseName: name,
        namespace: release.Namespace === "" ? undefined : restored(state, release.Namespace),
        chart: chartOf(state, release.Chart, release.ChartVersion),
        layers,
        ...(problems.length > 0 && { problems })
    }
}

/**
 * Resolves a chart as helmfile does: a folder relative to the helmfile wins.
 * A URL with the OCI scheme names a registry. `repo/chart` names a chart from the repository that `repositories:` names.
 */
function chartOf(state: State, chart: string, version: string): ChartRef {
    const unread = unrenderedIn(state, chart + version)
    if (unread !== undefined)
        return { kind: "unresolved", reason: `the chart holds ${described(unread)}` }
    if (chart === "") return { kind: "unresolved", reason: "the release names no chart" }
    if (hasOciScheme(chart)) return { kind: "repository", ...splitOciChart(chart), version }
    const dir = normalize(isAbsolute(chart) ? chart : join(state.dir, chart))
    if (existsSync(dir)) return { kind: "directory", dir }
    const parts = chart.split("/")
    const repository = parts.length === 2 ? state.repositories.get(parts[0]!) : undefined
    if (repository?.unread !== undefined)
        return {
            kind: "unresolved",
            reason: `the URL of the repository ${parts[0]} holds ${repository.unread}`
        }
    if (repository !== undefined)
        return {
            kind: "repository",
            repoURL: repository.oci ? helmRepository(repository.url).url : repository.url,
            chart: parts[1]!,
            version
        }
    if (/^\.{0,2}\//.test(chart) || parts.length !== 2)
        return { kind: "unresolved", reason: `no chart at ${dir}` }
    return { kind: "unresolved", reason: `no repository ${parts[0]} under repositories:` }
}

function valueLayers(state: State, sources: Source[], data: TemplateData): LayerSource[] {
    const handler = stringOf(sources, "missingFileHandler") ?? state.missingFileHandler ?? "Error"
    const prefix = stringOf(sources, "valuesPathPrefix") ?? ""
    const layers: LayerSource[] = []
    const reading = (source: Source): Reading => ({
        state,
        file: source.file,
        at: source.at,
        data,
        handler,
        prefix
    })
    itemsOf(sources, "valuesTemplate").forEach(({ node, source }, index) =>
        layers.push(...valuesEntry(reading(source), node, `valuesTemplate[${index}]`, true))
    )
    itemsOf(sources, "values").forEach(({ node, source }, index) =>
        layers.push(...valuesEntry(reading(source), node, `values[${index}]`, false))
    )
    for (const { node } of itemsOf(sources, "secrets")) {
        const raw = isScalar(node)
            ? prefix + renderField(state, scalarText(node) ?? "", data)
            : "secrets"
        layers.push(missingLayer(restored(state, raw), `helm-secrets decrypts it, ${LEFT_OUT}`))
    }
    const set = setEntries(state, data, "set", [
        ...itemsOf(sources, "setTemplate").map((item) => ({ ...item, template: true })),
        ...itemsOf(sources, "set").map((item) => ({ ...item, template: false }))
    ])
    const setString = setEntries(
        state,
        data,
        "setString",
        itemsOf(sources, "setString").map((item) => ({ ...item, template: false }))
    )
    const files = set.settings.filter(({ parameter }) => parameter.file !== undefined)
    // Helm reads every --set-file after every --set and --set-string.
    layers.push(
        ...parametersLayers(
            "set",
            set.settings.filter((each) => !files.includes(each))
        ),
        ...itemsOf(sources, "env").map(({ node }) => environmentLayer(node)),
        ...parametersLayers("setString", setString.settings),
        ...parametersLayers("set file", files),
        ...set.problems,
        ...setString.problems
    )
    return layers
}

/** An entry of the legacy `env` field, which helmfile passes as `--set name=$value` after every other `--set`. */
function environmentLayer(node: Node): LayerSource {
    const name = isMap(node) ? textAt(node, "name") : undefined
    const variable = isMap(node) ? textAt(node, "value") : undefined
    return missingLayer(
        name ?? "env",
        `helmfile sets it from the environment variable ${variable ?? "that value names"}, ${LEFT_OUT}`
    )
}

/** What reading the layers of one release needs. */
interface Reading {
    state: State
    /** The file that holds the release, which a base may hold in place of the state file. */
    file: WorkspaceFile
    at: At
    /** The fields that the release pass renders with. */
    data: TemplateData
    handler: string
    /** `valuesPathPrefix`, which helmfile puts in front of each path of `values`, `valuesTemplate` and `secrets` as it stands. */
    prefix: string
}

/** Reads one entry of `values` or `valuesTemplate`. Yields nothing for a missing file that `missingFileHandler` skips. */
function valuesEntry(
    reading: Reading,
    node: Node,
    label: string,
    template: boolean
): LayerSource[] {
    const { state, at, data } = reading
    if (isMap(node)) {
        const layer = objectLayer(label, reading.file.fsPath, node, at)
        if (layer.kind !== "object") return [layer]
        // Helmfile renders a map under `valuesTemplate`. It passes a map under `values` as it stands.
        if (template) layer.data = renderedData(state, layer.data, data)
        const unread = unrenderedIn(state, JSON.stringify(layer.data))
        if (unread !== undefined) return [missingLayer(label, `holds ${described(unread)}`)]
        return [layer]
    }
    if (!isScalar(node) || typeof node.value !== "string") return []
    // The links of the state file search for the path as written, which lacks the prefix.
    const written = renderField(state, node.value, data)
    const raw = reading.prefix + written
    const unread = unrenderedIn(state, raw)
    if (unread !== undefined)
        return [missingLayer(restored(state, raw), `the path holds ${described(unread)}`)]
    if (/^[a-z0-9+]+:\/\//i.test(raw) || raw.includes("::"))
        return [missingLayer(raw, "a remote values file gets no lookup")]
    const path = normalize(isAbsolute(raw) ? raw : join(state.dir, raw))
    const matches = /[*?[]/.test(raw)
        ? globMatches(path, state.context)
        : existsInWorkspace(path, state.context)
          ? [path]
          : []
    if (matches.length > 1)
        return [
            missingLayer(
                raw,
                `helmfile refuses a glob that matches ${countOf(matches.length, "file")}`
            )
        ]
    const fsPath = matches[0]
    if (fsPath === undefined) {
        // Helmfile fails on a missing file under `Error` and skips it under `Warn`, `Info` or `Debug`.
        if (reading.handler !== "Error") return []
        return [{ kind: "file", label: raw, fsPath: path, raw: written }]
    }
    if (!isTemplated(fsPath)) return [{ kind: "file", label: raw, fsPath, raw: written }]
    const source = readWorkspaceText(fsPath, state.context) ?? ""
    const rendered = render(state, source, data)
    const first = rendered.unread[0]
    if (first !== undefined) return [missingLayer(raw, `holds ${described(first)}`)]
    if (rendered.text === source) return [{ kind: "file", label: raw, fsPath, raw: written }]
    return [
        {
            kind: "inline",
            label: raw,
            fsPath,
            text: rendered.text,
            offset: { lineDelta: 0, columnDelta: 0 }
        }
    ]
}

/** Renders each string of a `valuesTemplate` map with the fields of the release. */
function renderedData(state: State, value: unknown, data: TemplateData): unknown {
    if (typeof value === "string") return renderField(state, value, data)
    if (Array.isArray(value)) return value.map((item) => renderedData(state, item, data))
    if (isPlainMap(value))
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, renderedData(state, item, data)])
        )
    return value
}

interface Setting {
    parameter: Parameter
    name: Node | undefined
    /** The release or the template that holds the entry. */
    source: Source
}

/**
 * Reads the entries of `set` or `setString` as `setFlags` and `setStringFlags` of helmfile do.
 * An entry passes its `value`. Without one, a `set` entry passes its `file` through `--set-file`.
 * Otherwise it passes its `values` as a list. An entry with none of them passes nothing.
 * The release pass renders the entries of `setTemplate` alone.
 */
function setEntries(
    state: State,
    data: TemplateData,
    key: "set" | "setString",
    entries: { node: Node; source: Source; template: boolean }[]
): { settings: Setting[]; problems: LayerSource[] } {
    const settings: Setting[] = []
    const problems: LayerSource[] = []
    for (const { node, source, template } of entries) {
        if (!isMap(node)) continue
        const field = (text: string) => (template ? renderField(state, text, data) : text)
        const name = field(textAt(node, "name") ?? "")
        const read = setValue(state, key, node, field)
        const unread = unrenderedIn(state, [name, ...read.texts].join(""))
        if (unread !== undefined) {
            problems.push(
                missingLayer(`${key} ${restored(state, name)}`, `holds ${described(unread)}`)
            )
            continue
        }
        if (read.parameter === undefined) continue
        settings.push({
            parameter: { name, ...read.parameter },
            name: nodeAt(node, "name"),
            source
        })
    }
    return { settings, problems }
}

/** The value of one entry of `set` or `setString`, with each text that it reads. */
function setValue(
    state: State,
    key: "set" | "setString",
    node: YAMLMap,
    field: (text: string) => string
): { parameter: Omit<Parameter, "name"> | undefined; texts: string[] } {
    const forceString = key === "setString"
    const value = field(textAt(node, "value") ?? "")
    if (value !== "")
        return { parameter: { value, forceString, syntax: "verbatim" }, texts: [value] }
    // `setStringFlags` of helmfile has no branch for `file`.
    const file = key === "set" ? field(textAt(node, "file") ?? "") : ""
    if (file !== "") {
        const fsPath = normalize(isAbsolute(file) ? file : join(state.dir, file))
        return { parameter: { value: "", file: fsPath, syntax: "verbatim" }, texts: [file] }
    }
    const items = listItems(nodeAt(node, "values"), field)
    if (items.length === 0) return { parameter: undefined, texts: items }
    const list = `{${items.map(escapedItem).join(",")}}`
    return { parameter: { value: list, forceString, syntax: "raw" }, texts: items }
}

/**
 * The items under `values:` of a `set` entry.
 * Helmfile passes a string item as it stands and any other item as JSON, as `renderValsSecretsAny` does.
 */
function listItems(node: Node | undefined, field: (text: string) => string): string[] {
    if (!isSeq(node)) return []
    return node.items.map((item) =>
        isScalar(item) && typeof item.value === "string"
            ? field(item.value)
            : JSON.stringify((item as Node).toJSON())
    )
}

/**
 * Escapes one item of a list as `escapeValue` of helmfile does, for Helm to read it back as written.
 * Helmfile 1.8.0 leaves a backslash as it stands, which Helm then reads as an escape.
 */
function escapedItem(item: string): string {
    return item.replace(/[\\{},]/g, "\\$&")
}

/**
 * Builds a parameters layer out of each run of `settings` from one file.
 * A template in a base holds its entries in another file than the release.
 */
function parametersLayers(label: string, settings: Setting[]): LayerSource[] {
    const layers: LayerSource[] = []
    let start = 0
    for (let index = 1; index <= settings.length; index++) {
        if (
            index < settings.length &&
            settings[index]!.source.file === settings[start]!.source.file
        )
            continue
        const run = settings.slice(start, index)
        const { file, at } = run[0]!.source
        const sites = new Map<string, KeySite>()
        for (const { parameter, name } of run) parameterSite(sites, parameter.name, name, at)
        layers.push({
            kind: "parameters",
            label,
            fsPath: file.fsPath,
            parameters: run.map(({ parameter }) => parameter),
            sites
        })
        start = index
    }
    return layers
}
