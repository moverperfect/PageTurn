import { catalogMergeRoutes } from '../../../lib/catalog-merge';
import { mergeWorks, previewWorkMerge, workMergeHistory } from '../../../lib/work-merge';

export const { GET, POST } = catalogMergeRoutes('Work', {
  preview: previewWorkMerge, merge: mergeWorks, history: workMergeHistory,
});
