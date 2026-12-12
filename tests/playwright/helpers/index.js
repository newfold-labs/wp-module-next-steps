/**
 * Next Steps Module Test Helpers for Playwright
 *
 * Wraps host plugin helpers (auth, wpCli, etc.) and adds resilient fixture seeding,
 * verification, and REST interaction mocks for CI.
 */
import { expect } from '@playwright/test';
import { createRequire } from 'module';
import { join } from 'path';
import { readFileSync } from 'fs';
// Resolve plugin directory from PLUGIN_DIR env var (set by playwright.config.mjs) or process.cwd()
const pluginDir = process.env.PLUGIN_DIR || process.cwd();
const requireFromPlugin = createRequire(join(pluginDir, 'package.json'));
const pluginHelpers = requireFromPlugin('./tests/playwright/helpers/index.js');
// destructure pluginHelpers
let { auth, wordpress, newfold, a11y, utils } = pluginHelpers;
// destructure wpCli from wordpress
const { wpCli } = wordpress;
const { fancyLog } = utils;

// Test data fixtures
const testPlan = JSON.parse(readFileSync(join(__dirname, '../fixtures/test-plan.json'), 'utf8'));
const testCardsPlan = JSON.parse(readFileSync(join(__dirname, '../fixtures/test-cards-plan.json'), 'utf8'));

function isWpCliError(output) {
  if (typeof output !== 'string') return false;
  return output.startsWith('Error:') || output.includes('Fatal error') || output.includes('Parse error');
}

/**
 * @param {string} command
 * @returns {Promise<{ok: boolean, output: string}>}
 */
async function runWpCli(command) {
  const raw = await wpCli(command);
  const output = typeof raw === 'string' ? raw : String(raw ?? '');
  return { ok: !isWpCliError(output), output };
}

/**
 * Verify nfd_next_steps option matches the fixture enough for E2E (id, track count, section count).
 * Relying on track count alone was insufficient: `PlanRepository` can replace a non-`custom` plan when
 * detected site type ≠ plan.type, producing fewer sections and a passing false-negative verify.
 *
 * @param {{ id: string, tracks?: any[] }} expectedPlan
 * @returns {Promise<boolean>}
 */
async function verifyNextStepsPlan(expectedPlan) {
  const get = await runWpCli('option get nfd_next_steps --format=json');
  if (!get.ok) return false;
  try {
    const parsed = JSON.parse(get.output);
    if (!parsed || parsed.id !== expectedPlan.id) return false;
    const expectedTracks = Array.isArray(expectedPlan.tracks) ? expectedPlan.tracks.length : 0;
    const actualTracks = Array.isArray(parsed.tracks) ? parsed.tracks.length : 0;
    if (expectedTracks !== actualTracks || expectedTracks < 1) return false;
    const expFirst = expectedPlan.tracks[0];
    const actFirst = parsed.tracks[0];
    const expSectionCount = Array.isArray(expFirst?.sections) ? expFirst.sections.length : 0;
    const actSectionCount = Array.isArray(actFirst?.sections) ? actFirst.sections.length : 0;
    return expSectionCount > 0 && expSectionCount === actSectionCount;
  } catch {
    return false;
  }
}

/**
 * Set a test plan fixture and verify persisted option.
 *
 * @param {object} plan
 * @param {number} retries
 * @returns {Promise<boolean>}
 */
async function setAndVerifyNextStepsData(plan, retries = 2) {
  let lastError = '';
  const json = JSON.stringify(plan).replace(/'/g, "'\\''");

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const set = await runWpCli(`option update nfd_next_steps '${json}' --format=json`);
    if (!set.ok) {
      lastError = set.output;
    } else if (await verifyNextStepsPlan(plan)) {
      return true;
    } else {
      lastError = 'option verification mismatch after update';
    }

    fancyLog(`Next Steps fixture setup retry (${attempt}/${retries}): ${lastError}`, 100, 'yellow');
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  fancyLog(`Next Steps fixture setup failed: ${lastError}`, 100, 'yellow');
  return false;
}

/**
 * Set next steps test fixture to database option.
 *
 * @returns {Promise<boolean>}
 */
async function setTestNextStepsData() {
  return setAndVerifyNextStepsData(testPlan, 3);
}

/**
 * Wait until the track-based test plan is rendered (not store_setup cards).
 * Non-`custom` fixtures are replaced when WooCommerce is active mid-suite.
 *
 * @param {import('@playwright/test').Page} page
 */
async function waitForNextStepsTrackLayout(page) {
  const root = page.locator('#nfd-nextsteps[data-nfd-plan-id="testplan"]');
  await expect(root).toBeVisible({ timeout: 25000 });
  await expect(root).toContainText('This is a test plan', { timeout: 25000 });
  await expect(root.locator('.nfd-track')).toHaveCount(2, { timeout: 25000 });
}

/**
 * Set next steps test fixture to database option (cards version).
 *
 * @returns {Promise<boolean>}
 */
async function setTestCardsNextStepsData() {
  return setAndVerifyNextStepsData(testCardsPlan, 3);
}

/**
 * Reset test data for clean test state.
 */
async function resetNextStepsData() {
  await wpCli('option delete nfd_next_steps', { failOnNonZeroExit: false });
}

/**
 * Mock interactive Next Steps update endpoints (tasks/sections/tracks) to remove backend flakiness.
 *
 * @param {import('@playwright/test').Page} page
 */
async function setupNextStepsInteractionMocks(page) {
  await page.route('**/newfold-next-steps*/v2/plans/tasks/**', async (route) => {
    const url = route.request().url();
    const taskIdMatch = url.match(/\/tasks\/([^/?]+)/);
    const taskId = taskIdMatch ? taskIdMatch[1] : 'unknown-task';
    const body = route.request().postDataJSON() || {};
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: taskId,
        status: body.status || 'done',
      }),
    });
  });

  await page.route('**/newfold-next-steps*/v2/plans/sections/**', async (route) => {
    const url = route.request().url();
    const sectionIdMatch = url.match(/\/sections\/([^/?]+)/);
    const sectionId = sectionIdMatch ? sectionIdMatch[1] : 'unknown-section';
    const body = route.request().postDataJSON() || {};
    const response = { id: sectionId };
    if (body.type === 'status') {
      response.status = body.value || 'new';
      if (response.status !== 'new') {
        response.date_completed = '2026-01-01 00:00:00';
      }
    } else if (body.type === 'open') {
      response.open = typeof body.value === 'boolean' ? body.value : true;
      response.status = 'new';
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(response),
    });
  });

  await page.route('**/newfold-next-steps*/v2/plans/tracks/**', async (route) => {
    const url = route.request().url();
    const trackIdMatch = url.match(/\/tracks\/([^/?]+)/);
    const trackId = trackIdMatch ? trackIdMatch[1] : 'unknown-track';
    const body = route.request().postDataJSON() || {};
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: trackId,
        open: typeof body.open === 'boolean' ? body.open : true,
      }),
    });
  });
}

export {
  auth,
  wordpress,
  newfold,
  a11y,
  utils,
  setTestNextStepsData,
  setTestCardsNextStepsData,
  resetNextStepsData,
  setupNextStepsInteractionMocks,
  waitForNextStepsTrackLayout,
};
