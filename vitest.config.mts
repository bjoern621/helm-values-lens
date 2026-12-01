import { devNull } from "node:os"
import { defineConfig } from "vitest/config"

// The tests read no global Git config of the machine that runs them.
export default defineConfig({
    test: { include: ["test/**/*.test.ts"], env: { GIT_CONFIG_GLOBAL: devNull } }
})
