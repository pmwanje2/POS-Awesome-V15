import { existsSync } from "node:fs";
import path from "node:path";

import { mergeConfig } from "vite";
import viteConfig from "./vite.config.js";

/** The build finds `x.ts` for an import of `./x.js` in a .vue file. The older Vite inside Vitest does not. */
const resolveTypeScriptForJsImports = {
	name: "posa-test-js-to-ts",
	enforce: "pre" as const,
	resolveId(source: string, importer?: string) {
		if (!importer || !source.startsWith(".") || !source.endsWith(".js")) {
			return null;
		}
		const file = path.resolve(
			path.dirname(importer.split("?")[0]!),
			source,
		);
		const typeScriptFile = file.replace(/\.js$/, ".ts");
		return !existsSync(file) && existsSync(typeScriptFile)
			? typeScriptFile
			: null;
	},
};

export default mergeConfig(viteConfig, {
	plugins: [resolveTypeScriptForJsImports],
	test: {
		include: [
			"tests/**/*.spec.{js,ts}",
			"tests/**/*.test.{js,ts}",
			"src/**/__tests__/**/*.{js,ts}",
		],
		exclude: ["tests/smoke/**", "tests/e2e/**", "tests/performance/TTI.spec.ts"],
	},
});
