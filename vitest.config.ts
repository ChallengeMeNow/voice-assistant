import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./test/setup-env.ts"],
    // git worktrees žijú v .claude/worktrees/ aj .worktrees/ vnútri repa — bez tohto by
    // vitest zbieral tie isté testy aj z nich a počítal ich viackrát
    exclude: [...defaultExclude, "**/.claude/worktrees/**", "**/.worktrees/**"],
  },
});
