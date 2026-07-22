import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argosScreenshot } from '@argos-ci/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

/**
 * One Playwright test per Storybook story of `apps/docs`.
 *
 * The story list and the per-story `chromatic` parameters are read from the
 * static build, so a story that opts out with `chromatic: { disableSnapshot: true }`
 * (or the modern `chromatic: { disable: true }`) is skipped here exactly like it is
 * skipped in the current Chromatic runs.
 */

type StoryEntry = {
	id: string;
	title: string;
	name: string;
	type?: string;
};

const INDEX_PATH = fileURLToPath(
	new URL('../apps/docs/storybook-static/index.json', import.meta.url)
);

/**
 * The `Primitive Components/Combobox/*` stories mount with the popover forced
 * open, and the portalled content lands over the trigger at a moment that moves
 * from one run to the next: two identical local runs disagree on 9 of these 12
 * captures. They are left out until the stories render deterministically.
 */
const EXCLUDED_TITLE_PREFIXES = ['Primitive Components/Combobox/'];

function readStories(): StoryEntry[] {
	const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as {
		entries: Record<string, StoryEntry>;
	};

	return Object.values(index.entries).filter(
		(entry) =>
			(entry.type ?? 'story') === 'story' &&
			!EXCLUDED_TITLE_PREFIXES.some((prefix) => entry.title.startsWith(prefix))
	);
}

const stories = readStories();

// `title › name` is not guaranteed unique across 500+ stories; suffix only the
// labels that actually collide with their story id, so Playwright never refuses
// the whole collection over a duplicate test title.
const labelCounts = new Map<string, number>();
for (const story of stories) {
	const label = `${story.title} › ${story.name}`;
	labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
}

async function waitForStory(page: Page, id: string) {
	// Storybook 10 exposes the active renders as an array; match by id.
	await page.waitForFunction(
		(storyId) => {
			const preview = (
				window as unknown as {
					__STORYBOOK_PREVIEW__?: { storyRenders?: { id: string; phase?: string }[] };
				}
			).__STORYBOOK_PREVIEW__;
			const renders = preview?.storyRenders ?? [];
			const render = renders.find((item) => item.id === storyId) ?? renders[0];

			return Boolean(render && (render.phase === 'completed' || render.phase === 'finished'));
		},
		id,
		{ timeout: 60_000 }
	);

	// A DOM that has not mounted yet is perfectly stable, so the settle loop below
	// would happily capture an empty page. Wait for the root to have a size first.
	await page.waitForFunction(
		() => {
			const root = document.querySelector('#storybook-root');

			return Boolean(root && root.getBoundingClientRect().height > 0);
		},
		undefined,
		{ timeout: 60_000 }
	);
}

async function readChromaticParameters(page: Page, id: string) {
	return page.evaluate((storyId) => {
		const preview = (
			window as unknown as {
				__STORYBOOK_PREVIEW__?: {
					storyRenders?: {
						id: string;
						story?: { parameters?: { chromatic?: Record<string, unknown> } };
					}[];
				};
			}
		).__STORYBOOK_PREVIEW__;
		const renders = preview?.storyRenders ?? [];
		const render = renders.find((item) => item.id === storyId) ?? renders[0];

		return render?.story?.parameters?.chromatic ?? null;
	}, id);
}

async function settle(page: Page) {
	await page.evaluate(() => document.fonts.ready);

	// Wait for the number of settled images to stop moving instead of waiting for
	// completeness, which never arrives when a story loads a deliberately broken URL.
	await page
		.waitForFunction(
			() => {
				const settled = Array.from(document.images).filter((image) => image.complete).length;
				const store = window as unknown as { __argosImages?: { count: number; stable: number } };
				const state = store.__argosImages ?? { count: -1, stable: 0 };
				store.__argosImages = state;
				state.stable = settled === state.count ? state.stable + 1 : 0;
				state.count = settled;

				return state.stable >= 3;
			},
			undefined,
			{ timeout: 15_000, polling: 200 }
		)
		.catch(() => undefined);

	// Wake up size observers that measured before the webfonts were ready.
	const viewport = page.viewportSize();
	if (viewport) {
		await page.setViewportSize({ width: viewport.width, height: viewport.height + 1 });
		await page.setViewportSize(viewport);
	}

	// Wait for animations that have an end (including CSS transitions such as the
	// 200ms colour transition the preview attaches to every element). Infinite ones
	// (spinners) never finish, and Argos freezes them at capture time anyway.
	await page.evaluate(async () => {
		const running = document.getAnimations().filter((animation) => {
			if (animation.playState !== 'running') return false;
			const timing = animation.effect?.getComputedTiming();

			return typeof timing?.endTime === 'number' && Number.isFinite(timing.endTime);
		});

		await Promise.race([
			Promise.all(running.map((animation) => animation.finished.catch(() => undefined))),
			new Promise((resolve) => setTimeout(resolve, 2000)),
		]);
	});

	// `motion` (the framer-motion successor, used by the dialog/drawer overlays)
	// animates by writing an inline `transform` every frame in a rAF loop. That is
	// not a Web Animation, so `getAnimations()` never sees it, and the markup probe
	// below would spin to its cap on the changing `style` attribute. Pin whatever is
	// still moving to its resting transform with a stylesheet rule (inline writes
	// cannot override `!important` from a sheet), which is also its final state.
	await page.evaluate(async () => {
		const read = () =>
			new Map(
				Array.from(document.querySelectorAll<HTMLElement>('[style*="transform"]')).map(
					(element) => [element, element.getAttribute('style') ?? '']
				)
			);

		const first = read();
		await new Promise((resolve) => setTimeout(resolve, 200));
		const second = read();

		const moving = Array.from(second.entries()).filter(
			([element, style]) => first.get(element) !== undefined && first.get(element) !== style
		);
		if (moving.length > 0) {
			for (const [element] of moving) element.setAttribute('data-argos-pinned', '');
			document.head.insertAdjacentHTML(
				'beforeend',
				'<style>[data-argos-pinned]{transform:none !important}</style>'
			);
		}
	});

	// Settle on the markup, but blind the sample to inline `transform:` so a moving
	// overlay does not keep the loop from converging. The movement is already
	// covered by the animation wait and the pin above.
	await page.waitForFunction(
		() => {
			const sample = document.body.innerHTML.replace(/transform: *[^;"]*/g, '');
			const store = window as unknown as { __argosMarkup?: { last: string; stable: number } };
			const state = store.__argosMarkup ?? { last: '', stable: 0 };
			store.__argosMarkup = state;
			state.stable = sample === state.last ? state.stable + 1 : 0;
			state.last = sample;

			return state.stable >= 3;
		},
		undefined,
		{ timeout: 30_000, polling: 250 }
	);
}

for (const story of stories) {
	const label = `${story.title} › ${story.name}`;
	const title = (labelCounts.get(label) ?? 0) > 1 ? `${label} [${story.id}]` : label;

	test(title, async ({ page }) => {
		await page.goto(`/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`);
		await waitForStory(page, story.id);

		const chromatic = await readChromaticParameters(page, story.id);
		test.skip(
			Boolean(chromatic?.disableSnapshot || chromatic?.disable),
			'Story opts out of visual snapshots'
		);

		await settle(page);

		// Anything still busy at this point is the state the story wants to show,
		// not a load in flight.
		const staysBusy = await page.evaluate(
			() => document.querySelector('[aria-busy="true"]') !== null
		);

		// `#storybook-root` is the box of the rendered story. `layout: 'centered'`
		// plus the preview's `min-height: 100vh` padding make `document.body` fill the
		// viewport, so framing on the body would drown every component in empty canvas
		// (and pick up the theme toggle the preview portals to the body corner).
		// Framing on the root keeps each story tightly cropped, which is the crop
		// Chromatic itself produces for a centered story.
		await expect(page.locator('#storybook-root')).toBeVisible();
		await argosScreenshot(page, label, {
			element: '#storybook-root',
			stabilize: { waitForAriaBusy: !staysBusy },
		});
	});
}
