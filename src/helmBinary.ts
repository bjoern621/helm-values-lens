/** The helm binary did not start: `helmPath` names no program on this machine. */
export class HelmNotFoundError extends Error {
    constructor(readonly helmPath: string) {
        super(
            `No helm binary at "${helmPath}". Install Helm or set helmValuesLens.helmPath to its path.`
        )
    }
}
