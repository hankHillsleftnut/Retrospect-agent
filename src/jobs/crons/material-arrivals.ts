import type { CronJob } from './job';
import { runMaterialArrivals } from '../material-arrivals';

/**
 * "Material arrived" (F3): every minute, read and research for each person
 * whose new material has settled. Off unless ENABLE_MATERIAL_ARRIVALS=true; the
 * daily crons stay on as the net.
 */
export const materialArrivals: CronJob = {
  name: 'material-arrivals',
  flag: 'ENABLE_MATERIAL_ARRIVALS',
  schedule: '* * * * *',
  label: 'material arrivals (every minute)',
  run: () => runMaterialArrivals(),
};
