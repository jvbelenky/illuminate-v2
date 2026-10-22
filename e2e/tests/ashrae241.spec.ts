import { inflateSync, constants } from 'node:zlib';
import { test, expect } from '../fixtures';
import { waitForApiIdle } from '../helpers/network';
import { calculate } from '../helpers/calculations';

const VERDICTS = /^(Meets ASHRAE 241|Does not meet ASHRAE 241|Not calculated|Incomplete)$/;

/** The PDF's bytes plus every Flate stream inflated (bookmark titles sit in a compressed object stream). */
function pdfText(buf: Buffer): string {
  const parts = [buf.toString('latin1')];
  const raw = parts[0];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    try {
      parts.push(inflateSync(buf.subarray(start, end), { finishFlush: constants.Z_SYNC_FLUSH }).toString('latin1'));
    } catch {
      // Not a Flate stream (images, fonts in other filters)
    }
    re.lastIndex = end + 'endstream'.length;
  }
  return parts.join('\n');
}

test.describe('ASHRAE 241', () => {
  test('space type sets a requirement, calculating gives a verdict, the report carries §4b', async ({ page }) => {
    // The start chooser's example room places a lamp and calculates
    await page.goto('/');
    await expect(page.locator('.app-status-bar')).toBeVisible({ timeout: 15_000 });
    await waitForApiIdle(page);
    const chooser = page.getByRole('dialog').filter({ hasText: 'Start a design' });
    await chooser.getByText('Example room').click();
    await expect(chooser).toHaveCount(0, { timeout: 90_000 });

    const toggle = page.getByRole('button', { name: 'ASHRAE 241' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const spaceType = page.getByRole('combobox', { name: 'Space type (ASHRAE 62.1 Category)' });
    await spaceType.fill('classrooms (age 9');
    await spaceType.press('Enter');
    await expect(spaceType).toHaveValue('Classrooms (age 9 plus)');
    await expect(page.getByText('eACH-UV needed')).toBeVisible({ timeout: 15_000 });

    await calculate(page);
    await waitForApiIdle(page);
    await expect(page.getByText(VERDICTS).first()).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Generate Report' }).first().click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Generate report' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Title').fill('ASHRAE 241 room');

    const download = page.waitForEvent('download', { timeout: 50_000 });
    await dialog.getByRole('button', { name: 'Generate PDF' }).click();
    const file = await download;
    const chunks: Buffer[] = [];
    for await (const c of await file.createReadStream()) chunks.push(c as Buffer);
    const buf = Buffer.concat(chunks);
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    // WeasyPrint bookmarks each h2: the §4b heading shows up as an outline title
    expect(pdfText(buf)).toMatch(/4b\s*ASHRAE 241/);
  });
});
