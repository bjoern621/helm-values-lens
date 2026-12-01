/** The helm binary did not start: `helmPath` names no program on this machine. */
export class HelmNotFoundError extends Error {
    constructor(readonly helmPath: string) {
        super(
            `No helm binary at "${helmPath}". Install Helm or set helmValuesLens.helmPath to its path.`
        )
    }
}

/** Whether `execFile` failed since the program it was asked to run does not exist. */
export function isMissingProgram(error: unknown): boolean {
    return (error as { code?: unknown }).code === "ENOENT"
}
