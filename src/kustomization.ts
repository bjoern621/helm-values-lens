import { basename } from "node:path"

/** The file names that kustomize reads a kustomization from, as `RecognizedKustomizationFileNames` of `api/konfig/general.go` lists them. */
export const KUSTOMIZATION_NAMES = ["kustomization.yaml", "kustomization.yml", "Kustomization"]

export function isKustomizationFile(fsPath: string): boolean {
    return KUSTOMIZATION_NAMES.includes(basename(fsPath))
}
