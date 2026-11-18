/**
 * Delete orphaned Stories media — rows uploaded but never attached to a
 * post (abandoned composer, crashed app). Safe to run on a daily cron.
 *
 *   yarn tsx scripts/sweepStoriesMedia.ts
 */
import * as mediaService from '../src/modules/stories/mediaService.js';

async function main() {
  const { deleted } = await mediaService.sweepOrphans();
  console.log(`Swept ${deleted} orphaned media object(s).`);
  process.exit(0);
}

main();