import { basename, join } from "node:path"
import { isFile } from "./paths"

/** The file names that kustomize reads a kustomization from, as `RecognizedKustomizationFileNames` of `api/konfig/general.go` lists them. */
export const KUSTOMIZATION_NAMES = ["kustomization.yaml", "kustomization.yml", "Kustomization"]

/** Whether the folder `dir` holds a kustomization under one of the names that kustomize reads. */
export function holdsKustomization(dir: string): boolean {
    return KUSTOMIZATION_NAMES.some((name) => isFile(join(dir, name)))
}

export function isKustomizationFile(fsPath: string): boolean {
    return KUSTOMIZATION_NAMES.includes(basename(fsPath))
}
