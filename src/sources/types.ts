import type { CheckoutOf, ReleaseSpec } from "../argo"
import type { Position } from "../yamlPaths"

/** A YAML file of the workspace with its text, from the editor where it holds unsaved changes. */
export interface WorkspaceFile {
    fsPath: string
    text: string
}

/** Why a file yields fewer releases than it describes, at the span of the file that it concerns. */
export interface SourceNote {
    fsPath: string
    start: Position
    end: Position
    /** Names the resource and the cause, without the path of the file. */
    message: string
}

/** What a reader may look up beyond the file that it reads. */
export interface SourceContext {
    /** Every YAML file of the workspace, for a lookup such as a Flux `HelmRepository` by name. */
    files: readonly WorkspaceFile[]
    /** Maps a Git URL to the folder in the workspace that holds its checkout. */
    checkoutOf: CheckoutOf
    /** Collects the notes of every reader, for the editor to show. */
    notes?: SourceNote[]
    /**
     * Collects what the output channel shows alone, such as a YAML error.
     * The YAML support of the editor marks such an error already.
     * A warning of ours would repeat it, and come and go with each keystroke.
     */
    logs?: SourceNote[]
}

/** Reads the releases that one file describes. A file that describes none yields an empty list. */
export type SourceReader = (file: WorkspaceFile, context: SourceContext) => ReleaseSpec[]
