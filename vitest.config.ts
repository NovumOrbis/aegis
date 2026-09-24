import { defineConfig, configDefaults } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/.aegis/**", "**/node_modules/**", "**/dist/**"],
  },
});
