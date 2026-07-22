import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Argos visual testing on the Storybook of `apps/docs`.
 *
 * The Storybook is served from its static build (`pnpm --filter docs build-storybook`),
 * exactly like the artifact Chromatic uploads, so the captured surface is the same
 * one the current `chromatic-pr` / `chromatic-main` workflows look at.
 */
const PORT = 6102;
const DOCS_DIR = fileURLToPath(new URL('../apps/docs', import.meta.url));

const isCI = Boolean(process.env.CI);

export default defineConfig({
	testDir: fileURLToPath(new URL('.', import.meta.url)),
	fullyParallel: true,
	forbidOnly: isCI,
	workers: isCI ? 3 : undefined,
	timeout: 90_000,
	expect: { timeout: 15_000 },
	reporter: isCI
		? [['list'], ['@argos-ci/playwright/reporter', { uploadToArgos: true }]]
		: [['list']],
	use: {
		...devices['Desktop Chrome'],
		baseURL: `http://localhost:${PORT}`,
		viewport: { width: 1200, height: 800 },
		// Text antialiasing is subpixel by default on some platforms, which makes
		// screenshots depend on the host. These flags only matter on CI.
		launchOptions: {
			args: ['--disable-lcd-text', '--font-render-hinting=none'],
		},
	},
	webServer: {
		// `serve` turns on clean URLs and 301-redirects `/iframe.html`, which breaks
		// Storybook's boot. A plain static file server keeps the path intact.
		command: `python3 -m http.server ${PORT} --directory storybook-static`,
		cwd: DOCS_DIR,
		url: `http://localhost:${PORT}/iframe.html`,
		reuseExistingServer: !isCI,
		timeout: 120_000,
	},
});
