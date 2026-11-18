/**
 * Moves operator links that were made from the owner's personal name to the brand name.
 *
 * Workspaces used to get their public link (/tour-operators/<slug>) from the owner's name
 * before the partner typed a brand name. This finds those operators and gives them a link
 * made from their brand name. Old owner-name links keep working: the public profile lookup
 * recognises them and the website redirects to the new link.
 *
 * Dry run by default (prints what would change). Pass --apply to write.
 *   npx tsx scripts/move-owner-name-slugs.ts
 *   npx tsx scripts/move-owner-name-slugs.ts --apply
 */
import { prisma } from '../src/shared/database/prisma.client.js';
import { generateUniqueOperatorSlug, isOwnerNameSlug } from '../src/utils/slug.js';

async function main() {
  const apply = process.argv.includes('--apply');
  const hosts = await prisma.hostProfile.findMany({
    where: { slug: { not: null } },
    select: { host_id: true, slug: true, display_name: true, user: { select: { name: true } } },
  });

  let changed = 0;
  for (const host of hosts) {
    const brand = (host.display_name || '').replace(/\s+/g, ' ').trim();
    if (!brand || !isOwnerNameSlug(host.slug, host.user?.name)) continue;
    const next = await generateUniqueOperatorSlug(brand, host.host_id);
    if (next === host.slug) continue;
    changed += 1;
    console.log(`${apply ? 'Moving' : 'Would move'} ${host.host_id}: ${host.slug} -> ${next} (brand "${brand}")`);
    if (apply) {
      await prisma.hostProfile.update({ where: { host_id: host.host_id }, data: { slug: next } });
    }
  }
  console.log(`${changed} operator link(s) ${apply ? 'moved' : 'to move'}.${apply ? '' : ' Re-run with --apply to write.'}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
