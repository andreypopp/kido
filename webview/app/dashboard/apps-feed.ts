import type { AppList, DashboardSnapshot } from '../dashboard-types.ts';

type Inventory = Pick<DashboardSnapshot, 'apps' | 'issues'>;

/** Gives the list to show after a read, or nothing when it is the shown one. */
export function appsFeed({ apps, issues }: Inventory) {
  let good: Inventory = { apps, issues };
  let shown = JSON.stringify(good);
  return (reply: AppList): Inventory | undefined => {
    let list = good;
    if ('error' in reply) list = { apps: good.apps, issues: [...good.issues, { id: '.koapp/apps', message: reply.error }] };
    else good = list = { apps: reply.apps, issues: reply.issues };
    const text = JSON.stringify(list);
    if (text === shown) return;
    shown = text;
    return list;
  };
}
